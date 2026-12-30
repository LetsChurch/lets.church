import {
  ActivityCancellationType,
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  continueAsNew,
  executeChild,
  isCancellation,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE, PRIORITY_REPROCESS } from '../../queues';
import { getRetranscribeProgressQuery } from '../../refs';
import { UPLOAD_ID_KEY } from '../../search-attributes';
import { staticMeta, uploadDashboardLinks } from '../../util/dashboard-links';
import type { RetranscribeScope } from '../../util/retranscribe-selection';
import {
  KEEP_SPEAKERS_CHOICES,
  type KeepSpeakersChoice,
  RETRANSCRIBE_MODES,
  type RetranscribeMode,
} from '../../util/transcript-engine';
import {
  type RetranscribeUploadStatus,
  retranscribeUploadWorkflow,
} from './retranscribe-upload';

export { getRetranscribeProgressQuery };

const STEP_OPTIONS = {
  // A claim that lands after the run is cancelled must still be closed.
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  taskQueue: BACKGROUND_QUEUE,
  // Without a limit on attempts: a database or search outage should delay a run
  // that lasts weeks, not end it.
  retry: { maximumInterval: '5 minutes' },
} as const;

const {
  claimRetranscribeBatch,
  cancelUnfinishedRetranscriptions,
  closeAbandonedRetranscriptions,
  countRetranscribeUploads,
} = proxyActivities<typeof activities>({
  ...STEP_OPTIONS,
  // They go through the whole archive.
  startToCloseTimeout: '10 minutes',
});

const { finishRetranscription, getSearchDiskUsedPercent } = proxyActivities<
  typeof activities
>({ ...STEP_OPTIONS, startToCloseTimeout: '2 minutes' });

export type RetranscribeParams = {
  mode: RetranscribeMode;
  scope: RetranscribeScope;
  /** ISO 639-1 codes; uploads with no language on record are included. */
  languages?: string[];
  /** Transcribe and report what would happen, changing nothing. */
  dryRun?: boolean;
  /**
   * `full` only: keep the old transcript's speakers, for uploads where someone
   * `named`, labelled or asked to name one (the default), or for `all`. With
   * `none` they're worked out again and the names go. The other modes always
   * keep them.
   */
  keepSpeakers?: KeepSpeakersChoice;
  /** Stop after this many uploads. */
  limit?: number;
  /** Uploads in progress at once. */
  concurrency?: number;
  /** Pause while OpenSearch disk usage is at or above this percent. */
  maxDiskPercent?: number;
  /** Web origin, for dashboard links in the Temporal UI. */
  webUrl?: string;
  // Carried across continueAsNew
  runId?: string;
  picked?: number;
  total?: number;
};

// The workers do one GPU job each at a time, so this only has to keep them
// busy. In the modes with LLM steps, an upload can hold a background worker's
// slot for an hour while it waits on Flex. Prod has 32 slots (8 workers of 4),
// and priority can't free one in use, so leave some for new uploads. A `full`
// one is on a GPU for about a quarter of its time, so 24 keep all five busy.
const DEFAULT_CONCURRENCY: Record<RetranscribeMode, number> = {
  reconcile: 8,
  'whole-sermon': 6,
  full: 24,
  'touch-up': 6,
};
const MAX_CONCURRENCY = 100;
// Each claim is worked through before the next, so the last few uploads of a
// batch run with idle slots beside them. A large batch makes that rare.
const BATCHES_PER_SLOT = 10;
// See backfill-scripture-refs.ts: every reindex leaves a ~2.4 MB dead copy.
const DEFAULT_MAX_DISK_PERCENT = 80;
const DISK_RECHECK_INTERVAL = '5 minutes';
// Something they share is broken, such as storage or the model. Failed uploads
// aren't tried again in the same run, so don't go through the rest of them.
const MAX_FAILURES_IN_A_ROW = 20;
const MAX_STEPS_BEFORE_CONTINUE_AS_NEW = 500;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** What's wrong with a scope, which must never fall back to every upload. */
function scopeProblem(scope: RetranscribeScope | undefined): string | null {
  switch (scope?.kind) {
    case 'all':
      return null;
    case 'channel':
      // Postgres refuses anything else, and that would be retried forever.
      return UUID.test(scope.channelId)
        ? null
        : "the channel scope needs a channelId, the channel's UUID";
    case 'uploads':
      return Array.isArray(scope.uploadRecordIds) &&
        scope.uploadRecordIds.length > 0 &&
        scope.uploadRecordIds.every((id) => UUID.test(id))
        ? null
        : 'the uploads scope needs uploadRecordIds, a list of UUIDs';
    default:
      return 'scope.kind must be all, channel or uploads';
  }
}

/**
 * Retranscribe existing uploads with Transcribe 2, or touch up what Whisper
 * wrote, most popular first, at the
 * lowest priority so new uploads go ahead of it. Each upload is tried once per
 * run; outcomes are in the `retranscription` table. Stops when many in a row
 * fail.
 */
export async function retranscribeWorkflow(
  params: RetranscribeParams,
): Promise<{ picked: number }> {
  const {
    mode,
    scope,
    languages = ['en'],
    dryRun = false,
    keepSpeakers = 'named',
    limit,
    maxDiskPercent = DEFAULT_MAX_DISK_PERCENT,
    webUrl,
    runId = workflowInfo().firstExecutionRunId,
  } = params;
  // Typed by hand from the command line, where a mistake replaces the wrong
  // transcripts.
  if (!RETRANSCRIBE_MODES.includes(mode)) {
    throw ApplicationFailure.nonRetryable(
      `Unknown mode "${mode}"; use one of ${RETRANSCRIBE_MODES.join(', ')}`,
    );
  }
  if (!KEEP_SPEAKERS_CHOICES.includes(keepSpeakers)) {
    throw ApplicationFailure.nonRetryable(
      `Unknown keepSpeakers "${keepSpeakers}"; use one of ${KEEP_SPEAKERS_CHOICES.join(', ')}`,
    );
  }
  const problem = scopeProblem(scope);
  if (problem) throw ApplicationFailure.nonRetryable(problem);
  if (
    !Array.isArray(languages) ||
    languages.length === 0 ||
    languages.some((l) => !/^[a-z]{2}$/.test(l))
  ) {
    throw ApplicationFailure.nonRetryable(
      'languages must be a list of two-letter codes, such as ["en"]',
    );
  }
  const concurrency = params.concurrency ?? DEFAULT_CONCURRENCY[mode];
  for (const [name, value] of Object.entries({
    concurrency,
    limit: limit ?? 1,
  })) {
    if (!Number.isInteger(value) || value < 1) {
      throw ApplicationFailure.nonRetryable(
        `${name} must be a whole number of at least 1`,
      );
    }
  }
  if (concurrency > MAX_CONCURRENCY) {
    throw ApplicationFailure.nonRetryable(
      `concurrency must be at most ${MAX_CONCURRENCY}`,
    );
  }

  const selection = { runId, mode, dryRun, scope, languages };
  let picked = params.picked ?? 0;
  let total = params.total ?? null;
  let paused = false;
  let diskPercent: number | null = null;
  setHandler(getRetranscribeProgressQuery, () => ({
    runId,
    total,
    paused,
    diskPercent,
  }));

  if (total === null) {
    await closeAbandonedRetranscriptions(runId);
    const available = await countRetranscribeUploads(selection);
    total = Math.min(available, limit ?? available);
  }

  try {
    return await run();
  } catch (err) {
    // An upload seen through after the cancel can still fail for a reason of
    // its own, and be the first error to arrive.
    const cancelled = CancellationScope.current().consideredCancelled;
    if (!cancelled && !isCancellation(err)) throw err;
    await CancellationScope.nonCancellable(() =>
      cancelUnfinishedRetranscriptions(runId),
    );
    throw isCancellation(err) ? err : new CancelledFailure('Cancelled');
  }

  async function run() {
    let steps = 0;
    let failuresInARow = 0;
    // Stays set when one that was already going then succeeds.
    let stopped = false;
    while (limit === undefined || picked < limit) {
      if (steps >= MAX_STEPS_BEFORE_CONTINUE_AS_NEW) {
        await continueAsNew<typeof retranscribeWorkflow>({
          ...params,
          runId,
          picked,
          total: total ?? undefined,
        });
      }
      if (!dryRun) {
        diskPercent = await getSearchDiskUsedPercent();
        paused = diskPercent >= maxDiskPercent;
        if (paused) {
          await sleep(DISK_RECHECK_INTERVAL);
          steps += 1;
          continue;
        }
      }

      const items = await claimRetranscribeBatch(
        selection,
        Math.min(
          concurrency * BATCHES_PER_SLOT,
          limit === undefined ? Number.MAX_SAFE_INTEGER : limit - picked,
        ),
      );
      if (items.length === 0) break;
      const queue = [...items];
      // Every slot, even after one fails: cancelled uploads take a moment to
      // stop, and returning before then would terminate them halfway.
      const slots = await Promise.allSettled(
        Array.from({ length: concurrency }, async () => {
          for (let item = queue.shift(); item; item = queue.shift()) {
            let status: RetranscribeUploadStatus = 'failed';
            const links = webUrl
              ? uploadDashboardLinks(item.channelId, item.id, webUrl)
              : [];
            try {
              ({ status } = await executeChild(retranscribeUploadWorkflow, {
                workflowId: `retranscribeUpload:${item.id}`,
                args: [
                  {
                    runId,
                    uploadRecordId: item.id,
                    mode,
                    dryRun,
                    ...(mode === 'full' && keepSpeakers !== 'none'
                      ? { keepSpeakers }
                      : {}),
                    // Named uploads are done whatever their language.
                    ...(scope.kind === 'uploads' ? {} : { languages }),
                    links,
                  },
                ],
                taskQueue: BACKGROUND_QUEUE,
                priority: { priorityKey: PRIORITY_REPROCESS },
                typedSearchAttributes: [{ key: UPLOAD_ID_KEY, value: item.id }],
                ...staticMeta({ summary: `Retranscribe (${mode})`, links }),
              }));
            } catch (err) {
              // Deleting an upload cancels only that one.
              if (CancellationScope.current().consideredCancelled) throw err;
              // The child records its own failures. What's left is one that was
              // terminated, or never started because another run has the upload.
              // Close its row, or the next claim would hand it back forever.
              await finishRetranscription(
                { runId, uploadRecordId: item.id },
                {
                  status: 'failed',
                  reason: err instanceof Error ? err.message : String(err),
                },
              );
            }
            failuresInARow = status === 'failed' ? failuresInARow + 1 : 0;
            if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
              stopped = true;
              queue.length = 0;
            }
          }
        }),
      );
      const failed = slots.find((s) => s.status === 'rejected');
      if (failed) throw failed.reason;
      if (stopped) {
        // The ones claimed but not started.
        await cancelUnfinishedRetranscriptions(runId);
        throw ApplicationFailure.nonRetryable(
          `Stopped: ${MAX_FAILURES_IN_A_ROW} uploads in a row failed. Fix the cause and start another run.`,
        );
      }
      picked += items.length;
      steps += items.length;
    }
    return { picked };
  }
}

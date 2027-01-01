import {
  ActivityCancellationType,
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  continueAsNew,
  executeChild,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import type { RetranscribeItem } from '../../activities/background/retranscribe-upload';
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
  claimMoreRetranscriptions,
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

// The workers do one job each at a time, so this only has to keep them
// busy. In the modes with LLM steps, an upload can hold a background worker's
// slot for an hour while it waits on Flex. Prod has 32 slots (8 workers of 4),
// and priority can't free one in use, so leave some for new uploads. A `full`
// one is on a GPU for about a quarter of its time, so 24 keep all five busy. Workers
// that take several jobs at once need more, but pass those as `concurrency`: a run
// that's going would fail on a new default.
const DEFAULT_CONCURRENCY: Record<RetranscribeMode, number> = {
  reconcile: 8,
  'whole-sermon': 6,
  full: 24,
  'touch-up': 6,
};
const MAX_CONCURRENCY = 100;
// See backfill-scripture-refs.ts: every reindex leaves a ~2.4 MB dead copy.
const DEFAULT_MAX_DISK_PERCENT = 80;
const DISK_RECHECK_INTERVAL = '5 minutes';
// Something they share is broken, such as storage or the model. Failed uploads
// aren't tried again in the same run, so don't go through the rest of them.
const MAX_FAILURES_IN_A_ROW = 20;
// Uploads in one history, at about 10 events each, of the 51,200 that Temporal
// allows. Continuing as new first waits for everything in progress, with slots
// idle meanwhile, so do it seldom.
const MAX_STEPS_BEFORE_CONTINUE_AS_NEW = 2_000;
// Of the 50 MB it allows. Every claim repeats the ids of named uploads.
const MAX_HISTORY_BYTES = 20_000_000;
// For runs from before `retranscribe-top-up-v1`, which work through each claim
// before the next.
const OLD_BATCHES_PER_SLOT = 10;
const OLD_MAX_STEPS = 500;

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
    const topsUp = patched('retranscribe-top-up-v1');
    const batchSize = topsUp ? concurrency : concurrency * OLD_BATCHES_PER_SLOT;
    const maxSteps = topsUp ? MAX_STEPS_BEFORE_CONTINUE_AS_NEW : OLD_MAX_STEPS;
    let steps = 0;
    let failuresInARow = 0;
    // Stays set when one that was already going then succeeds.
    let stopped = false;
    let noneLeft = false;
    /** Claimed and not started. */
    const queue: RetranscribeItem[] = [];
    const inProgress = new Set<string>();
    let claiming: Promise<boolean> | null = null;

    for (;;) {
      if (!topsUp && !(await claimMore())) break;
      // Every slot, even after one fails: cancelled uploads take a moment to
      // stop, and returning before then would terminate them halfway.
      const slots = await Promise.allSettled(
        Array.from({ length: concurrency }, workThroughQueue),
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
      if (topsUp) break;
    }
    if (noneLeft || picked >= (limit ?? Number.POSITIVE_INFINITY)) {
      return { picked };
    }
    // The next execution wouldn't know.
    if (topsUp && CancellationScope.current().consideredCancelled) {
      throw new CancelledFailure('Cancelled');
    }
    return continueAsNew<typeof retranscribeWorkflow>({
      ...params,
      runId,
      picked,
      total: total ?? undefined,
    });

    /** Fill the queue; false when this execution is to start no more. */
    async function claimMore(): Promise<boolean> {
      while (
        !stopped &&
        !noneLeft &&
        steps < maxSteps &&
        !(topsUp && workflowInfo().historySize > MAX_HISTORY_BYTES) &&
        (limit === undefined || picked < limit)
      ) {
        if (!dryRun) {
          diskPercent = await getSearchDiskUsedPercent();
          paused = diskPercent >= maxDiskPercent;
          if (paused) {
            await sleep(DISK_RECHECK_INTERVAL);
            steps += 1;
            continue;
          }
        }
        const size = Math.min(
          batchSize,
          limit === undefined ? Number.MAX_SAFE_INTEGER : limit - picked,
        );
        const items = topsUp
          ? await claimMoreRetranscriptions(selection, size, [...inProgress])
          : await claimRetranscribeBatch(selection, size);
        noneLeft = items.length === 0;
        // It may have been told to stop meanwhile, which closes these.
        if (noneLeft || stopped) return false;
        queue.push(...items);
        picked += items.length;
        steps += items.length;
        return true;
      }
      return false;
    }

    /** At once, or a claim could still miss that it's in progress. */
    function takeFromQueue(): RetranscribeItem | undefined {
      const item = queue.shift();
      if (item) inProgress.add(item.id);
      return item;
    }

    /** The next upload, claiming more once for every slot that waits. */
    async function claimNext(): Promise<RetranscribeItem | undefined> {
      while (queue.length === 0) {
        claiming ??= claimMore().finally(() => {
          claiming = null;
        });
        if (!(await claiming)) return undefined;
      }
      return takeFromQueue();
    }

    // One function, without helpers that would settle a moment later: replaying a
    // run from before them could then start its next steps in another order.
    async function workThroughQueue(): Promise<void> {
      for (;;) {
        const item =
          takeFromQueue() ?? (topsUp ? await claimNext() : undefined);
        if (!item) return;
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
        inProgress.delete(item.id);
        failuresInARow = status === 'failed' ? failuresInARow + 1 : 0;
        if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          stopped = true;
          queue.length = 0;
        }
      }
    }
  }
}

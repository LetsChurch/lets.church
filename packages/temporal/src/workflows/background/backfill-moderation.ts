import {
  ApplicationFailure,
  CancellationScope,
  continueAsNew,
  log,
  ParentClosePolicy,
  proxyActivities,
  setHandler,
  sleep,
  startChild,
  WorkflowIdReusePolicy,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE, PRIORITY_REPROCESS } from '../../queues';
import { getBackfillModerationProgressQuery } from '../../refs';
import { uuidShards } from '../../util/uuid-shards';
import { moderateUploadWorkflow } from './moderate-upload';
import { pageModerationFailure } from './moderation-pagerduty';

export { getBackfillModerationProgressQuery };

const { getModerationBackfillCount } = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// A batch is batchSize Jev calls of ~0.2-1 s each (longer uploads split into
// a few calls). Jev errors on one upload are counted as failures inside the
// batch (the next run retries those uploads); these retries cover the batch
// itself (database, worker restarts) without losing the backfill's place. A
// refused key fails the backfill outright.
const { buildModerationBackfillAlertEmail, sendEmail } = proxyActivities<
  typeof activities
>({
  taskQueue: BACKGROUND_QUEUE,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 8 },
});

const { backfillModerationBatch } = proxyActivities<typeof activities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '2 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: {
    initialInterval: '30 seconds',
    backoffCoefficient: 2,
    maximumInterval: '15 minutes',
    maximumAttempts: 20,
    nonRetryableErrorTypes: ['JevAuthRejected', 'JevNotConfigured'],
  },
});

export type BackfillModerationWorkflowParams = {
  /** Uploads per shard per batch. */
  batchSize?: number;
  /** Shards walked in parallel: the number of concurrent Jev calls. */
  shards?: number;
  /**
   * Jev input tokens to send per minute, on average. Jev's limit is per
   * organization, so leave room for the screens of new uploads.
   */
  maxTokensPerMinute?: number;
  // Carried across continueAsNew
  cursors?: Array<string | null>;
  doneShards?: number[];
  screened?: number;
  flagged?: number;
  failed?: number;
  total?: number;
};

// Small, so one round of all shards (~1M tokens) is a fraction of the
// token budget and pacing between rounds keeps every minute under Jev's
// limit, not just the average.
const DEFAULT_BATCH_SIZE = 10;
// Eight concurrent calls could send Jev ~15M tokens a minute; the token
// budget below is what actually sets the pace.
const DEFAULT_SHARDS = 8;
// Two thirds of the organization's 6M tokens-a-minute Jev limit (December
// 2026), leaving the rest for screens of new uploads. At ~13k tokens an
// upload that's ~300 uploads a minute: the ~95k-upload library in ~5 hours.
const DEFAULT_MAX_TOKENS_PER_MINUTE = 4_000_000;
// Pacing averages over windows this long, so a quiet stretch (a pause for
// rate limiting) can't be spent as one big burst afterwards.
const PACING_WINDOW_MS = 60_000;
// A rate-limited shard waits at least this long (longer if Jev's
// Retry-After says so), at most the max.
const RATE_LIMIT_PAUSE_MS = 30_000;
const RATE_LIMIT_PAUSE_MAX_MS = 5 * 60_000;
const MAX_BATCHES_BEFORE_CONTINUE_AS_NEW = 100;
// A batch that stops on a transient error (Jev down, rate limiting) waits
// before the shard's next batch, doubling per consecutive stop at the same
// upload; after this many, that upload is skipped as failed so one odd upload
// can't stall its shard.
const TRANSIENT_BACKOFF_BASE_MS = 30_000;
const TRANSIENT_BACKOFF_MAX_MS = 15 * 60_000;
const MAX_TRANSIENT_STOPS_PER_UPLOAD = 5;

/**
 * Screen every live upload in every channel (transcribed or not) that the
 * current moderation policy hasn't screened yet. Flagged uploads get the
 * usual detached `moderateUploadWorkflow`, which adds the Luna (Flex) second
 * opinion without holding up the scan, and land in the admin queue.
 * Idempotent and resumable: uuid shards with keyset cursors, and uploads
 * already screened under the current policy are skipped, so it can be
 * stopped, restarted, or re-run after a policy change.
 */
export async function backfillModerationWorkflow(
  params: BackfillModerationWorkflowParams = {},
): Promise<{ screened: number; flagged: number; failed: number }> {
  try {
    return await runBackfillModerationWorkflow(params);
  } catch (error) {
    // A batch that used up its retries, or a refused key. (Continue-as-new
    // and cancellation pass through without a page.)
    await pageModerationFailure({
      step: 'backfill-uploads',
      error,
      details: { params },
    });
    throw error;
  }
}

async function runBackfillModerationWorkflow(
  params: BackfillModerationWorkflowParams,
): Promise<{ screened: number; flagged: number; failed: number }> {
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    shards = DEFAULT_SHARDS,
    maxTokensPerMinute = DEFAULT_MAX_TOKENS_PER_MINUTE,
  } = params;
  const allShards = uuidShards(shards);
  const cursors: Array<string | null> =
    params.cursors ?? allShards.map(() => null);
  const doneShards = new Set(params.doneShards ?? []);
  let screened = params.screened ?? 0;
  let flagged = params.flagged ?? 0;
  let failed = params.failed ?? 0;
  const total = params.total ?? (await getModerationBackfillCount());
  let batchesInThisRun = 0;

  setHandler(getBackfillModerationProgressQuery, () => ({
    screened,
    flagged,
    failed,
    activeShards: allShards.length - doneShards.size,
    total,
  }));

  // Per shard: the upload its last batch stopped at on a transient error,
  // and how many times in a row.
  const stuck = new Map<number, { id: string; count: number }>();
  // Tokens sent since the pacing window started (workflow time).
  let windowStart = Date.now();
  let windowTokens = 0;

  while (doneShards.size < allShards.length) {
    const active = allShards.filter((s) => !doneShards.has(s.index));
    await Promise.all(
      active.map(async (shard) => {
        const result = await backfillModerationBatch({
          lo: shard.lo,
          hi: shard.hi,
          after: cursors[shard.index] ?? null,
          batchSize,
          skipId:
            (stuck.get(shard.index)?.count ?? 0) >=
            MAX_TRANSIENT_STOPS_PER_UPLOAD
              ? stuck.get(shard.index)?.id
              : null,
        });
        screened += result.screened;
        failed += result.failed;
        flagged += result.flagged;
        windowTokens += result.inputTokens;
        for (const id of result.needsJudgement) {
          try {
            // Detached, like the post-transcribe run: the screen is already
            // stored, so the child only adds the second opinion, which can
            // wait hours for Flex capacity.
            await startChild(moderateUploadWorkflow, {
              // Its own prefix, so a child waiting on Flex doesn't block an
              // admin's re-screen (makeModerateUploadWorkflowId).
              workflowId: `moderateUpload:backfill:${id}`,
              args: [id, { includeExcludedChannels: true }],
              taskQueue: BACKGROUND_QUEUE,
              workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
              parentClosePolicy: ParentClosePolicy.ABANDON,
              priority: { priorityKey: PRIORITY_REPROCESS },
            });
          } catch (err) {
            if (CancellationScope.current().consideredCancelled) throw err;
            // Already running is fine. Otherwise the upload is still in the
            // queue, just without a second opinion; an admin re-screen
            // adds one.
            if (
              !(err instanceof Error) ||
              err.name !== 'WorkflowExecutionAlreadyStartedError'
            ) {
              log.warn('Could not start moderation second opinion', {
                uploadRecordId: id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        if (result.lastId) cursors[shard.index] = result.lastId;
        if (!result.hasMore) doneShards.add(shard.index);
        if (result.rateLimitedForMs !== undefined) {
          // Rate limited: wait it out without counting it against the upload.
          await sleep(
            Math.min(
              Math.max(result.rateLimitedForMs, RATE_LIMIT_PAUSE_MS),
              RATE_LIMIT_PAUSE_MAX_MS,
            ),
          );
        } else if (result.transientFailureId) {
          const previous = stuck.get(shard.index);
          const count =
            previous?.id === result.transientFailureId ? previous.count + 1 : 1;
          stuck.set(shard.index, { id: result.transientFailureId, count });
          await sleep(
            Math.min(
              TRANSIENT_BACKOFF_BASE_MS * 2 ** (count - 1),
              TRANSIENT_BACKOFF_MAX_MS,
            ),
          );
        } else {
          stuck.delete(shard.index);
        }
      }),
    );
    batchesInThisRun += active.length;

    // Keep the average under the token budget: sleep until the tokens sent
    // this window fit, then start a new window once it's a minute old.
    const dueMs = (windowTokens / maxTokensPerMinute) * 60_000;
    const elapsedMs = Date.now() - windowStart;
    if (dueMs > elapsedMs) {
      await sleep(dueMs - elapsedMs);
    }
    if (Date.now() - windowStart >= PACING_WINDOW_MS) {
      windowStart = Date.now();
      windowTokens = 0;
    }

    if (
      batchesInThisRun >= MAX_BATCHES_BEFORE_CONTINUE_AS_NEW &&
      doneShards.size < allShards.length
    ) {
      await continueAsNew<typeof backfillModerationWorkflow>({
        batchSize,
        shards,
        maxTokensPerMinute,
        cursors,
        doneShards: [...doneShards],
        screened,
        flagged,
        failed,
        total,
      });
    }
  }

  // One summary for the site admin in place of an email per flagged upload.
  // The second opinions of the last batches may still be on Flex; the queue
  // shows them as they land.
  if (flagged > 0) {
    const email = await buildModerationBackfillAlertEmail({
      screened,
      flagged,
      failed,
    });
    if (email) {
      await sendEmail({ kind: 'plaintext', email });
    }
  }

  if (failed > 0) {
    // Uploads that couldn't be screened (each failed for good, or
    // kept failing transiently) stay unscreened until the next run.
    await pageModerationFailure({
      step: 'backfill-uploads',
      error: ApplicationFailure.nonRetryable(
        `${failed} uploads could not be screened`,
        'ItemsFailed',
      ),
      severity: 'warning',
      details: { screened, flagged, failed },
    });
  }
  return { screened, flagged, failed };
}

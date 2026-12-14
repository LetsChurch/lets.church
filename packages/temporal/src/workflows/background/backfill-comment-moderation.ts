import {
  ApplicationFailure,
  CancellationScope,
  continueAsNew,
  log,
  ParentClosePolicy,
  proxyActivities,
  sleep,
  startChild,
  WorkflowIdReusePolicy,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import type { CommentModerationBackfillBatchResult } from '../../activities/background/moderate-comment';
import { BACKGROUND_QUEUE, PRIORITY_REPROCESS } from '../../queues';
import { moderateCommentWorkflow } from './moderate-comment';
import { pageModerationFailure } from './moderation-pagerduty';

const {
  getCommentModerationBackfillCount,
  buildCommentModerationBackfillAlertEmail,
  sendEmail,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 8 },
});

// As in the upload backfill: one comment's failure is counted inside the
// batch; these retries cover the batch itself; a refused key ends the run.
const { backfillCommentModerationBatch } = proxyActivities<typeof activities>({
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

export type BackfillCommentModerationWorkflowParams = {
  /** Comments per batch. */
  batchSize?: number;
  /** Jev input tokens to send per minute, on average. */
  maxTokensPerMinute?: number;
  // Carried across continueAsNew
  cursor?: string | null;
  screened?: number;
  flagged?: number;
  failed?: number;
  total?: number;
};

const DEFAULT_BATCH_SIZE = 50;
// A comment screen is a few thousand tokens (mostly the policy), and one
// walker sends only a couple a second, so this cap rarely binds; it keeps a
// run from crowding the upload screens out of the shared Jev limit.
const DEFAULT_MAX_TOKENS_PER_MINUTE = 2_000_000;
const PACING_WINDOW_MS = 60_000;
const RATE_LIMIT_PAUSE_MS = 30_000;
const RATE_LIMIT_PAUSE_MAX_MS = 5 * 60_000;
const TRANSIENT_BACKOFF_BASE_MS = 30_000;
const TRANSIENT_BACKOFF_MAX_MS = 15 * 60_000;
const MAX_TRANSIENT_STOPS_PER_COMMENT = 5;
const MAX_BATCHES_BEFORE_CONTINUE_AS_NEW = 100;

/**
 * Screen every comment the current comment policy hasn't screened, in id
 * order. Flagged comments get a detached `moderateCommentWorkflow` for the
 * second opinion and land in the admin queue; one summary email goes out at
 * the end. Resumable and idempotent like the upload backfill.
 */
export async function backfillCommentModerationWorkflow(
  params: BackfillCommentModerationWorkflowParams = {},
): Promise<{ screened: number; flagged: number; failed: number }> {
  try {
    return await runBackfillCommentModerationWorkflow(params);
  } catch (error) {
    // A batch that used up its retries, or a refused key. (Continue-as-new
    // and cancellation pass through without a page.)
    await pageModerationFailure({
      step: 'backfill-comments',
      error,
      details: { params },
    });
    throw error;
  }
}

async function runBackfillCommentModerationWorkflow(
  params: BackfillCommentModerationWorkflowParams,
): Promise<{ screened: number; flagged: number; failed: number }> {
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    maxTokensPerMinute = DEFAULT_MAX_TOKENS_PER_MINUTE,
  } = params;
  let cursor = params.cursor ?? null;
  let screened = params.screened ?? 0;
  let flagged = params.flagged ?? 0;
  let failed = params.failed ?? 0;
  const total = params.total ?? (await getCommentModerationBackfillCount());
  let batches = 0;
  let stuck: { id: string; count: number } | null = null;
  let windowStart = Date.now();
  let windowTokens = 0;

  for (;;) {
    const result: CommentModerationBackfillBatchResult =
      await backfillCommentModerationBatch({
        after: cursor,
        batchSize,
        skipId:
          stuck && stuck.count >= MAX_TRANSIENT_STOPS_PER_COMMENT
            ? stuck.id
            : null,
      });
    screened += result.screened;
    flagged += result.flagged;
    failed += result.failed;
    windowTokens += result.inputTokens;
    batches += 1;
    for (const id of result.needsJudgement) {
      try {
        await startChild(moderateCommentWorkflow, {
          // Its own prefix, so a child waiting on Flex doesn't block an
          // admin's re-screen (makeModerateCommentWorkflowId).
          workflowId: `moderateComment:backfill:${id}`,
          args: [id],
          taskQueue: BACKGROUND_QUEUE,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          priority: { priorityKey: PRIORITY_REPROCESS },
        });
      } catch (err) {
        if (CancellationScope.current().consideredCancelled) throw err;
        if (
          !(err instanceof Error) ||
          err.name !== 'WorkflowExecutionAlreadyStartedError'
        ) {
          log.warn('Could not start comment moderation second opinion', {
            commentId: id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (result.lastId) cursor = result.lastId;
    if (!result.hasMore) break;

    if (result.rateLimitedForMs !== undefined) {
      await sleep(
        Math.min(
          Math.max(result.rateLimitedForMs, RATE_LIMIT_PAUSE_MS),
          RATE_LIMIT_PAUSE_MAX_MS,
        ),
      );
    } else if (result.transientFailureId) {
      const previous: { id: string; count: number } | null = stuck;
      const count: number =
        previous?.id === result.transientFailureId ? previous.count + 1 : 1;
      stuck = { id: result.transientFailureId, count };
      await sleep(
        Math.min(
          TRANSIENT_BACKOFF_BASE_MS * 2 ** (count - 1),
          TRANSIENT_BACKOFF_MAX_MS,
        ),
      );
    } else {
      stuck = null;
    }

    const dueMs = (windowTokens / maxTokensPerMinute) * 60_000;
    const elapsedMs = Date.now() - windowStart;
    if (dueMs > elapsedMs) await sleep(dueMs - elapsedMs);
    if (Date.now() - windowStart >= PACING_WINDOW_MS) {
      windowStart = Date.now();
      windowTokens = 0;
    }

    if (batches >= MAX_BATCHES_BEFORE_CONTINUE_AS_NEW) {
      await continueAsNew<typeof backfillCommentModerationWorkflow>({
        batchSize,
        maxTokensPerMinute,
        cursor,
        screened,
        flagged,
        failed,
        total,
      });
    }
  }

  log.info('Comment moderation backfill finished', {
    screened,
    flagged,
    failed,
    total,
  });
  if (flagged > 0) {
    const email = await buildCommentModerationBackfillAlertEmail({
      screened,
      flagged,
      failed,
    });
    if (email) await sendEmail({ kind: 'plaintext', email });
  }
  if (failed > 0) {
    // Comments that couldn't be screened (each failed for good, or
    // kept failing transiently) stay unscreened until the next run.
    await pageModerationFailure({
      step: 'backfill-comments',
      error: ApplicationFailure.nonRetryable(
        `${failed} comments could not be screened`,
        'ItemsFailed',
      ),
      severity: 'warning',
      details: { screened, flagged, failed },
    });
  }
  return { screened, flagged, failed };
}

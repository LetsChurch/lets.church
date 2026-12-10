import {
  ActivityCancellationType,
  ApplicationFailure,
  continueAsNew,
  CancellationScope,
  executeChild,
  proxyActivities,
  WorkflowIdReusePolicy,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import type * as transcodeActivities from '../../activities/transcode';
import {
  BACKGROUND_QUEUE,
  PRIORITY_REPROCESS,
  TRANSCODE_QUEUE,
} from '../../queues';
import { uuidShards } from '../../util/uuid-shards';

const {
  getStoryboardTarget,
  markStoryboardGenerated,
  getStoryboardBackfillBatch,
  getStoryboardBackfillCount,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '2 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// Listing a record's public prefix can take a while for long HLS ladders
// (same budget as processMedia gives it).
const { measurePublicUsage } = proxyActivities<typeof activities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '5 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

const { createStoryboard } = proxyActivities<typeof transcodeActivities>({
  // Copies the lowest rendition down through the S3 API, then ffmpeg samples
  // the local copy: about 15s all told for a 9-minute 720p upload, so even
  // multi-hour uploads finish well inside this.
  startToCloseTimeout: '60 minutes',
  heartbeatTimeout: '5 minutes',
  taskQueue: TRANSCODE_QUEUE,
  retry: { maximumAttempts: 3 },
  // On cancel (upload deletion), wait for the activity to stop writing, so
  // the delete's sweep can't run before the last sheet lands.
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});

/**
 * Generate (or regenerate) one upload's timeline storyboard. Audio-only,
 * deleted and mid-move uploads are skipped and left unmarked, so a later
 * backfill retries them. Inherits its caller's priority, so a backfill's
 * children queue behind new uploads.
 */
export async function generateStoryboardWorkflow(
  uploadRecordId: string,
): Promise<'created' | 'skipped'> {
  const target = await getStoryboardTarget(uploadRecordId);
  if (target.status === 'skip') return 'skipped';

  const result = await createStoryboard(uploadRecordId, target.storageLocation);
  if (result.status !== 'created') return 'skipped';

  // A move or delete that started while the sheets were being written may
  // not have them (or will sweep them), so only mark the upload if it's
  // still where they were written.
  if (
    !(await markStoryboardGenerated(uploadRecordId, target.storageLocation))
  ) {
    return 'skipped';
  }
  // The sheets add to the upload's public footprint.
  await measurePublicUsage(uploadRecordId);
  return 'created';
}

export type BackfillStoryboardsWorkflowParams = {
  /** Uploads per shard per batch. */
  batchSize?: number;
  /** Shards walked in parallel: the backfill's concurrency. */
  shards?: number;
  // Carried across continueAsNew
  cursors?: Array<string | null>;
  doneShards?: number[];
  processed?: number;
  failed?: number;
  total?: number;
};

const DEFAULT_BATCH_SIZE = 10;
// Two storyboards at a time: each is one low-resolution decode on a
// transcode worker, and the children run at the lowest priority, so new
// uploads' transcodes always go first.
const DEFAULT_SHARDS = 2;
const MAX_BATCHES_BEFORE_CONTINUE_AS_NEW = 50;

/**
 * Generate storyboards for every transcoded video upload that doesn't have
 * one yet. Idempotent and resumable: it walks uuid shards with keyset
 * cursors, so it can be stopped and started again at any point.
 */
export async function backfillStoryboardsWorkflow(
  params: BackfillStoryboardsWorkflowParams = {},
): Promise<{ processed: number; failed: number }> {
  const { batchSize = DEFAULT_BATCH_SIZE, shards = DEFAULT_SHARDS } = params;
  const allShards = uuidShards(shards);
  const cursors: Array<string | null> =
    params.cursors ?? allShards.map(() => null);
  const doneShards = new Set(params.doneShards ?? []);
  let processed = params.processed ?? 0;
  let failed = params.failed ?? 0;
  const total = params.total ?? (await getStoryboardBackfillCount());
  let batchesInThisRun = 0;

  while (doneShards.size < allShards.length) {
    const active = allShards.filter((s) => !doneShards.has(s.index));
    // Each shard works through its batch one upload at a time, in parallel
    // with the other shards.
    await Promise.all(
      active.map(async (shard) => {
        const batch = await getStoryboardBackfillBatch({
          lo: shard.lo,
          hi: shard.hi,
          after: cursors[shard.index] ?? null,
          batchSize,
        });
        for (const id of batch.ids) {
          try {
            await executeChild(generateStoryboardWorkflow, {
              // Matches makeGenerateStoryboardWorkflowId (workflow-ids.ts isn't
              // workflow-safe), which upload deletion cancels by.
              workflowId: `generateStoryboard:${id}`,
              args: [id],
              taskQueue: BACKGROUND_QUEUE,
              priority: { priorityKey: PRIORITY_REPROCESS },
              workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
            });
            processed += 1;
          } catch (err) {
            // Cancelling the backfill stops it, rather than counting every
            // remaining upload as failed. (A child cancelled on its own,
            // e.g. by its upload's deletion, is just one failure.)
            if (CancellationScope.current().consideredCancelled) throw err;
            // One bad upload (missing rendition, unreadable playlist) mustn't
            // stop the backfill; it stays unmarked for a later run.
            failed += 1;
          }
        }
        if (batch.lastId) cursors[shard.index] = batch.lastId;
        if (!batch.hasMore) doneShards.add(shard.index);
      }),
    );
    batchesInThisRun += active.length;

    if (
      batchesInThisRun >= MAX_BATCHES_BEFORE_CONTINUE_AS_NEW &&
      doneShards.size < allShards.length
    ) {
      await continueAsNew<typeof backfillStoryboardsWorkflow>({
        batchSize,
        shards,
        cursors,
        doneShards: [...doneShards],
        processed,
        failed,
        total,
      });
    }
  }

  if (failed > 0 && processed === 0) {
    throw ApplicationFailure.nonRetryable(
      `Every storyboard failed (${failed} of ${total})`,
    );
  }
  return { processed, failed };
}

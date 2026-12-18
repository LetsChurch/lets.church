import {
  continueAsNew,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import type { EmbeddingVectorTable } from '../../activities/background/backfill-embedding-vectors';
import { BACKGROUND_QUEUE } from '../../queues';
import { getBackfillEmbeddingVectorsProgressQuery } from '../../refs';

export { getBackfillEmbeddingVectorsProgressQuery };

// Retries without limit: if the database is briefly unreachable (a failover,
// a restart) the backfill should wait it out, not fail and lose its place.
const { backfillEmbeddingVectorsBatch, getEmbeddingBackfillHealth } =
  proxyActivities<typeof activities>({
    startToCloseTimeout: '5 minutes',
    taskQueue: BACKGROUND_QUEUE,
    retry: { maximumInterval: '5 minutes' },
  });

// Kept in step with EMBEDDING_VECTOR_TABLES in the activity; workflow code
// can't import activity values.
const TABLES: readonly EmbeddingVectorTable[] = [
  'upload_record',
  'transcript_window',
  'transcript_paragraph',
];

const GiB = 1024 ** 3;

export type BackfillEmbeddingVectorsWorkflowParams = {
  /** Rows per UPDATE. Each transcript_paragraph row writes ~7 KB of vectors. */
  batchSize?: number;
  /** Pause between batches, so autovacuum and the WAL archiver keep up. */
  pauseMs?: number;
  /** Wait while this much WAL is waiting to be archived. */
  maxArchiveLagBytes?: number;
  /**
   * Wait while the table is this much bigger than when the backfill reached
   * it: dead JSONB that autovacuum hasn't freed for reuse yet.
   */
  maxTableGrowthBytes?: number;
  // Carried across continueAsNew
  tableIndex?: number;
  cursor?: string | null;
  moved?: Record<string, number>;
  startBytes?: number | null;
};

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_PAUSE_MS = 250;
// pg_wal shares the 591 GiB data volume, which had ~195 GiB free when this
// was written (2026-12-18).
const DEFAULT_MAX_ARCHIVE_LAG_BYTES = 4 * GiB;
const DEFAULT_MAX_TABLE_GROWTH_BYTES = 30 * GiB;
const HEALTH_CHECK_EVERY_BATCHES = 10;
const WAIT_INTERVAL = '5 minutes';
const MAX_STEPS_BEFORE_CONTINUE_AS_NEW = 500;

/**
 * Move every embedding from the legacy JSONB columns to the pgvector ones
 * (see UploadRecord.summaryEmbedding in @letschurch/db's schema), a batch at
 * a time, without locking or rewriting a table. Each batch nulls the JSONB it
 * moved, so vacuum reuses that space for the next batches instead of the
 * volume growing. Idempotent and resumable: restarting begins again from the
 * first table and skips rows that were already moved.
 *
 * Start with `just backfill-embedding-vectors`; watch with the
 * getBackfillEmbeddingVectorsProgress query.
 */
export async function backfillEmbeddingVectorsWorkflow(
  params: BackfillEmbeddingVectorsWorkflowParams,
): Promise<{ moved: Record<string, number> }> {
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    pauseMs = DEFAULT_PAUSE_MS,
    maxArchiveLagBytes = DEFAULT_MAX_ARCHIVE_LAG_BYTES,
    maxTableGrowthBytes = DEFAULT_MAX_TABLE_GROWTH_BYTES,
  } = params;
  let tableIndex = params.tableIndex ?? 0;
  let cursor = params.cursor ?? null;
  const moved: Record<string, number> = { ...params.moved };
  let startBytes = params.startBytes ?? null;
  let tableBytes: number | null = null;
  let archiveLagBytes: number | null = null;
  let pausedFor: 'archive-lag' | 'table-growth' | null = null;
  let batchesSinceCheck = HEALTH_CHECK_EVERY_BATCHES;
  let steps = 0;

  setHandler(getBackfillEmbeddingVectorsProgressQuery, () => ({
    table: TABLES[tableIndex] ?? null,
    moved,
    tableBytes,
    archiveLagBytes,
    pausedFor,
  }));

  while (tableIndex < TABLES.length) {
    const table = TABLES[tableIndex] as EmbeddingVectorTable;

    if (batchesSinceCheck >= HEALTH_CHECK_EVERY_BATCHES) {
      const health = await getEmbeddingBackfillHealth(table);
      steps += 1;
      batchesSinceCheck = 0;
      tableBytes = health.tableBytes;
      archiveLagBytes = health.archiveLagBytes;
      startBytes ??= health.tableBytes;
      pausedFor =
        archiveLagBytes !== null && archiveLagBytes > maxArchiveLagBytes
          ? 'archive-lag'
          : tableBytes - startBytes > maxTableGrowthBytes
            ? 'table-growth'
            : null;
    }

    if (pausedFor) {
      await sleep(WAIT_INTERVAL);
      // Check again before the next batch.
      batchesSinceCheck = HEALTH_CHECK_EVERY_BATCHES;
    } else {
      const result = await backfillEmbeddingVectorsBatch({
        table,
        after: cursor,
        batchSize,
      });
      moved[table] = (moved[table] ?? 0) + result.moved;
      batchesSinceCheck += 1;
      if (result.lastId) cursor = result.lastId;
      if (!result.hasMore) {
        tableIndex += 1;
        cursor = null;
        startBytes = null;
        batchesSinceCheck = HEALTH_CHECK_EVERY_BATCHES;
      } else if (pauseMs > 0) {
        await sleep(pauseMs);
      }
    }
    steps += 1;

    if (
      steps >= MAX_STEPS_BEFORE_CONTINUE_AS_NEW &&
      tableIndex < TABLES.length
    ) {
      await continueAsNew<typeof backfillEmbeddingVectorsWorkflow>({
        batchSize,
        pauseMs,
        maxArchiveLagBytes,
        maxTableGrowthBytes,
        tableIndex,
        cursor,
        moved,
        startBytes,
      });
    }
  }

  return { moved };
}

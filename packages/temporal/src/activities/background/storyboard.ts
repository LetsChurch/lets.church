import { db, UploadRecord } from '@letschurch/db';
import { and, asc, count, eq, gt, gte, isNull, lt, sql } from 'drizzle-orm';

export type StoryboardTarget =
  | { status: 'ready'; storageLocation: string }
  | { status: 'skip'; reason: 'missing' | 'deleted' | 'moving' };

/**
 * Where to write an upload's storyboard, or why not to: a deleted upload's
 * files are being swept, and an upload mid storage-move may have its prefix
 * copied (and the source later deleted) before the sheets land. Skipped
 * uploads stay unmarked, so a later backfill picks them up.
 */
export async function getStoryboardTarget(
  uploadRecordId: string,
): Promise<StoryboardTarget> {
  const [record] = await db
    .select({
      storageLocation: UploadRecord.storageLocation,
      deletedAt: UploadRecord.deletedAt,
      storageMoveId: UploadRecord.storageMoveId,
    })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  if (!record) return { status: 'skip', reason: 'missing' };
  if (record.deletedAt) return { status: 'skip', reason: 'deleted' };
  if (record.storageMoveId) return { status: 'skip', reason: 'moving' };
  return { status: 'ready', storageLocation: record.storageLocation };
}

/**
 * Record that an upload's storyboard exists, so the player can use it. Only
 * when the upload is still where the storyboard was written (not moved,
 * moving, or deleted since); returns whether it was marked.
 */
export async function markStoryboardGenerated(
  uploadRecordId: string,
  storageLocation: string,
): Promise<boolean> {
  const rows = await db
    .update(UploadRecord)
    .set({ storyboardGeneratedAt: new Date() })
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        eq(UploadRecord.storageLocation, storageLocation),
        isNull(UploadRecord.deletedAt),
        isNull(UploadRecord.storageMoveId),
      ),
    )
    .returning({ id: UploadRecord.id });
  return rows.length > 0;
}

// Transcoded uploads with at least one video rendition and no storyboard yet.
function needsStoryboard() {
  return and(
    isNull(UploadRecord.deletedAt),
    isNull(UploadRecord.storyboardGeneratedAt),
    sql`exists (select 1 from unnest(${UploadRecord.variants}) as v where v::text like 'VIDEO%')`,
  );
}

export async function getStoryboardBackfillCount(): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(UploadRecord)
    .where(needsStoryboard());
  return row?.count ?? 0;
}

export type StoryboardBackfillBatchParams = {
  /** Inclusive lower bound of this shard's uuid range (see util/uuid-shards). */
  lo: string;
  /** Exclusive upper bound; null on the last shard. */
  hi: string | null;
  /** Keyset cursor: the last upload this shard returned, exclusive. */
  after: string | null;
  batchSize: number;
};

export type StoryboardBackfillBatch = {
  ids: string[];
  lastId: string | null;
  hasMore: boolean;
};

/** The next uploads in one shard that still need a storyboard. */
export async function getStoryboardBackfillBatch({
  lo,
  hi,
  after,
  batchSize,
}: StoryboardBackfillBatchParams): Promise<StoryboardBackfillBatch> {
  const rows = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        needsStoryboard(),
        gte(UploadRecord.id, lo),
        hi ? lt(UploadRecord.id, hi) : undefined,
        after ? gt(UploadRecord.id, after) : undefined,
      ),
    )
    .orderBy(asc(UploadRecord.id))
    .limit(batchSize);
  const ids = rows.map((r) => r.id);
  return {
    ids,
    lastId: ids.at(-1) ?? after,
    hasMore: ids.length === batchSize,
  };
}

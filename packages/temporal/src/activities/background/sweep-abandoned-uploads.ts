import { ApiIdempotencyRecord, db, UploadRecord } from '@letschurch/db';
import { and, asc, eq, isNull, lt } from 'drizzle-orm';

import logger from '../../util/logger';

const moduleLogger = logger.child({
  module: 'activities/background/sweep-abandoned-uploads',
});

/**
 * Uploads created together with their multipart upload (public API, mirror
 * extension) that were never finalized by their `abandonAfter` deadline. The
 * multipart workflow gave up long before then, so nothing can finalize them;
 * deleting them releases their storage reservation.
 *
 * Only records with `abandonAfter` set qualify: dashboard drafts (which wait
 * for their file indefinitely) and live broadcasts leave it null, and the
 * dashboard clears it when the owner edits such an upload or starts its file
 * upload there.
 */
export async function findAbandonedUploads(limit: number): Promise<string[]> {
  const rows = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        eq(UploadRecord.uploadFinalized, false),
        isNull(UploadRecord.deletedAt),
        eq(UploadRecord.isLiveBroadcast, false),
        lt(UploadRecord.abandonAfter, new Date()),
      ),
    )
    .orderBy(asc(UploadRecord.abandonAfter))
    .limit(limit);

  return rows.map((row) => row.id);
}

/** Delete expired public-API idempotency records. Returns how many. */
export async function deleteExpiredIdempotencyRecords(): Promise<number> {
  const deleted = await db
    .delete(ApiIdempotencyRecord)
    .where(lt(ApiIdempotencyRecord.expiresAt, new Date()))
    .returning({ id: ApiIdempotencyRecord.id });

  if (deleted.length > 0) {
    moduleLogger.info(
      { context: { deleted: deleted.length } },
      'Deleted expired idempotency records',
    );
  }
  return deleted.length;
}

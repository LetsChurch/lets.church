import { db, TranscriptParagraph, UploadRecord } from '@letschurch/db';
import { and, count, eq, exists, isNull, lt, or, sql } from 'drizzle-orm';

// Apart from the backfill's activities so that the web app, which shows what a
// run would cost, can count uploads without loading them.

/**
 * Transcribed uploads the backfill hasn't finished since `since`. Ones
 * transcribed later belong to the upload pipeline, which may be working on
 * them right now.
 */
export function isPendingAnnotationBackfill(since: Date) {
  return and(
    lt(UploadRecord.transcribingFinishedAt, since),
    isNull(UploadRecord.deletedAt),
    or(
      isNull(UploadRecord.annotationsBackfilledAt),
      lt(UploadRecord.annotationsBackfilledAt, since),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(TranscriptParagraph)
        .where(eq(TranscriptParagraph.uploadRecordId, UploadRecord.id)),
    ),
  );
}

export async function countPendingAnnotationBackfill(
  since: Date,
): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(UploadRecord)
    .where(isPendingAnnotationBackfill(since));
  return row?.count ?? 0;
}

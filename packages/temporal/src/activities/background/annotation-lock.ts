// Transaction helpers shared by every writer of an upload's annotations
// (annotation, the Scripture backfill, transcript replacement) and the study
// guide generator. Kept apart from annotate-transcript so importing them
// doesn't load the LLM client and its environment.

import { type db, StudyGuide, TranscriptParagraph } from '@letschurch/db';
import { eq, inArray, sql } from 'drizzle-orm';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Serialize writers of one upload's annotations (annotation and the
 * Scripture backfill) for the rest of the transaction. Row locks aren't
 * enough: rows a writer inserts are invisible to a concurrent DELETE that
 * already took its snapshot, so both writers' rows would survive.
 */
export async function lockUploadAnnotations(
  tx: Transaction,
  uploadRecordId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`annotations:${uploadRecordId}`}, 0))`,
  );
}

/**
 * Fail if the words of any of these paragraphs changed since the caller read
 * them. Retranscribing changes words under the same paragraph ids, so word
 * ranges worked out from the old ones would point at the wrong speech. Call it
 * under the lock; the activity's retry reads the new words. Paragraphs that
 * are gone are left to the caller.
 */
export async function assertSameWords(
  tx: Transaction,
  paragraphs: ReadonlyArray<{ id: string; words: readonly unknown[] }>,
): Promise<void> {
  const read = new Map(paragraphs.map((p) => [p.id, JSON.stringify(p.words)]));
  const current = await tx
    .select({ id: TranscriptParagraph.id, words: TranscriptParagraph.words })
    .from(TranscriptParagraph)
    .where(inArray(TranscriptParagraph.id, [...read.keys()]));
  if (current.some((p) => read.get(p.id) !== JSON.stringify(p.words))) {
    throw new Error('The transcript changed while this was running');
  }
}

/**
 * Drop the upload's study guide inside an annotation rewrite: its passages
 * and outline come from these rows, so the next request regenerates it.
 */
export async function invalidateStudyGuide(
  tx: Transaction,
  uploadRecordId: string,
): Promise<void> {
  await tx
    .delete(StudyGuide)
    .where(eq(StudyGuide.uploadRecordId, uploadRecordId));
}

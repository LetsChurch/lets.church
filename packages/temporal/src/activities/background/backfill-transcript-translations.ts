import {
  Annotation,
  db,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadRecord,
} from '@letschurch/db';
import {
  and,
  asc,
  count,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';

import { TRANSLATION_LANGUAGE } from './translate-transcript';

// The annotate workflow translates an upload right after annotating it, so an
// upload it may still be working on is left to it; translating it here too
// would be paid for twice. Annotation's Flex retries give up after three days,
// and translation's after six more hours. Cutoffs are computed here, not with
// now(), because the columns are timestamps without a time zone (UTC).
const HOUR_MS = 60 * 60 * 1000;
const ANNOTATE_WINDOW_MS = (3 * 24 + 8) * HOUR_MS;
const TRANSLATE_WINDOW_MS = 7 * HOUR_MS;

// The upload's annotations, optionally narrowed, for an (not) exists check.
const uploadAnnotations = (where?: SQL) =>
  db
    .select({ one: sql`1` })
    .from(Annotation)
    .innerJoin(
      TranscriptParagraph,
      sql`${Annotation.paragraphId} = ${TranscriptParagraph.id}`,
    )
    .where(
      and(
        sql`${TranscriptParagraph.uploadRecordId} = ${UploadRecord.id}`,
        where,
      ),
    );

// Transcribed uploads in a language other than English with paragraphs but no
// English translation: annotated before translation shipped (2026-12-09), or
// whose first translation failed. A translation left stale by a later
// annotation rewrite isn't picked up. translateTranscript writes every
// paragraph's row in one transaction, so an upload has a whole translation or
// none.
const needsTranslation = (now = Date.now()) =>
  and(
    isNotNull(UploadRecord.transcribingFinishedAt),
    // A deleted upload's search doc is gone; reindexing would bring it back.
    isNull(UploadRecord.deletedAt),
    isNotNull(UploadRecord.transcriptLanguage),
    ne(sql`lower(${UploadRecord.transcriptLanguage})`, TRANSLATION_LANGUAGE),
    // A scalar subquery rather than EXISTS: Postgres turns EXISTS into a
    // semi-join that scans every paragraph (millions) before the language
    // filter; a subplan only runs for the few non-English uploads.
    sql`(select 1 from ${TranscriptParagraph} where ${TranscriptParagraph.uploadRecordId} = ${UploadRecord.id} limit 1) is not null`,
    notExists(
      db
        .select({ one: sql`1` })
        .from(TranscriptParagraph)
        .innerJoin(
          TranscriptParagraphTranslation,
          and(
            sql`${TranscriptParagraphTranslation.paragraphId} = ${TranscriptParagraph.id}`,
            sql`${TranscriptParagraphTranslation.language} = ${TRANSLATION_LANGUAGE}`,
          ),
        )
        .where(sql`${TranscriptParagraph.uploadRecordId} = ${UploadRecord.id}`),
    ),
    or(
      // Annotated, but not in the last few hours: its translation may be running.
      and(
        exists(uploadAnnotations()),
        notExists(
          uploadAnnotations(
            gt(Annotation.updatedAt, new Date(now - TRANSLATE_WINDOW_MS)),
          ),
        ),
      ),
      // Never annotated, and transcribed long enough ago that annotation gave up.
      and(
        notExists(uploadAnnotations()),
        lt(
          UploadRecord.transcribingFinishedAt,
          new Date(now - ANNOTATE_WINDOW_MS),
        ),
      ),
    ),
  );

export async function getBackfillTranscriptTranslationsCount(): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(UploadRecord)
    .where(needsTranslation());
  return row?.count ?? 0;
}

/**
 * The next page of uploads needing an English translation, in id order after
 * `after` (exclusive). Keyset paging, so an upload that fails stays behind the
 * cursor instead of being retried in a loop; a rerun picks it up if its
 * translation failed. One translated but never reindexed isn't listed again;
 * a media reindex fixes it.
 */
export async function listUploadsNeedingTranslation({
  after,
  limit,
}: {
  after: string | null;
  limit: number;
}): Promise<string[]> {
  const rows = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(after ? gt(UploadRecord.id, after) : undefined, needsTranslation()),
    )
    .orderBy(asc(UploadRecord.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * Whether the upload still exists and isn't deleted. The backfill checks again
 * before translating and before reindexing: an upload deleted after it was
 * listed would otherwise be paid for, and its search doc written back.
 */
export async function isUploadLive(uploadRecordId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(eq(UploadRecord.id, uploadRecordId), isNull(UploadRecord.deletedAt)),
    )
    .limit(1);
  return row !== undefined;
}

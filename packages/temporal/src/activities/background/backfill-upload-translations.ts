import { Channel, db, UploadRecord, UploadTranslation } from '@letschurch/db';
import {
  and,
  asc,
  count,
  gt,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';

import { TRANSLATION_LANGUAGE } from '../../util/upload-metadata-hash';

// The summarize workflow's reindex translates an upload's metadata once its
// summary is written, so an upload it may still be working on is left to it.
// Annotation's and the summary's Flex retries each give up after three days,
// and the translation's half an hour after that. Cutoffs are computed here, not
// with now(), because the columns are timestamps without a time zone (UTC).
const HOUR_MS = 60 * 60 * 1000;
const SUMMARIZE_WINDOW_MS = (6 * 24 + 8) * HOUR_MS;
const TRANSLATE_WINDOW_MS = 7 * HOUR_MS;

// metadataSourceHash (util/upload-metadata-hash.ts) of the upload's current
// text, in Postgres: sha256 of title, description and summary joined by the
// unit separator, a missing field as empty.
const metadataSourceHashSql = sql`encode(sha256(convert_to(concat_ws(chr(31), coalesce(${UploadRecord.title}, ''), coalesce(${UploadRecord.description}, ''), coalesce(${UploadRecord.summary}, '')), 'UTF8')), 'hex')`;

// effectiveLanguage (util/upload-language.ts) in Postgres: the editor's
// override, else the detected language, else the channel's default.
const effectiveLanguageSql = sql`lower(coalesce(nullif(${UploadRecord.languageOverride}, ''), nullif(${UploadRecord.transcriptLanguage}, ''), nullif((select ${Channel.defaultLanguage} from ${Channel} where ${Channel.id} = ${UploadRecord.channelId}), '')))`;

// Non-English uploads without complete, current English metadata: summarized
// before it shipped, translated by a reindex that left the search summary
// alone, or edited and not translated again (the edit's translation failed or
// timed out).
const needsMetadataTranslation = (now = Date.now()) =>
  and(
    // A deleted upload's search doc is gone; reindexing would bring it back.
    isNull(UploadRecord.deletedAt),
    isNotNull(effectiveLanguageSql),
    ne(effectiveLanguageSql, TRANSLATION_LANGUAGE),
    notExists(
      db
        .select({ one: sql`1` })
        .from(UploadTranslation)
        .where(
          and(
            sql`${UploadTranslation.uploadRecordId} = ${UploadRecord.id}`,
            sql`${UploadTranslation.language} = ${TRANSLATION_LANGUAGE}`,
            sql`${UploadTranslation.sourceHash} = ${metadataSourceHashSql}`,
            isNotNull(UploadTranslation.searchSummaryHash),
          ),
        ),
    ),
    or(
      // Summarized, but not in the last few hours: its translation may be
      // running.
      lt(UploadRecord.summarizedAt, new Date(now - TRANSLATE_WINDOW_MS)),
      // Never summarized (no paragraphs, or the summary failed), and
      // transcribed long enough ago that the pipeline gave up.
      and(
        isNull(UploadRecord.summarizedAt),
        lt(
          UploadRecord.transcribingFinishedAt,
          new Date(now - SUMMARIZE_WINDOW_MS),
        ),
      ),
    ),
  );

export async function getBackfillUploadTranslationsCount(): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(UploadRecord)
    .where(needsMetadataTranslation());
  return row?.count ?? 0;
}

/**
 * The next page of uploads needing English metadata, in id order after
 * `after` (exclusive). Keyset paging, so an upload that fails stays behind the
 * cursor; a rerun picks it up.
 */
export async function listUploadsNeedingMetadataTranslation({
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
      and(
        after ? gt(UploadRecord.id, after) : undefined,
        needsMetadataTranslation(),
      ),
    )
    .orderBy(asc(UploadRecord.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

import { db, UploadRecord } from '@letschurch/db';
import { heartbeat } from '@temporalio/activity';
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
} from 'drizzle-orm';
import pRetry from 'p-retry';
import { z } from 'zod';

import { uploadRecordLocation } from '../../storage/locate';
import logger from '../../util/logger';
import { indexDocument } from './index-document';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/backfill-transcript-language',
});

export type BackfillTranscriptLanguageBatchParams = {
  /** Inclusive lower bound of this shard's uuid range (see util/uuid-shards). */
  lo: string;
  /** Exclusive upper bound; null on the last shard. */
  hi: string | null;
  /** Keyset cursor: the last upload this shard processed, exclusive. */
  after: string | null;
  batchSize: number;
};

export type BackfillTranscriptLanguageBatchResult = {
  processed: number;
  /** Uploads whose language was recorded from transcript.json. */
  updated: number;
  /** Uploads reindexed: every one visited, unless it failed. */
  reindexed: number;
  /** Uploads whose transcript.json was missing or unreadable, or whose
   * reindex failed. */
  failed: number;
  lastId: string | null;
  hasMore: boolean;
};

// Every transcribed upload needs the media index's `language` field. Those
// transcribed before the column existed (2026-12-09) have no language yet; the
// rest have one but were indexed before the field existed. All are reindexed.
const transcribed = isNotNull(UploadRecord.transcribingFinishedAt);

export async function getBackfillTranscriptLanguageCount(): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(UploadRecord)
    .where(transcribed);
  return row?.count ?? 0;
}

// Only the field this backfill needs; the full transcriptJsonSchema would
// validate every segment and word of a multi-MB file for nothing.
const transcriptLanguageSchema = z.object({ language: z.string().min(1) });

/**
 * Record the language Whisper detected, from the upload's transcript.json, the
 * same value `storeTranscriptParagraphs` records on a new transcription.
 * Returns the language, or null when the upload already has one (a
 * concurrent re-transcription wrote it first).
 */
export async function backfillTranscriptLanguageForUpload(
  uploadRecordId: string,
): Promise<string | null> {
  const { public: publicS3 } = await uploadRecordLocation(uploadRecordId);
  const res = await publicS3.getObject(`${uploadRecordId}/transcript.json`);
  const body = await res.Body?.transformToString('utf-8');
  if (!body) throw new Error('transcript.json is empty or missing');
  const { language } = transcriptLanguageSchema.parse(JSON.parse(body));

  const updated = await db
    .update(UploadRecord)
    .set({ transcriptLanguage: language })
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        isNull(UploadRecord.transcriptLanguage),
      ),
    )
    .returning({ id: UploadRecord.id });
  return updated.length > 0 ? language : null;
}

export async function backfillTranscriptLanguageBatch({
  lo,
  hi,
  after,
  batchSize,
}: BackfillTranscriptLanguageBatchParams): Promise<BackfillTranscriptLanguageBatchResult> {
  const rows = await db
    .select({
      id: UploadRecord.id,
      transcriptLanguage: UploadRecord.transcriptLanguage,
    })
    .from(UploadRecord)
    .where(
      and(
        after ? gt(UploadRecord.id, after) : gte(UploadRecord.id, lo),
        hi ? lt(UploadRecord.id, hi) : undefined,
        transcribed,
      ),
    )
    .orderBy(asc(UploadRecord.id))
    .limit(batchSize);

  let updated = 0;
  let reindexed = 0;
  let failed = 0;
  for (const [done, { id, transcriptLanguage }] of rows.entries()) {
    try {
      if (
        transcriptLanguage === null &&
        (await backfillTranscriptLanguageForUpload(id))
      ) {
        updated += 1;
      }
      // The language field is read from the column at index time. Window
      // embeddings are cached, so this is a warm reindex. Retried here because
      // the shard's cursor moves past this upload either way.
      await pRetry(() => indexDocument('media', id, { refresh: false }), {
        retries: 3,
      });
      reindexed += 1;
    } catch (err) {
      // A missing transcript.json leaves the column null and the upload
      // unreindexed; a rerun tries again. If only the reindex failed, a media
      // reindex picks the language up.
      failed += 1;
      moduleLogger.error(
        `Failed to backfill transcript language for ${id}, skipping: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    heartbeat({ done: done + 1, total: rows.length });
  }

  moduleLogger.info(
    `Transcript language batch complete: after=${after ?? lo} processed=${rows.length} updated=${updated} reindexed=${reindexed} failed=${failed}`,
  );
  return {
    processed: rows.length,
    updated,
    reindexed,
    failed,
    lastId: rows.at(-1)?.id ?? null,
    hasMore: rows.length === batchSize,
  };
}

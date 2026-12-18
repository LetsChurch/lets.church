import { createHash } from 'node:crypto';

import {
  db,
  embeddingOf,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import { eq } from 'drizzle-orm';
import { invariant } from 'es-toolkit';

import { uploadRecordLocation } from '../../storage/locate';
import { retrySerializable } from '../../util/db-retry';
import logger from '../../util/logger';
import {
  splitOversizedParagraphs,
  splitOversizedSegments,
} from '../../util/paragraphs';
import {
  type TranscriptJsonSegment,
  transcriptJsonSchema,
} from '../../util/transcript-json';
import { invalidateStudyGuide, lockUploadAnnotations } from './annotation-lock';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/store-transcript-paragraphs',
});

type TranscriptSourceParagraph = {
  order: number;
  start: number;
  end: number;
  speaker: string | null;
  speakerEmbedding: unknown;
  text: string;
  words: ReadonlyArray<{ word: string; start: number; end: number }>;
};

function fingerprintTranscriptSource(
  paragraphs: ReadonlyArray<TranscriptSourceParagraph>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        paragraphs.map(
          ({ order, start, end, speaker, speakerEmbedding, text, words }) => ({
            order,
            start,
            end,
            speaker,
            // pgvector keeps 32-bit floats and prints them in fewer digits
            // than the transcript JSON (and the legacy JSONB column) had.
            // Rounding both sides to 32 bits lets an unchanged transcript
            // match what's stored.
            speakerEmbedding: Array.isArray(speakerEmbedding)
              ? speakerEmbedding.map((x: number) => Math.fround(x))
              : speakerEmbedding,
            text,
            words: words.map(({ word, start, end }) => ({ word, start, end })),
          }),
        ),
      ),
    )
    .digest('hex')
    .slice(0, 20);
}

/**
 * Read the worker's `{uploadRecordId}/transcript.json`, group its sentence-level
 * segments into paragraphs (via `isParagraphStart`), and persist them to
 * `transcript_paragraph` for word-level rendering on the media page.
 *
 * Idempotent: an identical transcript is a no-op, preserving any LLM work that
 * landed before an activity/workflow retry. A genuinely changed transcript is
 * replaced and all transcript-derived summary state is invalidated in the same
 * transaction.
 */
export default async function storeTranscriptParagraphs(
  uploadRecordId: string,
  s3UploadKey: string,
) {
  const { public: publicS3 } = await uploadRecordLocation(uploadRecordId);
  const activityLogger = moduleLogger.child({
    temporalActivity: 'storeTranscriptParagraphs',
    context: { args: { uploadRecordId, s3UploadKey } },
  });

  activityLogger.info('Fetching transcript JSON');
  const res = await publicS3.getObject(s3UploadKey);
  const body = await res.Body?.transformToString('utf-8');
  invariant(body, `No object with key ${s3UploadKey} found`);

  const parsed = transcriptJsonSchema.parse(JSON.parse(body));

  // Group consecutive segments into paragraphs: start a new paragraph when a
  // non-first segment is flagged isParagraphStart (mirrors the worker's
  // group_paragraphs in services/transcribe/src/vtt.py).
  const markerGroups: TranscriptJsonSegment[][] = [];
  // A runaway "sentence" (thousands of unpunctuated words) is split at word
  // boundaries first, so the paragraph cap below can divide it.
  const segments = splitOversizedSegments(parsed.segments);
  for (const [i, seg] of segments.entries()) {
    if (markerGroups.length === 0 || (i > 0 && seg.isParagraphStart)) {
      markerGroups.push([seg]);
    } else {
      markerGroups[markerGroups.length - 1]?.push(seg);
    }
  }
  // A stretch with no markers would otherwise become one enormous paragraph
  // that search can't index; cap it at sentence boundaries.
  const groups = splitOversizedParagraphs(markerGroups);

  const embeddings = parsed.speakerEmbeddings ?? {};
  const rows = groups.map((segs, order) => {
    const words = segs.flatMap((s) =>
      s.words.map((w) => ({ word: w.word, start: w.start, end: w.end })),
    );
    const speaker = segs[0]?.speaker ?? null;
    return {
      uploadRecordId,
      order,
      start: words[0]?.start ?? segs[0]?.start ?? 0,
      end: words.at(-1)?.end ?? segs.at(-1)?.end ?? 0,
      speaker,
      speakerEmbedding: speaker ? (embeddings[speaker] ?? null) : null,
      text: segs
        .map((s) => s.text.trim())
        .join(' ')
        .trim(),
      words,
    };
  });

  const changed = await replaceTranscriptParagraphs(
    uploadRecordId,
    rows,
    parsed.language,
  );

  activityLogger.info(
    changed
      ? `Stored ${rows.length} changed transcript paragraphs and invalidated derived LLM state`
      : `Transcript source unchanged; preserved ${rows.length} paragraphs and derived LLM state`,
  );
  return { paragraphs: rows.length, changed };
}

/** Every transcript-derived summary field, reset. */
export const CLEARED_SUMMARY = {
  summary: null,
  searchSummary: null,
  sections: [],
  summarizedAt: null,
  summaryEmbedding: null,
  searchSummaryEmbedding: null,
  legacySummaryEmbedding: null,
  legacySearchSummaryEmbedding: null,
} satisfies Partial<typeof UploadRecord.$inferInsert>;

type TranscriptParagraphRow = typeof TranscriptParagraph.$inferInsert & {
  speakerEmbedding: unknown;
};

/**
 * Replace an upload's transcript paragraphs with `rows` and record its
 * transcript language. A change from what's stored invalidates every
 * transcript-derived state (annotations cascade, summary, study guide); the
 * same paragraphs again are a no-op. Returns whether anything changed.
 */
export async function replaceTranscriptParagraphs(
  uploadRecordId: string,
  rows: Array<TranscriptParagraphRow & TranscriptSourceParagraph>,
  language: string | null,
): Promise<boolean> {
  const changed = await retrySerializable(() =>
    db.transaction(
      async (tx) => {
        const existing = await tx
          .select({
            order: TranscriptParagraph.order,
            start: TranscriptParagraph.start,
            end: TranscriptParagraph.end,
            speaker: TranscriptParagraph.speaker,
            speakerEmbedding: embeddingOf(
              TranscriptParagraph.speakerEmbedding,
              TranscriptParagraph.legacySpeakerEmbedding,
            ),
            text: TranscriptParagraph.text,
            words: TranscriptParagraph.words,
          })
          .from(TranscriptParagraph)
          .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
          .orderBy(TranscriptParagraph.order);

        if (
          fingerprintTranscriptSource(existing) ===
          fingerprintTranscriptSource(rows)
        ) {
          return false;
        }

        await tx
          .delete(TranscriptParagraph)
          .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId));
        if (rows.length > 0) {
          await tx.insert(TranscriptParagraph).values(rows);
        }
        // Paragraph deletion cascades annotations. Clear every summary field as
        // part of the same source-version transition so a no-outline transcript
        // cannot retain a stale summary that the submission stage would skip.
        await tx
          .update(UploadRecord)
          .set(CLEARED_SUMMARY)
          .where(eq(UploadRecord.id, uploadRecordId));
        // Committed with the new paragraphs, so a retry that finds them
        // unchanged can't skip it (the delete after the commit covers a guide
        // saved concurrently).
        await invalidateStudyGuide(tx, uploadRecordId);
        return true;
      },
      { isolationLevel: 'serializable' },
    ),
  );

  // Recorded even when the paragraphs are unchanged, so uploads transcribed
  // before the column existed pick it up on their next pass.
  await db
    .update(UploadRecord)
    .set({ transcriptLanguage: language })
    .where(eq(UploadRecord.id, uploadRecordId));

  if (changed) {
    // A study guide quotes and timestamps the old paragraphs; drop it so the
    // next request generates one from the new transcript. In its own
    // transaction after the commit, under the annotation lock the generator
    // also takes to save: the serializable snapshot above could miss a guide
    // saved meanwhile, and a guide saved after this sees the reset summary
    // and is discarded.
    await db.transaction(async (tx) => {
      await lockUploadAnnotations(tx, uploadRecordId);
      await invalidateStudyGuide(tx, uploadRecordId);
    });
  }
  return changed;
}

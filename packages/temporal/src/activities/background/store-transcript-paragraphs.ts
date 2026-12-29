import { createHash } from 'node:crypto';

import {
  Annotation,
  db,
  Retranscription,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  SpeakerTagRequest,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { invariant } from 'es-toolkit';

import { CURRENT_TRANSCRIPT_PIPELINE_VERSION } from '../../queues';
import { uploadRecordLocation } from '../../storage/locate';
import { retrySerializable } from '../../util/db-retry';
import logger from '../../util/logger';
import { originalAnnotations } from '../../util/original-language';
import {
  splitOversizedParagraphs,
  splitOversizedSegments,
} from '../../util/paragraphs';
import { WHISPER } from '../../util/transcript-engine';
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
            // than the transcript JSON has. Rounding both sides to 32 bits
            // lets an unchanged transcript match what's stored.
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
  {
    provisional = false,
    ...options
  }: ReplaceOptions & {
    /**
     * A better version is coming: store this one only if there's nothing
     * finished to show meanwhile.
     */
    provisional?: boolean;
  } = {},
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
  if (
    provisional &&
    (await hasFinishedTranscript(uploadRecordId, parsed.language))
  ) {
    return { paragraphs: 0, changed: false, outdated: false };
  }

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
      originals: originalAnnotations(segs.flatMap((s) => s.words)),
      text: segs
        .map((s) => s.text.trim())
        .join(' ')
        .trim(),
      words,
    };
  });

  // Before this resets it.
  const outdated = await isOutdated(uploadRecordId);
  const changed = await replaceTranscriptParagraphs(
    uploadRecordId,
    rows.map(({ originals: _, ...row }) => row),
    { language: parsed.language, engine: parsed.engine ?? null },
    {
      ...options,
      touchedUp: parsed.touchedUp ?? false,
      originals: new Map(rows.map((row) => [row.order, row.originals])),
    },
  );

  activityLogger.info(
    changed
      ? `Stored ${rows.length} changed transcript paragraphs and invalidated derived LLM state`
      : `Transcript source unchanged; preserved ${rows.length} paragraphs and derived LLM state`,
  );
  return { paragraphs: rows.length, changed, outdated };
}

/** Every transcript-derived summary field, reset. */
export const CLEARED_SUMMARY = {
  summary: null,
  searchSummary: null,
  sections: [],
  summarizedAt: null,
  summaryEmbedding: null,
  searchSummaryEmbedding: null,
} satisfies Partial<typeof UploadRecord.$inferInsert>;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Drop what's keyed by a diarizer label that now means someone else. */
export async function forgetSpeakers(
  tx: Transaction,
  uploadRecordId: string,
): Promise<void> {
  await tx
    .delete(SpeakerAttribution)
    .where(eq(SpeakerAttribution.uploadRecordId, uploadRecordId));
  // Approving one of these would credit the wrong person.
  await tx
    .update(SpeakerTagRequest)
    .set({ status: 'CANCELLED', respondedAt: new Date() })
    .where(
      and(
        eq(SpeakerTagRequest.uploadRecordId, uploadRecordId),
        eq(SpeakerTagRequest.status, 'PENDING'),
      ),
    );
}

type TranscriptParagraphRow = typeof TranscriptParagraph.$inferInsert & {
  speakerEmbedding: unknown;
};

export type ReplaceOptions = {
  /**
   * The words may come from another speech model than the one the speakers
   * were worked out from, even if the stored engine is the same: drop the
   * names given to them, as for a change of engine.
   */
  forgetSpeakerNames?: boolean;
  /**
   * The stored transcript is of the same audio: put the speakers people gave
   * single paragraphs on the paragraphs that now have most of their words.
   * Not after a change of speech model, whose speakers may be others.
   */
  keepParagraphLabels?: boolean;
  /**
   * `keepSpeakers` gave the new transcript the stored one's speakers, so every
   * name and label still fits, whatever the speech model.
   */
  keepSpeakers?: boolean;
  /** The retranscription run that made the new transcript. */
  runId?: string;
  /** Whether the run's transcript is touched up. */
  touchedUp?: boolean;
  /** The stored transcript, only divided into other paragraphs. */
  regrouped?: boolean;
  /** ORIGINAL annotations for the new paragraphs, by their order. */
  originals?: ReadonlyMap<number, ReturnType<typeof originalAnnotations>>;
};

/**
 * Whether the upload shows a finished transcript of its current file: the
 * summary comes last, and a changed transcript clears it. One in another
 * language than the new one was a mistake, so it doesn't count.
 */
async function hasFinishedTranscript(
  uploadRecordId: string,
  language: string,
): Promise<boolean> {
  const finished = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        eq(UploadRecord.id, uploadRecordId),
        isNotNull(UploadRecord.summarizedAt),
        or(
          isNull(UploadRecord.transcriptLanguage),
          eq(UploadRecord.transcriptLanguage, language),
        ),
        or(
          isNull(UploadRecord.uploadFinalizedAt),
          gte(UploadRecord.summarizedAt, UploadRecord.uploadFinalizedAt),
        ),
        exists(
          db
            .select({ id: TranscriptParagraph.id })
            .from(TranscriptParagraph)
            .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId)),
        ),
      ),
    );
  return finished.length > 0;
}

/** The labels of `old` paragraphs, by the index of the `rows` they go to. */
export function carryParagraphLabels<Label extends { label: string }>(
  old: ReadonlyArray<{
    start: number;
    end: number;
    speaker: string | null;
    /** The label as a speaker, where the new transcript may have it as one. */
    labelSpeaker?: string | null;
    label: Label | null;
  }>,
  rows: ReadonlyArray<Pick<TranscriptSourceParagraph, 'speaker' | 'words'>>,
): Map<number, Label> {
  const carried = new Map<number, Label>();
  for (const [index, { speaker, words }] of rows.entries()) {
    // Several old paragraphs can have the same one.
    const counts = new Map<string | null, { label: Label | null; n: number }>();
    for (const word of words) {
      const then = old.filter(
        (p) => p.start <= word.start && word.start <= p.end,
      );
      // Two speakers can talk at once, so the time alone isn't enough, unless
      // the label was changed after its speaker was copied.
      const from =
        then.find((p) => p.speaker === speaker || p.labelSpeaker === speaker) ??
        then.find((p) => p.labelSpeaker);
      const label = from?.label ?? null;
      const key = label?.label ?? null;
      const count = counts.get(key) ?? { label, n: 0 };
      count.n += 1;
      counts.set(key, count);
    }
    const [most] = [...counts.values()].sort((a, b) => b.n - a.n);
    if (most?.label) carried.set(index, most.label);
  }
  return carried;
}

async function insertOriginals(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  /** The paragraphs' ids by their order. */
  ids: ReadonlyMap<number, string>,
  originals: ReplaceOptions['originals'] = new Map(),
): Promise<void> {
  const updatedAt = new Date();
  const rows = [...originals].flatMap(([order, list]) => {
    const paragraphId = ids.get(order);
    return paragraphId
      ? list.map((mark) => ({
          ...mark,
          paragraphId,
          kind: 'ORIGINAL' as const,
          updatedAt,
        }))
      : [];
  });
  if (rows.length > 0) await tx.insert(Annotation).values(rows);
}

/**
 * Replace an upload's transcript paragraphs with `rows` and record its
 * transcript language and speech model. A change from what's stored invalidates every
 * transcript-derived state (annotations cascade, summary, study guide); the
 * same paragraphs again are a no-op. Returns whether anything changed.
 */
/** Whether an earlier pipeline version made what the upload has. */
async function isOutdated(uploadRecordId: string): Promise<boolean> {
  const [row] = await db
    .select({ version: UploadRecord.transcriptPipelineVersion })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId));
  return !!row && row.version < CURRENT_TRANSCRIPT_PIPELINE_VERSION;
}

export async function replaceTranscriptParagraphs(
  uploadRecordId: string,
  rows: Array<TranscriptParagraphRow & TranscriptSourceParagraph>,
  { language, engine }: { language: string | null; engine: string | null },
  {
    forgetSpeakerNames = false,
    keepParagraphLabels = false,
    keepSpeakers = false,
    runId,
    touchedUp = false,
    regrouped = false,
    originals,
  }: ReplaceOptions = {},
): Promise<boolean> {
  const changed = await retrySerializable(() =>
    db.transaction(
      async (tx) => {
        const existing = await tx
          .select({
            id: TranscriptParagraph.id,
            order: TranscriptParagraph.order,
            start: TranscriptParagraph.start,
            end: TranscriptParagraph.end,
            speaker: TranscriptParagraph.speaker,
            speakerEmbedding: TranscriptParagraph.speakerEmbedding,
            text: TranscriptParagraph.text,
            words: TranscriptParagraph.words,
          })
          .from(TranscriptParagraph)
          .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
          .orderBy(TranscriptParagraph.order);

        const noteMadeBy = async (newParagraphId: string | undefined) => {
          if (!newParagraphId) return;
          const note = (values: object, rows: SQL | undefined) =>
            tx
              .update(Retranscription)
              .set({
                stats: sql`coalesce(${Retranscription.stats}, '{}'::jsonb) || ${JSON.stringify(values)}::jsonb`,
              })
              .where(
                and(eq(Retranscription.uploadRecordId, uploadRecordId), rows),
              );
          if (runId) {
            // For `isWhisperByRun` and `publishStoredTranscript`.
            await note(
              { newParagraphId, newTouchedUp: touchedUp },
              eq(Retranscription.runId, runId),
            );
          } else if (regrouped && existing.length > 0) {
            // What a run made or backed up is now in these.
            for (const key of ['newParagraphId', 'paragraphId']) {
              await note(
                { [key]: newParagraphId },
                inArray(
                  sql`${Retranscription.stats}->>${key}`,
                  existing.map((p) => p.id),
                ),
              );
            }
          }
        };

        if (
          fingerprintTranscriptSource(existing) ===
          fingerprintTranscriptSource(rows)
        ) {
          // The same words, with more known about them than last time.
          if (
            [...(originals?.values() ?? [])].some((list) => list.length > 0)
          ) {
            await tx.delete(Annotation).where(
              and(
                inArray(
                  Annotation.paragraphId,
                  existing.map((p) => p.id),
                ),
                eq(Annotation.kind, 'ORIGINAL'),
              ),
            );
            const ids = new Map(existing.map((p) => [p.order, p.id]));
            await insertOriginals(tx, ids, originals);
          }
          // The run makes its annotations again all the same.
          if (runId) await noteMadeBy(existing[0]?.id);
          return false;
        }

        const [stored] = await tx
          .select({ engine: UploadRecord.transcriptEngine })
          .from(UploadRecord)
          .where(eq(UploadRecord.id, uploadRecordId));
        // Names are kept by the diarizer's label, and from another model's
        // words it can give the same label to someone else. Not when there is
        // only one speaker to confuse.
        const newModel =
          !keepSpeakers &&
          (forgetSpeakerNames ||
            (stored?.engine ?? WHISPER) !== (engine ?? WHISPER));
        const speakers = [existing, rows].map(
          (paragraphs) => new Set(paragraphs.map((p) => p.speaker)),
        );
        const oneSpeaker =
          speakers.every((s) => s.size === 1) &&
          existing[0]?.speaker === rows[0]?.speaker;

        const labelled =
          (keepParagraphLabels || keepSpeakers) && !newModel
            ? await tx
                .select({
                  start: TranscriptParagraph.start,
                  end: TranscriptParagraph.end,
                  speaker: TranscriptParagraph.speaker,
                  // `keepSpeakers` made the labels the speakers, but not those
                  // set since, while the touch-up waited.
                  labelSpeaker: keepSpeakers
                    ? SpeakerParagraphLabel.label
                    : sql<null>`null`,
                  label: SpeakerParagraphLabel,
                })
                .from(TranscriptParagraph)
                .leftJoin(
                  SpeakerParagraphLabel,
                  eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
                )
                .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
            : [];

        await tx
          .delete(TranscriptParagraph)
          .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId));
        if (rows.length > 0) {
          const inserted = await tx
            .insert(TranscriptParagraph)
            .values(rows)
            .returning({
              id: TranscriptParagraph.id,
              order: TranscriptParagraph.order,
            });
          const ids = new Map(inserted.map(({ id, order }) => [order, id]));
          const labels = [...carryParagraphLabels(labelled, rows)].flatMap(
            ([index, { id: _, ...label }]) => {
              const paragraphId = ids.get(rows[index]?.order ?? -1);
              return paragraphId ? [{ ...label, paragraphId }] : [];
            },
          );
          if (labels.length > 0) {
            await tx.insert(SpeakerParagraphLabel).values(labels);
          }
          await insertOriginals(tx, ids, originals);
          await noteMadeBy(inserted[0]?.id);
        }
        // Paragraph deletion cascades annotations. Clear every summary field as
        // part of the same source-version transition so a no-outline transcript
        // cannot retain a stale summary that the submission stage would skip.
        await tx
          .update(UploadRecord)
          // The engine goes with the paragraphs: it says whether they still
          // need backing up before being replaced.
          .set({
            ...CLEARED_SUMMARY,
            transcriptEngine: engine,
            // The backfill's annotations went with the old paragraphs.
            annotationsBackfilledAt: null,
            // Until these are annotated and summarized too.
            transcriptPipelineVersion: 1,
          })
          .where(eq(UploadRecord.id, uploadRecordId));
        if (newModel && !oneSpeaker) {
          await forgetSpeakers(tx, uploadRecordId);
        }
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
  // before the columns existed pick them up on their next pass.
  await db
    .update(UploadRecord)
    .set({ transcriptLanguage: language, transcriptEngine: engine })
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

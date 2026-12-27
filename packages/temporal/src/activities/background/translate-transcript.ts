import {
  Annotation,
  db,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadRecord,
} from '@letschurch/db';
import { ApplicationFailure } from '@temporalio/activity';
import { and, asc, count, eq, inArray, max, min } from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import pMap from 'p-map';

import { whileHeartbeating } from '../../util/heartbeat';
import {
  ANNOTATE_FALLBACK_MODEL,
  ANNOTATE_MODEL,
  createChatCompletionTracked,
} from '../../util/llm';
import logger from '../../util/logger';
import {
  buildTranslationChunks,
  buildTranslationSystemPrompt,
  parseTranslationChunk,
  type TranslatedParagraph,
  type TranslationAnnotation,
  type TranslationChunk,
  type TranslationParagraph,
} from '../../util/translate-transcript';
import { TRANSLATION_LANGUAGE } from '../../util/upload-metadata-hash';
import { assertSameWords, lockUploadAnnotations } from './annotation-lock';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/translate-transcript',
});

export { TRANSLATION_LANGUAGE };
export const TRANSLATE_MODEL = ANNOTATE_MODEL;
// Chunks are independent calls; a few at once keeps an hour-long sermon to a
// couple of minutes without leaning on the Flex queue.
const CHUNK_CONCURRENCY = 4;
const MAX_COMPLETION_TOKENS = 16_384;

async function translateChunk(
  chunk: TranslationChunk,
  annotations: TranslationAnnotation[],
  sourceLanguage: string,
  uploadRecordId: string,
): Promise<Array<TranslatedParagraph & { model: string }>> {
  const call = async (c: TranslationChunk) => {
    const completion = await createChatCompletionTracked({
      tracking: { activity: 'translateTranscript', uploadRecordId },
      model: TRANSLATE_MODEL,
      service_tier: 'flex',
      // Same content-filter fallback as annotation: sermons are frank about
      // sin, violence and politics, which OpenAI's classifier sometimes
      // blocks.
      fallbackModel: ANNOTATE_FALLBACK_MODEL,
      max_completion_tokens: MAX_COMPLETION_TOKENS,
      messages: [
        {
          role: 'system',
          content: buildTranslationSystemPrompt(sourceLanguage),
        },
        { role: 'user', content: c.body },
      ],
    });
    const reply = completion.choices[0]?.message.content;
    invariant(reply, 'Translation model returned no content');
    // The fallback model may have answered; record whichever did.
    const { translated, missing } = parseTranslationChunk(c, reply);
    return {
      translated: translated.map((t) => ({ ...t, model: completion.model })),
      missing,
    };
  };

  const first = await call(chunk);
  if (first.missing.length === 0) return first.translated;

  // The model merged or dropped some paragraphs: ask again for just those,
  // keeping their annotations.
  moduleLogger.warn(
    { uploadRecordId, context: { missing: first.missing.length } },
    'Translation dropped paragraphs; retrying them',
  );
  // A dropped paragraph's text usually went into the one before it, so
  // re-translate that one too rather than keep it with the merged text.
  const redo = chunk.paragraphs.filter((p, i) => {
    const next = chunk.paragraphs[i + 1];
    return first.missing.includes(p) || (next && first.missing.includes(next));
  });
  const missingIds = new Set(redo.map((p) => p.id));
  const [retryChunk] = buildTranslationChunks(
    redo,
    annotations.filter((a) => missingIds.has(a.paragraphId)),
    Number.POSITIVE_INFINITY,
  );
  invariant(retryChunk, 'No retry chunk for missing paragraphs');
  const second = await call(retryChunk);
  if (second.missing.length > 0) {
    // Asking a third time rarely helps and re-bills every chunk; fail so the
    // annotate workflow indexes the upload without a translation.
    throw ApplicationFailure.nonRetryable(
      `Translation dropped ${second.missing.length} paragraph(s) twice (orders ${second.missing
        .map((p) => p.order)
        .join(', ')})`,
    );
  }
  return [
    ...first.translated.filter((t) => !missingIds.has(t.paragraphId)),
    ...second.translated,
  ];
}

/**
 * Translate a non-English transcript into English, paragraph by paragraph,
 * carrying its annotations into the translation (see
 * util/translate-transcript.ts). A no-op for English transcripts and, unless `force`, for
 * uploads that are already fully translated.
 */
export default async function translateTranscript(
  uploadRecordId: string,
  options: { force?: boolean } = {},
) {
  return whileHeartbeating(() =>
    translateTranscriptActivity(uploadRecordId, options),
  );
}

async function translateTranscriptActivity(
  uploadRecordId: string,
  { force = false }: { force?: boolean },
) {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'translateTranscript',
    context: { args: { uploadRecordId, force } },
  });

  const upload = await db
    .select({ language: UploadRecord.transcriptLanguage })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);
  invariant(upload, `Upload record ${uploadRecordId} not found`);
  const sourceLanguage = upload.language;
  if (!sourceLanguage || sourceLanguage === TRANSLATION_LANGUAGE) {
    activityLogger.info(
      `Transcript language is ${sourceLanguage ?? 'unknown'}; nothing to translate`,
    );
    // A re-transcription can find English where it found another language
    // before; drop that earlier translation rather than keep serving it.
    await db.transaction(async (tx) => {
      await lockUploadAnnotations(tx, uploadRecordId);
      await tx
        .delete(TranscriptParagraphTranslation)
        .where(
          inArray(
            TranscriptParagraphTranslation.paragraphId,
            tx
              .select({ id: TranscriptParagraph.id })
              .from(TranscriptParagraph)
              .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId)),
          ),
        );
    });
    return { translated: 0, skipped: 'language' as const };
  }

  const paragraphs: TranslationParagraph[] = await db
    .select({
      id: TranscriptParagraph.id,
      order: TranscriptParagraph.order,
      start: TranscriptParagraph.start,
      end: TranscriptParagraph.end,
      text: TranscriptParagraph.text,
      words: TranscriptParagraph.words,
    })
    .from(TranscriptParagraph)
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .orderBy(asc(TranscriptParagraph.order));
  if (paragraphs.length === 0) {
    activityLogger.info('No transcript paragraphs; nothing to translate');
    return { translated: 0, skipped: 'empty' as const };
  }
  const paragraphIds = paragraphs.map((p) => p.id);

  if (!force) {
    // Complete when every paragraph has a row and none is older than the
    // newest annotation: annotations rewritten since (new ids) need a fresh
    // translation, even if a forced one failed after the rewrite.
    const [{ existing, oldest } = { existing: 0, oldest: null }] = await db
      .select({
        existing: count(),
        oldest: min(TranscriptParagraphTranslation.updatedAt),
      })
      .from(TranscriptParagraphTranslation)
      .where(
        and(
          inArray(TranscriptParagraphTranslation.paragraphId, paragraphIds),
          eq(TranscriptParagraphTranslation.language, TRANSLATION_LANGUAGE),
        ),
      );
    const [{ newest } = { newest: null }] = await db
      .select({ newest: max(Annotation.updatedAt) })
      .from(Annotation)
      .where(inArray(Annotation.paragraphId, paragraphIds));
    if (
      existing === paragraphs.length &&
      (!newest || (oldest && oldest >= newest))
    ) {
      activityLogger.info('Already translated (force=false)');
      return { translated: 0, skipped: 'existing' as const };
    }
  }

  const rows = await db
    .select({
      id: Annotation.id,
      paragraphId: Annotation.paragraphId,
      kind: Annotation.kind,
      startWord: Annotation.startWord,
      endWord: Annotation.endWord,
      metadata: Annotation.metadata,
    })
    .from(Annotation)
    .where(inArray(Annotation.paragraphId, paragraphIds));
  // The words an ORIGINAL one covers are in the original transcript only.
  const annotations = rows.flatMap(
    ({ kind, ...row }): TranslationAnnotation[] =>
      kind === 'ORIGINAL' ? [] : [{ ...row, kind }],
  );

  const chunks = buildTranslationChunks(paragraphs, annotations);
  activityLogger.info(
    `Translating ${paragraphs.length} paragraphs from ${sourceLanguage} in ${chunks.length} chunk(s) with ${TRANSLATE_MODEL}`,
  );
  const translated = (
    await pMap(
      chunks,
      (chunk) =>
        translateChunk(chunk, annotations, sourceLanguage, uploadRecordId),
      { concurrency: CHUNK_CONCURRENCY },
    )
  ).flat();

  const byParagraph = new Map(translated.map((t) => [t.paragraphId, t]));
  // Paragraphs without words weren't sent; they translate to nothing.
  for (const p of paragraphs) {
    if (p.words.length === 0) {
      byParagraph.set(p.id, {
        paragraphId: p.id,
        text: '',
        words: [],
        annotations: [],
        model: TRANSLATE_MODEL,
      });
    }
  }
  const ordered = paragraphs.map((p) => {
    const t = byParagraph.get(p.id);
    invariant(t, `Paragraph ${p.order} has no translation`);
    return t;
  });

  const now = new Date();
  await db.transaction(async (tx) => {
    // Same lock as annotation writers, so a concurrent annotation rewrite
    // and this insert serialize.
    await lockUploadAnnotations(tx, uploadRecordId);
    await assertSameWords(tx, paragraphs);
    await tx
      .delete(TranscriptParagraphTranslation)
      .where(
        and(
          inArray(TranscriptParagraphTranslation.paragraphId, paragraphIds),
          eq(TranscriptParagraphTranslation.language, TRANSLATION_LANGUAGE),
        ),
      );
    // A paragraph replaced since we read it is gone (cascade); skip it.
    const live = new Set(
      (
        await tx
          .select({ id: TranscriptParagraph.id })
          .from(TranscriptParagraph)
          .where(inArray(TranscriptParagraph.id, paragraphIds))
      ).map((r) => r.id),
    );
    const rows = ordered
      .filter((t) => live.has(t.paragraphId))
      .map((t) => ({
        paragraphId: t.paragraphId,
        language: TRANSLATION_LANGUAGE,
        text: t.text,
        words: t.words,
        annotations: t.annotations,
        model: t.model,
        updatedAt: now,
      }));
    if (rows.length > 0) {
      await tx.insert(TranscriptParagraphTranslation).values(rows);
    }
  });

  activityLogger.info(
    `Translated ${ordered.length} paragraphs; ${ordered.reduce((n, t) => n + t.annotations.length, 0)} annotations placed`,
  );
  return { translated: ordered.length, skipped: null };
}

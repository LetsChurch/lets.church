import { Channel, db, UploadRecord, UploadTranslation } from '@letschurch/db';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { and, eq } from 'drizzle-orm';
import { invariant } from 'es-toolkit';
import { z } from 'zod';

import { whileHeartbeating } from '../../util/heartbeat';
import {
  ANNOTATE_FALLBACK_MODEL,
  createChatCompletionTracked,
} from '../../util/llm';
import logger from '../../util/logger';
import { languageName } from '../../util/translate-transcript';
import { effectiveLanguage } from '../../util/upload-language';
import {
  metadataSourceHash,
  textHash,
  TRANSLATION_LANGUAGE,
} from '../../util/upload-metadata-hash';
import { TRANSLATE_MODEL } from './translate-transcript';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/translate-upload-metadata',
});

// The output is short (a title, a description, a 250-word summary and a
// 200-word search summary), but the model reasons first, and a description can
// run long; the transcript translation's cap leaves room for both.
const MAX_COMPLETION_TOKENS = 16_384;

export function buildMetadataTranslationSystemPrompt(
  sourceLanguage: string,
): string {
  const source = languageName(sourceLanguage);
  return `You translate the details of a sermon or talk from ${source} into English, for a Christian media platform's search.

The user message is a JSON object whose fields are text in ${source}. Return ONLY a JSON object with the same keys, each holding the English translation of that field (no markdown code fences, no commentary). A field that is null stays null. Text that is already in English is returned unchanged.

- Translate faithfully and naturally, as a careful human translator would. Do not summarize, shorten, explain or add to the text.
- Keep names of people, churches and places as they are.
- Write Bible book names, references and well-known verses the way English Bibles do.
- Keep line breaks and links in a description.`;
}

const translationSchema = z.object({
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  searchSummary: z.string().nullable().optional(),
});

/** Parse the model's reply: defensive fence strip, then JSON and zod. */
export function parseMetadataTranslation(
  raw: string,
): z.infer<typeof translationSchema> {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  return translationSchema.parse(JSON.parse(stripped));
}

// The activity's cancellation signal; none outside an activity (tests).
function cancellationSignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

/** Fields sent with text that the reply left out or blank. */
export function droppedFields(
  input: Record<string, string | null>,
  output: Record<string, string | null | undefined>,
): string[] {
  return Object.entries(input)
    .filter(([key, text]) => text !== null && !present(output[key] ?? null))
    .map(([key]) => key);
}

// A blank field has nothing to translate.
const present = (text: string | null) => (text?.trim() ? text : null);

export type TranslateUploadMetadataOptions = {
  /**
   * Also translate `searchSummary` into English, in place, for uploads
   * summarized before the summary prompt wrote it in English. The backfill
   * sets it; re-embed the summaries when the result says it changed.
   */
  searchSummary?: boolean;
};

export type TranslateUploadMetadataResult = {
  translated: boolean;
  searchSummaryChanged: boolean;
  skipped: 'language' | 'deleted' | 'existing' | 'changed' | null;
};

/**
 * Translate a non-English upload's title, description and summary into
 * English and store them in `upload_translation`, for search. A no-op for
 * English uploads (dropping any old translation), for uploads whose language
 * is unknown, and when the stored translation was made from the current text.
 * One small OpenAI Flex call per upload.
 */
export default async function translateUploadMetadata(
  uploadRecordId: string,
  options: TranslateUploadMetadataOptions = {},
): Promise<TranslateUploadMetadataResult> {
  return whileHeartbeating(() =>
    translateUploadMetadataActivity(uploadRecordId, options),
  );
}

async function translateUploadMetadataActivity(
  uploadRecordId: string,
  {
    searchSummary: includeSearchSummary = false,
  }: TranslateUploadMetadataOptions,
): Promise<TranslateUploadMetadataResult> {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'translateUploadMetadata',
    context: { args: { uploadRecordId, includeSearchSummary } },
  });

  const upload = await db
    .select({
      override: UploadRecord.languageOverride,
      detected: UploadRecord.transcriptLanguage,
      channelDefault: Channel.defaultLanguage,
      title: UploadRecord.title,
      description: UploadRecord.description,
      summary: UploadRecord.summary,
      searchSummary: UploadRecord.searchSummary,
      deletedAt: UploadRecord.deletedAt,
    })
    .from(UploadRecord)
    .leftJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);
  // Gone or tombstoned: nothing to translate, and retrying won't change that.
  if (!upload || upload.deletedAt) {
    return {
      translated: false,
      searchSummaryChanged: false,
      skipped: 'deleted',
    };
  }

  const sourceLanguage = effectiveLanguage(upload);
  if (!sourceLanguage || sourceLanguage === TRANSLATION_LANGUAGE) {
    // A re-transcription or an editor can find English where another
    // language was known before; drop that earlier translation rather than
    // keep indexing it.
    await db
      .delete(UploadTranslation)
      .where(
        and(
          eq(UploadTranslation.uploadRecordId, uploadRecordId),
          eq(UploadTranslation.language, TRANSLATION_LANGUAGE),
        ),
      );
    return {
      translated: false,
      searchSummaryChanged: false,
      skipped: 'language',
    };
  }

  const sourceHash = metadataSourceHash(upload);
  const existing = await db
    .select({
      sourceHash: UploadTranslation.sourceHash,
      searchSummaryHash: UploadTranslation.searchSummaryHash,
    })
    .from(UploadTranslation)
    .where(
      and(
        eq(UploadTranslation.uploadRecordId, uploadRecordId),
        eq(UploadTranslation.language, TRANSLATION_LANGUAGE),
      ),
    )
    .then((r) => r[0]);
  if (
    existing?.sourceHash === sourceHash &&
    (!includeSearchSummary || existing.searchSummaryHash !== null)
  ) {
    return {
      translated: false,
      searchSummaryChanged: false,
      skipped: 'existing',
    };
  }

  const input = {
    title: present(upload.title),
    description: present(upload.description),
    summary: present(upload.summary),
    ...(includeSearchSummary
      ? { searchSummary: present(upload.searchSummary) }
      : {}),
  };
  // Set when the workflow cancels this run (an edit arrived): stop the call
  // and don't save, since the edit's reindex translates the new text.
  const signal = cancellationSignal();
  let output: z.infer<typeof translationSchema> = {};
  let model = TRANSLATE_MODEL;
  if (Object.values(input).some((v) => v !== null)) {
    const completion = await createChatCompletionTracked({
      tracking: { activity: 'translateUploadMetadata', uploadRecordId },
      model: TRANSLATE_MODEL,
      service_tier: 'flex',
      // Same content-filter fallback as the transcript translation.
      fallbackModel: ANNOTATE_FALLBACK_MODEL,
      response_format: { type: 'json_object' },
      max_completion_tokens: MAX_COMPLETION_TOKENS,
      signal,
      messages: [
        {
          role: 'system',
          content: buildMetadataTranslationSystemPrompt(sourceLanguage),
        },
        { role: 'user', content: JSON.stringify(input) },
      ],
    });
    const reply = completion.choices[0]?.message.content;
    invariant(reply, 'Translation model returned no content');
    output = parseMetadataTranslation(reply);
    model = completion.model;
  }
  // A field sent but missing or blank in the reply would be saved as done
  // and never translated again. Not retried: a text the model won't
  // translate would be paid for again on every attempt, and on every reindex
  // after; a backfill rerun tries a fluke again.
  const dropped = droppedFields(input, output);
  if (dropped.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `Translation left out ${dropped.join(', ')}`,
      'MetadataTranslationIncomplete',
    );
  }
  // Only fields that were sent: a model that invents one doesn't get stored.
  const english = (key: keyof typeof input) =>
    input[key] === null || input[key] === undefined
      ? null
      : present(output[key] ?? null);
  const newSearchSummary = includeSearchSummary
    ? english('searchSummary')
    : null;

  signal?.throwIfAborted();
  const result = await db.transaction(async (tx) => {
    // Lock the upload row so an edit can't land between this check and the
    // write. Edited since it was read: leave it to the reindex the edit
    // started, which translates the new text. Deleted meanwhile: drop it.
    const current = await tx
      .select({
        title: UploadRecord.title,
        description: UploadRecord.description,
        summary: UploadRecord.summary,
        searchSummary: UploadRecord.searchSummary,
        deletedAt: UploadRecord.deletedAt,
      })
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadRecordId))
      .for('update')
      .then((r) => r[0]);
    if (
      !current ||
      current.deletedAt ||
      metadataSourceHash(current) !== sourceHash ||
      current.searchSummary !== upload.searchSummary
    ) {
      return null;
    }
    // Cancelled while it waited for the lock.
    signal?.throwIfAborted();
    const now = new Date();
    const searchSummary = newSearchSummary ?? upload.searchSummary;
    const values = {
      title: english('title'),
      description: english('description'),
      summary: english('summary'),
      sourceHash,
      // Marks the search summary as English, so the backfill doesn't list
      // the upload again. Left as it was when the call didn't include it.
      ...(includeSearchSummary
        ? { searchSummaryHash: textHash(searchSummary ?? '') }
        : {}),
      model,
      updatedAt: now,
    };
    await tx
      .insert(UploadTranslation)
      .values({ uploadRecordId, language: TRANSLATION_LANGUAGE, ...values })
      .onConflictDoUpdate({
        target: [UploadTranslation.uploadRecordId, UploadTranslation.language],
        set: values,
      });
    const searchSummaryChanged =
      newSearchSummary !== null && newSearchSummary !== upload.searchSummary;
    if (searchSummaryChanged) {
      await tx
        .update(UploadRecord)
        .set({ searchSummary: newSearchSummary })
        .where(eq(UploadRecord.id, uploadRecordId));
    }
    return { searchSummaryChanged };
  });

  if (!result) {
    activityLogger.info('Upload changed while translating; not saved');
    return {
      translated: false,
      searchSummaryChanged: false,
      skipped: 'changed',
    };
  }
  activityLogger.info(
    `Translated metadata from ${sourceLanguage}${result.searchSummaryChanged ? ' (search summary too)' : ''}`,
  );
  return {
    translated: true,
    searchSummaryChanged: result.searchSummaryChanged,
    skipped: null,
  };
}

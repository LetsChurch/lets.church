import {
  Channel,
  db,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadModeration,
  UploadRecord,
} from '@letschurch/db';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { and, asc, eq, isNull, lt, or } from 'drizzle-orm';

import { whileHeartbeating } from '../../util/heartbeat';
import {
  decideImagesWithJev,
  decideWithJev,
  isJevConfigured,
  JEV_MAX_INPUT_TOKENS,
  JEV_MODEL,
  JEV_MODEL_ID,
  JevAuthError,
  JevBadResponseError,
  JevInputTooLargeError,
  jevModelId,
  type JevQuestion,
  JevRequestRejectedError,
  type JevResponse,
} from '../../util/jev';
import {
  completeLlmCall,
  createChatCompletionTracked,
  MODERATION_MODEL,
  startLlmCall,
  SUMMARY_FALLBACK_MODEL,
} from '../../util/llm';
import logger from '../../util/logger';
import {
  aggregateScreens,
  isFlagged,
  jevModerationQuestions,
  MODERATION_JUDGE_SYSTEM_PROMPT,
  ModerationDecisionSchema,
  moderationJudgeUserContent,
  type ModerationUpload,
  parseModerationJudgement,
  POLICY_AREA_IDS,
  POLICY_VERSION,
  type ScreenResult,
} from '../../util/moderation-policy';
import { wakeAnnouncer } from '../../util/notification-wake';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/moderate-upload',
});

// Conservative characters-per-token for English ASR text (measured ~4.4 on
// production transcripts). Only sizes the first split: when Jev still says the
// input is too large, the chunks shrink and the call is retried.
const CHARS_PER_TOKEN = 3.8;
// Headroom for the JSON envelope and tokenizer differences.
const JEV_TOKEN_MARGIN = 1_500;
// Splitting stops once chunks would be smaller than this: a refusal at that
// size isn't about length.
const MIN_CHUNK_CHARS = 2_000;
// The LLM judge reads the whole transcript; cap pathological lengths so one
// upload can't cross into the model's long-context price tier.
const JUDGE_MAX_TRANSCRIPT_CHARS = 600_000;
// Only the transcript is chunked, so cap the metadata that rides along with
// every chunk; a pathological description could otherwise fill the window.
const MAX_TITLE_CHARS = 500;
const MAX_DESCRIPTION_CHARS = 10_000;

type LoadedUpload = {
  upload: ModerationUpload;
  paragraphs: string[];
  deleted: boolean;
  channelExcluded: boolean;
  transcribingFinishedAt: Date | null;
  metadataEditedAt: Date | null;
  uploadFinalizedAt: Date | null;
  createdAt: Date;
};

async function loadUpload(
  uploadRecordId: string,
): Promise<LoadedUpload | null> {
  const row = await db
    .select({
      title: UploadRecord.title,
      description: UploadRecord.description,
      transcriptLanguage: UploadRecord.transcriptLanguage,
      languageOverride: UploadRecord.languageOverride,
      deletedAt: UploadRecord.deletedAt,
      transcribingFinishedAt: UploadRecord.transcribingFinishedAt,
      metadataEditedAt: UploadRecord.metadataEditedAt,
      uploadFinalizedAt: UploadRecord.uploadFinalizedAt,
      createdAt: UploadRecord.createdAt,
      channelName: Channel.name,
      channelExcluded: Channel.excludeFromModeration,
    })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(eq(UploadRecord.id, uploadRecordId))
    .then((r) => r[0]);
  if (!row) return null;

  // Prefer the English machine translation of each paragraph when one
  // exists, so non-English uploads are judged in the language the policy and
  // the moderators read.
  const rows = await db
    .select({
      text: TranscriptParagraph.text,
      english: TranscriptParagraphTranslation.text,
    })
    .from(TranscriptParagraph)
    .leftJoin(
      TranscriptParagraphTranslation,
      and(
        eq(TranscriptParagraphTranslation.paragraphId, TranscriptParagraph.id),
        eq(TranscriptParagraphTranslation.language, 'en'),
      ),
    )
    .where(eq(TranscriptParagraph.uploadRecordId, uploadRecordId))
    .orderBy(asc(TranscriptParagraph.order));
  const translated = rows.some((r) => r.english !== null);
  const paragraphs = rows.map((r) => r.english ?? r.text);
  const language = row.languageOverride ?? row.transcriptLanguage;
  return {
    upload: {
      channel: row.channelName,
      title: row.title?.slice(0, MAX_TITLE_CHARS) ?? null,
      description: row.description?.slice(0, MAX_DESCRIPTION_CHARS) ?? null,
      transcriptLanguage: translated
        ? `en (machine translation from ${language ?? 'unknown'})`
        : language,
      transcript: paragraphs.join('\n\n'),
    },
    paragraphs,
    deleted: row.deletedAt !== null,
    channelExcluded: row.channelExcluded,
    transcribingFinishedAt: row.transcribingFinishedAt,
    metadataEditedAt: row.metadataEditedAt,
    uploadFinalizedAt: row.uploadFinalizedAt,
    createdAt: row.createdAt,
  };
}

/**
 * Split paragraphs into transcript chunks of at most `maxChars`, breaking
 * between paragraphs where possible and inside an oversized paragraph when
 * not. Always returns at least one (possibly empty) chunk so uploads without
 * a transcript are still screened on their metadata.
 */
export function chunkParagraphs(
  paragraphs: ReadonlyArray<string>,
  maxChars: number,
): string[] {
  const chunks: string[] = [];
  let current = '';
  const push = () => {
    if (current.length > 0) chunks.push(current);
    current = '';
  };
  for (const paragraph of paragraphs) {
    for (let i = 0; i < paragraph.length; i += maxChars) {
      const piece = paragraph.slice(i, i + maxChars);
      const joined = current.length > 0 ? `${current}\n\n${piece}` : piece;
      if (joined.length > maxChars) {
        push();
        current = piece;
      } else {
        current = joined;
      }
    }
  }
  push();
  return chunks.length > 0 ? chunks : [''];
}

function toScreenResult(
  response: JevResponse,
  areaIds: ReadonlyArray<string>,
): ScreenResult {
  const decisionAnswer = response.answers.decision;
  if (decisionAnswer?.type !== 'choice') {
    throw new JevBadResponseError(
      'Jev response is missing the decision answer',
    );
  }
  const areas: Record<string, number> = {};
  for (const id of areaIds) {
    const answer = response.answers[`area_${id}`];
    if (answer?.type !== 'noul') {
      throw new JevBadResponseError(`Jev response is missing the ${id} answer`);
    }
    areas[id] = answer.noul;
  }
  const decision = ModerationDecisionSchema.safeParse(decisionAnswer.choice);
  if (!decision.success) {
    throw new JevBadResponseError(
      `Jev chose an unknown decision: ${decisionAnswer.choice.slice(0, 50)}`,
    );
  }
  return {
    decision: decision.data,
    decisionProbabilities: decisionAnswer.probabilities,
    areas,
  };
}

function activitySignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

type JevRequest = {
  activity: string;
  uploadRecordId: string | null;
  questions: Record<string, JevQuestion>;
  model?: string;
} & (
  | { state: Record<string, unknown> }
  /** JPEGs, asked about as `image`. */
  | { images: ReadonlyArray<Uint8Array> }
);

/**
 * One Jev request, audited in llm_call like every model call.
 */
export async function askJev({
  activity,
  uploadRecordId,
  questions,
  model = JEV_MODEL,
  ...subject
}: JevRequest): Promise<JevResponse> {
  const started = await startLlmCall({
    model: jevModelId(model),
    activity,
    uploadRecordId,
  });
  const t0 = Date.now();
  try {
    const options = { model, signal: activitySignal() };
    const response = await ('images' in subject
      ? decideImagesWithJev(subject.images, questions, options)
      : decideWithJev(subject.state, questions, options));
    await completeLlmCall(started, {
      promptTokens: response.usage.input_tokens,
      completionTokens: response.usage.output_tokens,
      durationMs: Date.now() - t0,
      outcome: 'success',
      responseText: JSON.stringify(response.answers),
    });
    return response;
  } catch (error) {
    await completeLlmCall(started, {
      promptTokens: null,
      completionTokens: null,
      durationMs: Date.now() - t0,
      outcome:
        error instanceof JevInputTooLargeError
          ? 'guard_input_too_large'
          : 'create_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    }).catch(() => {});
    throw error;
  }
}

/**
 * One Jev screen. Shared by the upload, comment and image screens; the state
 * holds the item under the key the questions name. `areaIds` are the policy
 * areas those questions cover.
 */
export async function screenWithJev(
  request: JevRequest,
  areaIds: ReadonlyArray<string> = POLICY_AREA_IDS,
): Promise<ScreenResult> {
  return toScreenResult(await askJev(request), areaIds);
}

function screenChunk(
  uploadRecordId: string,
  upload: ModerationUpload,
): Promise<ScreenResult> {
  return screenWithJev({
    activity: 'screenUploadModeration',
    uploadRecordId,
    state: { upload },
    questions: jevModerationQuestions(),
  });
}

/**
 * Jev failures that asking again won't fix, as the non-retryable activity
 * failures the workflows expect. Anything else (an outage, a
 * rate limit, a timeout) is rethrown as is, to be retried.
 */
export function rethrowJevFailure(error: unknown): never {
  if (error instanceof JevInputTooLargeError) {
    throw ApplicationFailure.nonRetryable(error.message, 'JevInputTooLarge');
  }
  if (error instanceof JevBadResponseError) {
    throw ApplicationFailure.nonRetryable(error.message, 'JevBadResponse');
  }
  if (error instanceof JevAuthError) {
    throw ApplicationFailure.nonRetryable(error.message, 'JevAuthRejected');
  }
  if (error instanceof JevRequestRejectedError) {
    throw ApplicationFailure.nonRetryable(error.message, 'JevRequestRejected');
  }
  throw error;
}

/**
 * About how many characters make a token in this text. English runs near
 * CHARS_PER_TOKEN; Chinese, Japanese and Korean can take a token or more per
 * character, so a transcript in those scripts (one with no English
 * translation) starts with chunks small enough to fit.
 */
export function charsPerToken(text: string): number {
  const sample = text.slice(0, 20_000);
  if (sample.length === 0) return CHARS_PER_TOKEN;
  // CJK, kana, Hangul and full-width forms: U+2E80 and up, below surrogates.
  const wide = sample.match(/[\u2E80-\uD7FF\uF900-\uFFEF]/g)?.length ?? 0;
  const share = wide / sample.length;
  // A wide character is counted as 1.5 tokens.
  return 1 / ((1 - share) / CHARS_PER_TOKEN + share * 1.5);
}

async function screenAll(
  uploadRecordId: string,
  loaded: LoadedUpload,
): Promise<{ screen: ScreenResult; chunks: number }> {
  const overheadTokens =
    JSON.stringify(jevModerationQuestions()).length / CHARS_PER_TOKEN +
    JSON.stringify({ ...loaded.upload, transcript: '' }).length /
      CHARS_PER_TOKEN;
  let maxChars = Math.max(
    MIN_CHUNK_CHARS,
    Math.floor(
      (JEV_MAX_INPUT_TOKENS - overheadTokens - JEV_TOKEN_MARGIN) *
        charsPerToken(loaded.upload.transcript),
    ),
  );
  for (;;) {
    const chunks = chunkParagraphs(loaded.paragraphs, maxChars);
    try {
      const results: ScreenResult[] = [];
      for (const transcript of chunks) {
        results.push(
          await screenChunk(uploadRecordId, {
            ...loaded.upload,
            transcript,
          }),
        );
      }
      return { screen: aggregateScreens(results), chunks: chunks.length };
    } catch (error) {
      if (error instanceof JevInputTooLargeError) {
        if (maxChars > MIN_CHUNK_CHARS) {
          maxChars = Math.max(MIN_CHUNK_CHARS, Math.floor(maxChars * 0.6));
          continue;
        }
        // Smaller chunks didn't help; retrying the same input won't either.
      }
      rethrowJevFailure(error);
    }
  }
}

export type ScreenUploadModerationResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'unchanged'; needsJudgement: boolean }
  | { outcome: 'screened'; flagged: boolean; needsJudgement: boolean };

/**
 * Screen one upload with Jev against the moderation policy and store the
 * result in `upload_moderation`. A flagged upload lands in the admin queue as
 * PENDING; anything else is CLEAR.
 *
 * Without `force` (the automatic post-transcribe and edit runs), an
 * upload already screened under the current policy since its latest
 * transcript is left as is, so workflow retries are free. When it is stale
 * (re-transcribed, or the policy changed) the screen is refreshed; an
 * admin's review is kept unless the content changed after it, so reviewed
 * uploads don't return to the queue on their own. With `force` (an admin's re-screen) the screen, LLM judgement
 * and any review are replaced.
 *
 * Channels a site admin excluded from moderation are skipped unless the
 * caller is an admin's re-screen (`force`).
 */
export type ScreenUploadOptions = {
  force?: boolean;
  /**
   * Screen even if a screen already looks current. The post-transcribe run
   * sets this: an earlier screen (an edit's) can have run after
   * transcription finished but before the paragraphs or their English
   * translation were stored, and would otherwise hide the transcript from
   * the screen. Unlike `force`, an admin review is kept unless the content
   * is newer than it.
   */
  refresh?: boolean;
  /**
   * The upload has finished processing, so this screen reads everything there
   * is to read. Recorded, because followers aren't told about an upload until
   * such a screen has run (announce-new-uploads.ts).
   */
  processed?: boolean;
  /**
   * Leave an upload alone whose current file has been screened. Set when old
   * uploads are transcribed again: the recording is the same, and a flag would
   * bring back what an admin dismissed.
   */
  onlyUnscreened?: boolean;
};

/**
 * Whether a screen has covered the upload's current file, and its title and
 * description as they are now.
 */
export function isFileScreened(
  screen: { screenedAt: Date; transcriptScreenedAt: Date | null },
  upload: Pick<
    LoadedUpload,
    'uploadFinalizedAt' | 'createdAt' | 'metadataEditedAt'
  >,
): boolean {
  // The first screens, of every upload there was, didn't record this. An edit's
  // screen of a file still being processed doesn't either, but the one that
  // follows does.
  const transcriptAt = screen.transcriptScreenedAt ?? screen.screenedAt;
  return (
    transcriptAt >= (upload.uploadFinalizedAt ?? upload.createdAt) &&
    (!upload.metadataEditedAt || screen.screenedAt >= upload.metadataEditedAt)
  );
}

export default async function screenUploadModeration(
  uploadRecordId: string,
  options: ScreenUploadOptions = {},
): Promise<ScreenUploadModerationResult> {
  const startedAt = new Date();
  const result = await whileHeartbeating(() =>
    screenUpload(uploadRecordId, options),
  );
  // On its own, after the verdict: it holds even when a newer screen or an
  // admin's review kept this one's verdict from being written.
  if (options.processed && result.outcome === 'screened') {
    await db
      .update(UploadModeration)
      .set({ transcriptScreenedAt: startedAt })
      .where(
        and(
          eq(UploadModeration.uploadRecordId, uploadRecordId),
          // A slow screen from an earlier run can finish after a newer one.
          or(
            isNull(UploadModeration.transcriptScreenedAt),
            lt(UploadModeration.transcriptScreenedAt, startedAt),
          ),
        ),
      );
  }
  // 'unchanged' too: it may be a retry of an attempt that died right here.
  if (result.outcome !== 'skipped') await wakeAnnouncer(uploadRecordId);
  return result;
}

async function screenUpload(
  uploadRecordId: string,
  {
    force = false,
    refresh = false,
    onlyUnscreened = false,
  }: ScreenUploadOptions,
): Promise<ScreenUploadModerationResult> {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'screenUploadModeration',
    context: { args: { uploadRecordId, force } },
  });
  if (!isJevConfigured()) {
    activityLogger.warn('TYPESAFE_AI_API_KEY is not set; skipping screen');
    return { outcome: 'skipped', reason: 'jev-not-configured' };
  }
  // Taken before reading the upload: a screen counts as current only for
  // content written before it started, and a screen that started later (of
  // newer content) is never overwritten by this one.
  const startedAt = new Date();
  const loaded = await loadUpload(uploadRecordId);
  if (!loaded || loaded.deleted) {
    return { outcome: 'skipped', reason: 'upload-missing-or-deleted' };
  }
  if (loaded.channelExcluded && !force) {
    return { outcome: 'skipped', reason: 'channel-excluded' };
  }

  const existing = await db
    .select({
      status: UploadModeration.status,
      policyVersion: UploadModeration.policyVersion,
      screenedAt: UploadModeration.screenedAt,
      llmJudgedAt: UploadModeration.llmJudgedAt,
      reviewedAt: UploadModeration.reviewedAt,
      transcriptScreenedAt: UploadModeration.transcriptScreenedAt,
    })
    .from(UploadModeration)
    .where(eq(UploadModeration.uploadRecordId, uploadRecordId))
    .then((r) => r[0]);
  if (
    onlyUnscreened &&
    !force &&
    existing &&
    isFileScreened(existing, loaded)
  ) {
    return { outcome: 'unchanged', needsJudgement: false };
  }
  // The latest change to what the screen reads: a new transcript, or an
  // editor's title or description change.
  const transcriptAt = loaded.transcribingFinishedAt ?? loaded.createdAt;
  const contentAt =
    loaded.metadataEditedAt && loaded.metadataEditedAt > transcriptAt
      ? loaded.metadataEditedAt
      : transcriptAt;
  if (!force && !refresh) {
    if (
      existing &&
      existing.policyVersion === POLICY_VERSION &&
      existing.screenedAt >= contentAt
    ) {
      return {
        outcome: 'unchanged',
        needsJudgement:
          existing.status === 'PENDING' && existing.llmJudgedAt === null,
      };
    }
  }

  const { screen: result, chunks } = await screenAll(uploadRecordId, loaded);
  const flagged = isFlagged(result);
  const now = new Date();
  const screenValues = {
    policyVersion: POLICY_VERSION,
    screenModel: JEV_MODEL_ID,
    screenDecision: result.decision,
    screenDecisionProbabilities: result.decisionProbabilities,
    screenAreas: result.areas,
    screenChunks: chunks,
    screenedAt: startedAt,
    updatedAt: now,
  };
  const noNewerScreen = or(
    isNull(UploadModeration.screenedAt),
    lt(UploadModeration.screenedAt, startedAt),
  );

  // An automatic re-screen of content an admin already reviewed (after a
  // policy change) refreshes the screen but keeps the
  // admin's decision, along with the second opinion it was made with. A
  // transcript newer than the review starts over, so a dismissal can't
  // shelter a replaced file. One admin's reprocess of the same file looks the
  // same and also reopens the review: that errs toward re-review. An admin's forced
  // re-screen always starts over.
  if (existing?.reviewedAt && !force && contentAt <= existing.reviewedAt) {
    await db
      .update(UploadModeration)
      .set(screenValues)
      .where(
        and(eq(UploadModeration.uploadRecordId, uploadRecordId), noNewerScreen),
      );
    activityLogger.info(
      `Re-screened reviewed upload: decision=${result.decision} flagged=${flagged} chunks=${chunks}; kept status ${existing.status}`,
    );
    return { outcome: 'screened', flagged, needsJudgement: false };
  }

  // New content after an admin's review (not forced): a confirmed violation
  // is never cleared automatically, and a flagged screen reopens either kind
  // of review. Both go back to the queue with the earlier review kept as
  // history for the admin, and a reopened upload stays open until an admin
  // acts (so a second edit can't clear a confirmed violation). A dismissed
  // upload whose new content screens clean just clears.
  const reopenWithHistory =
    !force &&
    existing?.reviewedAt != null &&
    (flagged ||
      existing.status === 'ACTIONED' ||
      existing.status === 'PENDING');
  const values = {
    ...screenValues,
    status:
      flagged || reopenWithHistory ? ('PENDING' as const) : ('CLEAR' as const),
    llmModel: null,
    llmDecision: null,
    llmAreas: null,
    llmConfidence: null,
    llmRationale: null,
    llmEvidence: null,
    llmJudgedAt: null,
    ...(reopenWithHistory
      ? {}
      : { reviewedById: null, reviewedAt: null, reviewNote: null }),
    // Out of the queue (or started over by an admin): the next time it's
    // flagged, the site admin is told again.
    ...(force || !(flagged || reopenWithHistory) ? { alertedAt: null } : {}),
  };
  const written = await db
    .insert(UploadModeration)
    .values({ uploadRecordId, ...values })
    .onConflictDoUpdate({
      target: UploadModeration.uploadRecordId,
      set: values,
      // An automatic screen only replaces the row if no admin reviewed (or
      // re-reviewed) it while Jev was answering, so a dismissal made during
      // an in-flight screen isn't wiped. An admin's forced re-screen always
      // replaces it.
      // Nor does any screen replace one that started after it.
      setWhere: force
        ? noNewerScreen
        : and(
            noNewerScreen,
            existing?.reviewedAt
              ? eq(UploadModeration.reviewedAt, existing.reviewedAt)
              : isNull(UploadModeration.reviewedAt),
          ),
    })
    .returning({ uploadRecordId: UploadModeration.uploadRecordId });
  if (written.length === 0) {
    activityLogger.info(
      'An admin reviewed the upload, or a newer screen finished, during this screen; kept the row as it is',
    );
    return { outcome: 'screened', flagged, needsJudgement: false };
  }

  activityLogger.info(
    `Screened upload: decision=${result.decision} flagged=${flagged} chunks=${chunks}`,
  );
  // Whatever goes back to the queue gets a second opinion, including a
  // confirmed violation reopened by new content that screened clean.
  return {
    outcome: 'screened',
    flagged,
    needsJudgement: flagged || reopenWithHistory,
  };
}

export const JUDGEMENT_PARSE_FAILED = 'Moderation judgement did not parse:';
// Replies that don't parse are retried (one bad reply is often a fluke), but
// not for the day Flex retries run: each attempt is a paid call over the
// whole transcript.
const JUDGEMENT_PARSE_MAX_ATTEMPTS = 3;

export function rethrowPersistentParseFailure(error: unknown): never {
  if (
    error instanceof Error &&
    error.message.startsWith(JUDGEMENT_PARSE_FAILED) &&
    Context.current().info.attempt >= JUDGEMENT_PARSE_MAX_ATTEMPTS
  ) {
    throw ApplicationFailure.nonRetryable(
      error.message,
      'ModerationJudgementUnparseable',
    );
  }
  throw error;
}

export type JudgeUploadModerationResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'judged'; decision: string };

/**
 * Second opinion on a flagged upload from the moderation LLM (Luna on OpenAI
 * Flex), shown next to the Jev screen in the admin queue. Only advisory: it
 * never changes the row's status.
 */
export async function judgeUploadModeration(
  uploadRecordId: string,
  options: { force?: boolean } = {},
): Promise<JudgeUploadModerationResult> {
  return whileHeartbeating(() => judge(uploadRecordId, options));
}

async function judge(
  uploadRecordId: string,
  { force = false }: { force?: boolean },
): Promise<JudgeUploadModerationResult> {
  const row = await db
    .select({
      status: UploadModeration.status,
      screenedAt: UploadModeration.screenedAt,
      llmJudgedAt: UploadModeration.llmJudgedAt,
    })
    .from(UploadModeration)
    .where(eq(UploadModeration.uploadRecordId, uploadRecordId))
    .then((r) => r[0]);
  if (!row || row.status === 'CLEAR') {
    return { outcome: 'skipped', reason: 'not-flagged' };
  }
  if (row.llmJudgedAt && !force) {
    return { outcome: 'skipped', reason: 'already-judged' };
  }
  const loaded = await loadUpload(uploadRecordId);
  if (!loaded || loaded.deleted) {
    return { outcome: 'skipped', reason: 'upload-missing-or-deleted' };
  }
  const upload = {
    ...loaded.upload,
    transcript: loaded.upload.transcript.slice(0, JUDGE_MAX_TRANSCRIPT_CHARS),
  };

  const completion = await createChatCompletionTracked({
    tracking: { activity: 'judgeUploadModeration', uploadRecordId },
    via: 'openai',
    model: MODERATION_MODEL,
    service_tier: 'flex',
    // Matches the evaluated configuration (holistic prompt, low effort).
    reasoning_effort: 'low',
    // OpenAI's classifier can refuse exactly the content moderation exists
    // to look at; fall back to the summary fallback model on OpenRouter.
    fallbackModel: SUMMARY_FALLBACK_MODEL,
    response_format: { type: 'json_object' },
    max_completion_tokens: 4096,
    messages: [
      { role: 'system', content: MODERATION_JUDGE_SYSTEM_PROMPT },
      { role: 'user', content: moderationJudgeUserContent(upload) },
    ],
    guards: (c) => {
      try {
        parseModerationJudgement(c.choices[0]?.message.content ?? '');
        return { outcome: 'success', errorMessage: null };
      } catch (error) {
        return {
          outcome: 'guard_parse_failed',
          errorMessage: `${JUDGEMENT_PARSE_FAILED} ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  }).catch(rethrowPersistentParseFailure);
  const judgement = parseModerationJudgement(
    completion.choices[0]?.message.content ?? '',
  );

  // Only attach the judgement to the screen it was made for; a re-screen
  // while this call ran owns the row now.
  await db
    .update(UploadModeration)
    .set({
      // The provider-reported id, so a content-filter fallback shows as
      // the model that actually answered.
      llmModel: completion.model || MODERATION_MODEL,
      llmDecision: judgement.decision,
      llmAreas: judgement.areas,
      llmConfidence: judgement.confidence,
      llmRationale: judgement.rationale,
      llmEvidence: judgement.evidence,
      llmJudgedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(UploadModeration.uploadRecordId, uploadRecordId),
        eq(UploadModeration.screenedAt, row.screenedAt),
      ),
    );
  return { outcome: 'judged', decision: judgement.decision };
}

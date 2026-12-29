import { db, LlmCall } from '@letschurch/db';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { and, count, eq, gte, ilike, inArray, min } from 'drizzle-orm';
import OpenAI from 'openai';
import { z } from 'zod';

import { PRIORITY_REPROCESS } from '../queues';
import {
  DETERMINISTIC_FALLBACK_OUTCOME_LIST,
  DETERMINISTIC_LLM_FALLBACK_FAILURE,
  getBuiltInCompletionGuard,
  type GuardOutcome,
  isDeterministicFallbackOutcome,
  isDeterministicLlmFallbackFailure,
} from './llm-completion-guards';
import { computeCost } from './llm-pricing';
import logger from './logger';

const moduleLogger = logger.child({ module: 'temporal/util/llm' });
const openaiProductionModel = z
  .string()
  .startsWith(
    'openai/',
    'Production OpenAI models must use the canonical openai/* id',
  );

const env = z
  .object({
    // Primary production chat completions use OpenAI Flex, and the standard
    // tier once Flex has kept a new upload waiting. OpenRouter is used
    // by the admin LLM-eval page and the live content-filter fallbacks.
    OPENAI_API_KEY: z.string().min(1),
    OPENROUTER_API_KEY: z.string().min(1),
    OPENROUTER_SUMMARY_MODEL:
      openaiProductionModel.default('openai/gpt-6-luna'),
    // Annotation defaults to gpt-6-luna. The full-doc markdown-output
    // approach (paragraph-echo + inline links, see annotate-transcript.ts)
    // is the only output format the activity supports; the earlier
    // strict-JSON-schema path that ran into OpenAI's response-side
    // safety classifier was retired with that rewrite. Sampling parameters
    // stay at the provider default because supported overrides vary by model.
    OPENROUTER_ANNOTATE_MODEL:
      openaiProductionModel.default('openai/gpt-6-luna'),
    // How annotation divides the work (see annotate-transcript-split.ts):
    // `windows` finds verses eight paragraphs at a time, `whole-sermon` in
    // one pass over the transcript, and both list chapters and keywords in a
    // second, cheap call. `single-call` is the original one-call prompt.
    ANNOTATE_STRATEGY: z
      .enum(['windows', 'whole-sermon', 'single-call'])
      .default('windows'),
    // Live OpenRouter fallback for annotations rejected by OpenAI's content
    // classifier. Empty disables the fallback.
    OPENROUTER_ANNOTATE_FALLBACK_MODEL: z
      .string()
      .default('anthropic/claude-haiku-4-5'),
    // Second opinion on uploads and comments the Jev moderation screen flags
    // (see activities/background/moderate-upload.ts and moderate-comment.ts).
    // Runs on OpenAI Flex.
    OPENROUTER_MODERATION_MODEL:
      openaiProductionModel.default('openai/gpt-6-luna'),
    // The agent that researches new channels and organizations for the admins
    // approving them (docs/approval-research.md). Needs OpenAI's web search.
    APPROVAL_RESEARCH_MODEL: openaiProductionModel.default('openai/gpt-6-luna'),
    // The summary fallback remains live through OpenRouter. Separate config
    // lets operators choose a different model for the shorter summary task.
    OPENROUTER_SUMMARY_FALLBACK_MODEL: z
      .string()
      .default('anthropic/claude-haiku-4-5'),
  })
  .parse(process.env);

const FLEX_REQUEST_TIMEOUT_MS = 60 * 60 * 1000;
// The OpenAI SDK's own default per-request timeout.
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

// Production client — OpenAI direct (default baseURL https://api.openai.com/v1).
// Non-Flex calls keep SDK retries. Flex calls override retries per request so
// Temporal owns the durable retry horizon instead of nesting long SDK retries.
export const openaiClient = new OpenAI({
  apiKey: env.OPENAI_API_KEY,
  maxRetries: 5,
});
const FLEX_BACKGROUND_ACTIVITIES: Record<string, true> = {
  annotateTranscript: true,
  backfillAnnotations: true,
  backfillSummaries: true,
  summarizeUpload: true,
  touchUpTranscript: true,
  translateTranscript: true,
  translateUploadMetadata: true,
  judgeUploadModeration: true,
  judgeCommentModeration: true,
};
// Of those, the steps a new upload waits for. When Flex keeps turning one away,
// it moves to the standard tier (see `hasWaitedForFlex`).
const FLEX_LIMITED_WAIT_ACTIVITIES: Record<string, true> = {
  annotateTranscript: true,
  summarizeUpload: true,
  touchUpTranscript: true,
  translateTranscript: true,
  translateUploadMetadata: true,
};
// Flex refuses about one new sermon in ten at first and mostly takes it within
// minutes, but a busy spell can last hours. The standard tier costs twice as
// much: about 3 cents rather than 1.6 for a 54-minute sermon.
const FLEX_MAX_WAIT_MS = 30 * 60 * 1000;
// A refusal from longer ago belongs to an earlier run.
const FLEX_REFUSAL_WINDOW_MS = 6 * 60 * 60 * 1000;
// Activities whose calls send a whole transcript and can take more than the
// 5 minutes Node's fetch allows (see llm-fetch): the Flex activities, the
// study guide, and the admin eval runs of annotation and summary.
const LONG_REQUEST_ACTIVITIES: Record<string, true> = {
  ...FLEX_BACKGROUND_ACTIVITIES,
  generateStudyGuide: true,
  evalAnnotate: true,
  evalSummarize: true,
};

// OpenRouter client — used by the admin LLM-eval page and the live
// content-filter fallbacks.
export const openrouterClient = new OpenAI({
  apiKey: env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1',
  maxRetries: 5,
});

// Clients for the long-request activities, whose calls can run past the 5
// minutes Node's fetch allows (see llm-fetch); Flex calls can take up to an
// hour. The SDK's per-request timeout still applies. Built on first use, so a
// web server that only makes interactive calls doesn't load undici.
let longRequestClients: Promise<{ openai: OpenAI; openrouter: OpenAI }> | null =
  null;
function getLongRequestClients() {
  longRequestClients ??= import('./llm-fetch')
    .then(({ createLlmFetch }) => {
      const fetch = createLlmFetch(FLEX_REQUEST_TIMEOUT_MS);
      return {
        openai: new OpenAI({
          apiKey: env.OPENAI_API_KEY,
          maxRetries: 5,
          fetch,
        }),
        openrouter: new OpenAI({
          apiKey: env.OPENROUTER_API_KEY,
          baseURL: 'https://openrouter.ai/api/v1',
          maxRetries: 5,
          fetch,
        }),
      };
    })
    .catch((err: unknown) => {
      // Let the next call try again rather than caching the failure.
      longRequestClients = null;
      throw err;
    });
  return longRequestClients;
}

// Model ids are kept canonical (`openai/…`, the OpenRouter form) everywhere we
// store/aggregate them — env defaults, the pricing table, `llm_call.model` — so
// cost lookups stay stable across providers. OpenAI direct expects a bare id,
// so strip the prefix at that boundary.
export function stripOpenaiPrefix(model: string): string {
  return model.startsWith('openai/') ? model.slice('openai/'.length) : model;
}

// Env-configurable: safe to swap because changing the chat model only affects
// new output. Override via `OPENROUTER_SUMMARY_MODEL` when needed.
export const SUMMARY_MODEL = env.OPENROUTER_SUMMARY_MODEL;
export const ANNOTATE_MODEL = env.OPENROUTER_ANNOTATE_MODEL;
export const MODERATION_MODEL = env.OPENROUTER_MODERATION_MODEL;
export const APPROVAL_RESEARCH_MODEL = env.APPROVAL_RESEARCH_MODEL;
export const ANNOTATE_STRATEGY = env.ANNOTATE_STRATEGY;
export type AnnotateStrategy = typeof ANNOTATE_STRATEGY;
// The `single-call` strategy's effort; the split strategies set their own per
// call. Tuned for gpt-6-luna: on a 235-sermon sample, high effort improved headings
// and nearly doubled Scripture-allusion recall at the same precision and
// content-filter rate, for ~35% more annotate cost. Revisit when
// ANNOTATE_MODEL changes; non-reasoning models reject the parameter.
export const ANNOTATE_REASONING_EFFORT: OpenAI.ReasoningEffort = 'high';
export const ANNOTATE_FALLBACK_MODEL =
  env.OPENROUTER_ANNOTATE_FALLBACK_MODEL.length > 0
    ? env.OPENROUTER_ANNOTATE_FALLBACK_MODEL
    : null;
export const SUMMARY_FALLBACK_MODEL =
  env.OPENROUTER_SUMMARY_FALLBACK_MODEL.length > 0
    ? env.OPENROUTER_SUMMARY_FALLBACK_MODEL
    : null;

// Hardcoded — NOT env-configurable. Changing the embedding model invalidates
// every stored vector because cross-model cosine similarity is meaningless.
// Keep the canonical `openai/` prefix for storage; strip it at the API boundary.
export const EMBED_MODEL = 'openai/text-embedding-3-small';
export const EMBED_DIMS = 1536;

// OpenAI's per-request input cap for `embeddings.create` (`openai/text-
// embedding-3-small` is in the 2048-bracket of the embeddings API). Direct
// embedding activities chunk requests at this limit; hoisting it here keeps
// them consistent. Verify when bumping the embedding
// model — the cap is per-model and the relevant docs are at
// https://platform.openai.com/docs/api-reference/embeddings/create.
export const EMBED_MAX_INPUTS = 2_048;

/**
 * OpenRouter-specific request body extras. Merged into a chat request only on
 * the `via: 'openrouter'` path (the admin LLM-eval page and the content-filter
 * fallback) by `createChatCompletionTracked` — never sent to OpenAI direct,
 * which rejects unknown body fields.
 *
 *   - `provider.order: ['cloudflare', 'nextbit', 'siliconflow', 'parasail', 'novita']` —
 *     preferred provider list for multi-provider models (open-weight
 *     Llama / Qwen / DeepSeek-style routings). OpenRouter tries each in
 *     order, then falls back to other providers (`allow_fallbacks`
 *     defaults to true). These five consistently offer the best
 *     per-token pricing for the models we route, with reasonable
 *     throughput. Single-provider models (`openai/...`, `anthropic/...`,
 *     `deepseek/...` direct) ignore this and use their sole provider.
 *   - `provider.sort: 'price'` — fallback-ordering strategy after the
 *     `order` list is exhausted: cheapest first. Belt-and-suspenders for
 *     the case where none of the listed providers serves the requested
 *     model.
 *   - `usage.include: true` — adds `usage.cost` (USD spend for the call)
 *     to the response, which the admin LLM-eval surface displays
 *     per-model.
 *
 * `createChatCompletionTracked` casts the merged body because these fields
 * aren't part of the OpenAI schema the SDK ships with.
 */
export const openrouterExtras = {
  provider: {
    order: ['cloudflare', 'nextbit', 'siliconflow', 'parasail', 'novita'],
    sort: 'price',
  },
  usage: { include: true },
} as const;

export type StartLlmCallArgs = {
  model: string;
  activity: string;
  uploadRecordId?: string | null;
};

export type StartedLlmCall = {
  id: string;
  model: string;
  startedAt: Date;
};

/**
 * Insert one `llm_call` audit row. Called by activity code right after a
 * chat-completion response comes back — including the cases where
 * downstream guards (silent-summarization, content-filter) reject the
 * response and throw. The tokens were billed by the provider either way,
 * and the failure paths are exactly when we most want a record.
 *
 * Token counts come straight from `completion.usage`. Computed cost runs
 * `tokens × MODEL_PRICING[model] @ now` (see `llm-pricing.ts`); null when
 * the model isn't in the table — log loudly when that happens so the
 * pricing gap doesn't fester. Provider cost is OpenRouter's
 * `usage.cost`, kept as a reconciliation check against our table.
 */
export type RecordLlmCallArgs = {
  model: string;
  /** Logical activity tag: 'annotateTranscript', 'summarizeUpload', 'evalAnnotate', … */
  activity: string;
  uploadRecordId?: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens?: number | null;
  providerCostUsd?: number | null;
  durationMs: number;
  finishReason?: string | null;
  /**
   * Disposition. 'success' on the happy path; 'guard_length_truncation',
   * 'guard_content_filter', 'guard_silent_summarization',
   * 'guard_empty_content', 'create_failed', or another 'guard_*' tag
   * when an activity-side guard rejected the response. Stored verbatim
   * — new guards don't need a schema change. Required so the column's
   * NOT NULL default never silently fills in the wrong value.
   */
  outcome: string;
  /** Failure detail mirroring the thrown Error message. Null on success. */
  errorMessage?: string | null;
  /**
   * The model's full, verbatim response text (chat completion
   * `choices[0].message.content`). Persisted so the complete raw
   * completion survives the activity's lossy parse-to-structured-rows
   * step. Null/omitted for embeddings (vector, not text) and for the
   * failure paths with no response body.
   */
  responseText?: string | null;
  /**
   * Multiplier applied to table-computed cost. Flex responses pass 0.5 because
   * OpenAI prices them at Batch rates without marking them as Batch API calls.
   */
  costMultiplier?: number;
  /** Override the clock for tests / backfills. Defaults to `new Date()`. */
  at?: Date;
};

export type CompleteLlmCallArgs = Omit<
  RecordLlmCallArgs,
  'activity' | 'at' | 'model' | 'uploadRecordId'
>;

function completedLlmCallValues(
  model: string,
  at: Date,
  args: CompleteLlmCallArgs,
) {
  const costMultiplier = args.costMultiplier ?? 1;
  const computedRaw =
    args.promptTokens != null && args.completionTokens != null
      ? computeCost(
          model,
          args.promptTokens,
          args.completionTokens,
          args.cachedTokens ?? null,
          at,
        )
      : null;
  const computed = computedRaw === null ? null : computedRaw * costMultiplier;
  return {
    promptTokens: args.promptTokens,
    completionTokens: args.completionTokens,
    cachedTokens: args.cachedTokens ?? null,
    computedCostUsd: computed === null ? null : computed.toString(),
    providerCostUsd:
      args.providerCostUsd == null ? null : args.providerCostUsd.toString(),
    durationMs: args.durationMs,
    finishReason: args.finishReason ?? null,
    outcome: args.outcome,
    errorMessage: args.errorMessage ?? null,
    responseText: args.responseText ?? null,
  };
}

/**
 * Persist request intent before any provider I/O. A row that remains
 * `outcome='started'` identifies a process exit during an in-flight call.
 */
export async function startLlmCall(
  args: StartLlmCallArgs,
): Promise<StartedLlmCall> {
  const startedAt = new Date();
  const [row] = await db
    .insert(LlmCall)
    .values({
      model: args.model,
      activity: args.activity,
      uploadRecordId: args.uploadRecordId ?? null,
      durationMs: 0,
      outcome: 'started',
      createdAt: startedAt,
    })
    .returning({ id: LlmCall.id });
  if (!row) throw new Error('Failed to create llm_call start record');
  return { id: row.id, model: args.model, startedAt };
}

/** Settle a row created by `startLlmCall` without changing its start identity. */
export async function completeLlmCall(
  started: StartedLlmCall,
  args: CompleteLlmCallArgs,
): Promise<void> {
  await db
    .update(LlmCall)
    .set(completedLlmCallValues(started.model, started.startedAt, args))
    .where(eq(LlmCall.id, started.id));
}

async function settleStartedLlmCall(
  started: StartedLlmCall | null,
  args: CompleteLlmCallArgs,
): Promise<void> {
  if (!started) return;
  try {
    await completeLlmCall(started, args);
  } catch (error) {
    // The durable `started` row is preferable to retrying a provider call that
    // already completed. Surface the audit gap without duplicating LLM spend.
    moduleLogger.error('Failed to settle llm_call audit row', {
      error,
      llmCallId: started.id,
      model: started.model,
    });
  }
}

/**
 * Wrapper around `llm.chat.completions.create` that owns everything every
 * LLM-calling activity needs to do identically: timing, usage extraction,
 * empty-content guarding, audit-log insertion (always, including on
 * thrown create() and downstream guard failures), and final throw when
 * the activity-specific guard reports an error.
 *
 * Activity-specific guards run via the `guards` callback. The callback
 * receives the parsed completion and returns `{ outcome, errorMessage }`.
 * Returning `errorMessage: null` (any non-null `outcome`, e.g.
 * `'success'`) records the row and returns the completion. Returning a
 * non-null `errorMessage` records the row AND throws an Error — the
 * activity body doesn't have to remember to throw itself.
 *
 * Built-in guards run before the callback:
 *   - `finish_reason === 'length'`            → `guard_length_truncation`
 *   - `finish_reason === 'content_filter'`    → `guard_content_filter`
 *   - empty `choices[0].message.content`      → `guard_empty_content`
 *   - OpenAI refuses the prompt itself (400 `invalid_prompt`)
 *                                             → `guard_content_filter`
 *   - `llm.chat.completions.create` throws    → `create_failed` (token
 *     counts are null because the SDK doesn't expose usage on a throw,
 *     but a row still lands so the failure shows up in audit
 *     aggregates), or `cancelled` when the call's signal was aborted.
 *
 * Temporal activity retries each create their own completion + their own
 * row (intentional: each retry is a separately billable call). Do not
 * dedupe `llm_call` rows by `(activity, upload_record_id)` downstream.
 */
export type { GuardOutcome } from './llm-completion-guards';

export type CreateTrackedChatCompletionArgs =
  OpenAI.ChatCompletionCreateParamsNonStreaming & {
    /**
     * Set to record the call in `llm_call`. Omit only from one-off
     * scripts and tests where audit noise is undesirable.
     */
    tracking?: { activity: string; uploadRecordId?: string | null };
    /**
     * Activity-specific guard run after the built-in guards pass. Use
     * for content checks the wrapper can't know about (e.g. the
     * silent-summarization guard in `annotate-transcript.ts` that
     * compares `completion_tokens` to the input transcript's
     * estimated tokens). Return `{ outcome: 'success', errorMessage: null }`
     * for the happy path, or `{ outcome: 'guard_*', errorMessage: '…' }`
     * to fail the call. Omit when no activity-specific guard applies.
     */
    guards?: (
      completion: OpenAI.ChatCompletion,
    ) => GuardOutcome | Promise<GuardOutcome>;
    /**
     * Optional fallback model to retry against if the primary trips
     * `guard_content_filter` (provider content filter blocked the
     * response). Used by annotate for OpenAI's classifier rejecting
     * politically/theologically frank content; the fallback is routed
     * to a different provider on OpenRouter. The primary's failed call
     * is still recorded in `llm_call`, so an audit trail of both
     * attempts lands. Set to null/undefined to disable fallback (the
     * wrapper throws `guard_content_filter` as before).
     *
     * A prompt OpenAI refuses outright (HTTP 400 `invalid_prompt`) counts as
     * filtered too. Nothing else triggers the fallback — `length`,
     * `empty_content`, and activity-specific guards are different
     * problems (prompt too big, broken response) and shouldn't silently
     * switch models.
     */
    fallbackModel?: string | null;
    /**
     * For an activity that makes several calls for one upload: retry this
     * call here, up to this many attempts in total, when its output is
     * truncated, incomplete, empty or malformed, then fail non-retryably. Without
     * it, such failures are counted across all of the activity's calls (see
     * `repeatedGuardFailures`), so one-off failures of different calls would
     * add up to a permanent one.
     */
    guardAttempts?: number;
    /**
     * With `guardAttempts`: stop retrying in place once this many of the
     * activity's calls failed that way, across its attempts. Default 12.
     */
    guardFailureBudget?: number;
    /**
     * Which provider to call. `'openai'` (default) hits OpenAI directly: the
     * `openai/` prefix is stripped from `model` and no OpenRouter body extras
     * are sent. `'openrouter'` routes through OpenRouter (model id kept verbatim,
     * `openrouterExtras` merged in) — used only by the admin LLM-eval page and
     * the content-filter fallback. `model` is still recorded canonically
     * (`openai/…`) in `llm_call` either way, so cost lookups don't care.
     */
    via?: 'openai' | 'openrouter';
    /**
     * Aborts the request, e.g. when the admin LLM-eval page cancels a run.
     * Inside an activity, the activity's cancellation signal is used when
     * this is omitted.
     */
    signal?: AbortSignal;
  };

export async function createChatCompletionTracked(
  allArgs: CreateTrackedChatCompletionArgs,
): Promise<OpenAI.ChatCompletion> {
  const { guardFailureBudget: budget = MAX_BILLED_GUARD_FAILURES, ...args } =
    allArgs;
  const attempts = args.guardAttempts ?? 1;
  for (let attempt = 1; ; attempt++) {
    try {
      return await createChatCompletionTrackedAttempt(args, false);
    } catch (err) {
      if (
        attempt >= attempts ||
        !isDeterministicLlmFallbackFailure(err) ||
        llmFailureOutcome(err) === 'guard_content_filter' ||
        (await repeatedGuardFailures(args.tracking)) >= budget
      ) {
        throw err;
      }
    }
  }
}

/** A completion rejected by a guard; `outcome` is its `llm_call` outcome. */
export class LlmGuardError extends Error {
  override name = 'LlmGuardError';
  constructor(
    message: string,
    readonly outcome: string,
  ) {
    super(message);
  }
}

/** The `llm_call` outcome an error from a tracked call was recorded with. */
export function llmFailureOutcome(err: unknown): string {
  if (err instanceof LlmGuardError) return err.outcome;
  if (err instanceof ApplicationFailure) {
    const detail = err.details?.[0];
    if (detail && typeof detail === 'object' && 'outcome' in detail) {
      return String(detail.outcome);
    }
  }
  return isPromptRefusal(err) ? 'guard_content_filter' : 'create_failed';
}

// OpenAI's input-side content filter rejects the request instead of returning
// a completion with finish_reason=content_filter. Retrying the same prompt
// mostly fails the same way.
function isPromptRefusal(err: unknown): boolean {
  return (
    err instanceof Error &&
    'status' in err &&
    err.status === 400 &&
    'code' in err &&
    err.code === 'invalid_prompt'
  );
}

// "429 Flex does not have sufficient resources available to fulfill your
// request", which isn't billed. Other 429s are our own rate limits, which the
// standard tier shares.
function isFlexRefusal(err: unknown): boolean {
  return (
    err instanceof Error &&
    'status' in err &&
    err.status === 429 &&
    /\bflex\b/i.test(err.message)
  );
}

/**
 * Whether Flex first refused this upload long enough ago to stop waiting for
 * it. Counted across the upload's activities, so each doesn't wait anew. False
 * for bulk work over the archive, where the price matters and the time
 * doesn't; and outside an activity, or if the lookup fails: keep waiting.
 */
async function hasWaitedForFlex(tracking?: {
  activity: string;
  uploadRecordId?: string | null;
}): Promise<boolean> {
  if (
    !tracking?.uploadRecordId ||
    !FLEX_LIMITED_WAIT_ACTIVITIES[tracking.activity]
  ) {
    return false;
  }
  try {
    const { priority } = Context.current().info;
    if (priority?.priorityKey === PRIORITY_REPROCESS) return false;
    const [row] = await db
      .select({ first: min(LlmCall.createdAt) })
      .from(LlmCall)
      .where(
        and(
          eq(LlmCall.uploadRecordId, tracking.uploadRecordId),
          inArray(LlmCall.activity, Object.keys(FLEX_LIMITED_WAIT_ACTIVITIES)),
          eq(LlmCall.outcome, 'create_failed'),
          ilike(LlmCall.errorMessage, '429 Flex %'),
          gte(LlmCall.createdAt, new Date(Date.now() - FLEX_REFUSAL_WINDOW_MS)),
        ),
      );
    return (
      row?.first != null && Date.now() - row.first.getTime() >= FLEX_MAX_WAIT_MS
    );
  } catch {
    return false;
  }
}

// `guardAttempts` starts over with each activity attempt, so also stop retrying
// once this many of the activity's calls were billed and thrown away: more
// than one-off failures of different calls add up to.
const MAX_BILLED_GUARD_FAILURES = 12;

// Whether OpenRouter's error is about the prompt. The status can't tell: a 403
// is also what a spent budget gets. See
// https://openrouter.ai/docs/api_reference/errors-and-debugging.md
const REJECTED_PROMPT_ERROR_TYPES: unknown[] = [
  'content_policy_violation',
  'refusal',
  'context_length_exceeded',
];

function isRejectedPrompt(err: unknown): err is Error {
  if (!(err instanceof Error && 'error' in err)) return false;
  const { metadata } = (err.error ?? {}) as {
    metadata?: { error_type?: unknown; flagged_input?: unknown };
  };
  return (
    metadata?.flagged_input !== undefined ||
    REJECTED_PROMPT_ERROR_TYPES.includes(metadata?.error_type)
  );
}

// Output-cap/completeness failures of one activity (across its retries) before
// they're treated as deterministic.
const DETERMINISTIC_GUARD_MAX_FAILURES = 3;

/**
 * How many output-cap/completeness failures this activity has hit so far
 * (including the call just settled), counted from llm_call since the activity
 * was first scheduled. Other failures (Flex 429s, timeouts) don't count, so
 * they can't make one truncation fatal. 0 outside an activity, without an
 * upload to attribute calls to, or if the lookup fails: keep retrying.
 */
async function repeatedGuardFailures(tracking?: {
  activity: string;
  uploadRecordId?: string | null;
}) {
  if (!tracking?.uploadRecordId) return 0;
  let since: Date;
  try {
    since = new Date(Context.current().info.scheduledTimestampMs);
  } catch {
    return 0;
  }
  try {
    const [row] = await db
      .select({ n: count() })
      .from(LlmCall)
      .where(
        and(
          eq(LlmCall.activity, tracking.activity),
          eq(LlmCall.uploadRecordId, tracking.uploadRecordId),
          inArray(LlmCall.outcome, DETERMINISTIC_FALLBACK_OUTCOME_LIST),
          gte(LlmCall.createdAt, since),
        ),
      );
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

function activityCancellationSignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

/**
 * Timeout for a long-request fallback call: up to `ceilingMs`, but inside an
 * activity ending a minute before the attempt's start-to-close deadline, so a
 * fallback that can't finish in time fails (and is recorded) instead of being
 * killed mid-call. The attempt's start isn't exposed, so this counts from when
 * the primary call started (only the activity's prompt loading comes before
 * it).
 */
function longFallbackTimeoutMs(primaryStartedAtMs: number, ceilingMs: number) {
  let startToCloseMs: number | undefined;
  try {
    startToCloseMs = Context.current().info.startToCloseTimeoutMs;
  } catch {
    return ceilingMs;
  }
  if (!startToCloseMs) return ceilingMs;
  const remainingMs = primaryStartedAtMs + startToCloseMs - Date.now() - 60_000;
  return Math.min(ceilingMs, Math.max(1000, remainingMs));
}

async function createChatCompletionTrackedAttempt(
  args: CreateTrackedChatCompletionArgs,
  isFallbackAttempt: boolean,
  // When the primary call of a fallback started.
  primaryStartedAtMs?: number,
): Promise<OpenAI.ChatCompletion> {
  const {
    tracking,
    guards,
    fallbackModel,
    guardAttempts,
    via = 'openai',
    service_tier: serviceTier,
    signal: requestSignal,
    ...createArgs
  } = args;
  if (
    serviceTier === 'flex' &&
    (via !== 'openai' ||
      !tracking ||
      !FLEX_BACKGROUND_ACTIVITIES[tracking.activity])
  ) {
    throw new Error(
      'OpenAI Flex is restricted to tracked background annotation and summary activities',
    );
  }

  // Resolved before the audit row is written, so a failure here can't leave
  // a row that's never settled.
  const background = tracking && FLEX_BACKGROUND_ACTIVITIES[tracking.activity];
  const longRequest = tracking && LONG_REQUEST_ACTIVITIES[tracking.activity];
  const clients = longRequest
    ? await getLongRequestClients()
    : { openai: openaiClient, openrouter: openrouterClient };
  const client = via === 'openrouter' ? clients.openrouter : clients.openai;

  const startedCall = tracking
    ? await startLlmCall({
        model: createArgs.model,
        activity: tracking.activity,
        uploadRecordId: tracking.uploadRecordId,
      })
    : null;
  const t0 = Date.now();

  // Send a bare model id + no extras to OpenAI direct; keep the verbatim id +
  // OpenRouter routing extras for the OpenRouter path. `createArgs.model` (the
  // canonical, possibly-prefixed id) is what we record below, regardless.
  // `service_tier` is intentionally omitted from OpenRouter fallbacks.
  const requestBody = (
    via === 'openrouter'
      ? { ...createArgs, ...openrouterExtras }
      : {
          ...createArgs,
          model: stripOpenaiPrefix(createArgs.model),
          service_tier: serviceTier,
        }
  ) as OpenAI.ChatCompletionCreateParamsNonStreaming;

  // A caller's signal (the eval page's cancel) or, inside an activity, a
  // cancellation (e.g. the upload was deleted) aborts the request instead of
  // waiting up to an hour for it.
  const signal = requestSignal ?? activityCancellationSignal();
  // A provider content-filter rejection gets one different-model fallback.
  // The recursive call is marked so it disables SDK retries.
  const runFallback = async (model: string) => {
    // Reasoning effort is tuned for the primary model; the fallback keeps
    // its provider default.
    const { reasoning_effort: _primaryEffort, ...fallbackArgs } = createArgs;
    const call = createChatCompletionTrackedAttempt(
      {
        ...fallbackArgs,
        model,
        via: 'openrouter',
        tracking,
        guards,
        guardAttempts,
        fallbackModel: null,
        signal: requestSignal,
      },
      true,
      t0,
    );
    return call.catch((err: unknown) => {
      // Neither model takes this prompt, so don't let Temporal repeat both
      // calls for days.
      if (
        isRejectedPrompt(err) ||
        (err instanceof LlmGuardError && err.outcome === 'guard_content_filter')
      ) {
        throw ApplicationFailure.nonRetryable(
          `Refused by both models: ${err.message}`,
          DETERMINISTIC_LLM_FALLBACK_FAILURE,
          { model, outcome: 'guard_content_filter' },
        );
      }
      throw err;
    });
  };
  let completion: OpenAI.ChatCompletion;
  try {
    completion = await client.chat.completions.create(requestBody, {
      ...(isFallbackAttempt
        ? {
            // One fallback invocation must mean one OpenRouter HTTP request.
            // Temporal owns durable retries and records each attempt separately.
            maxRetries: 0,
            // A long-request fallback echoes the same long transcript, so it
            // gets the primary's limit (an hour behind Flex, else the SDK's
            // default), but only what's left of the attempt after the primary
            // call.
            ...(longRequest
              ? {
                  timeout: longFallbackTimeoutMs(
                    primaryStartedAtMs ?? Date.now(),
                    background
                      ? FLEX_REQUEST_TIMEOUT_MS
                      : DEFAULT_REQUEST_TIMEOUT_MS,
                  ),
                }
              : {}),
          }
        : via === 'openai' &&
            (serviceTier === 'flex' || serviceTier === 'default')
          ? {
              // Flex can legitimately take up to the configured one-hour
              // timeout, and a long sermon moved to the standard tier can
              // outlast the SDK's ten minutes. Temporal, not the SDK, owns
              // retries across days.
              timeout: FLEX_REQUEST_TIMEOUT_MS,
              maxRetries: 0,
            }
          : {}),
      ...(signal ? { signal } : {}),
    });
    // OpenRouter can answer 200 with an error body and no `choices`.
    if (!completion.choices) {
      throw Object.assign(
        new Error(
          `Provider returned no choices: ${JSON.stringify(completion).slice(0, 500)}`,
        ),
        // Where the SDK puts an error body, for `isRejectedPrompt`.
        { error: (completion as { error?: unknown }).error },
      );
    }
  } catch (err) {
    await settleStartedLlmCall(startedCall, {
      promptTokens: null,
      completionTokens: null,
      providerCostUsd: null,
      durationMs: Date.now() - t0,
      finishReason: null,
      // A caller's or activity's cancellation isn't a provider failure.
      outcome: signal?.aborted
        ? 'cancelled'
        : isPromptRefusal(err)
          ? 'guard_content_filter'
          : 'create_failed',
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    // The SDK reports an abort as a plain error; rethrow the activity's
    // cancellation so Temporal records the activity as cancelled, not failed.
    if (signal?.aborted) throw signal.reason ?? err;
    if (fallbackModel && isPromptRefusal(err)) {
      return runFallback(fallbackModel);
    }
    if (
      serviceTier === 'flex' &&
      isFlexRefusal(err) &&
      (await hasWaitedForFlex(tracking))
    ) {
      moduleLogger.info('Flex keeps refusing; using the standard tier', {
        uploadRecordId: tracking?.uploadRecordId,
        activity: tracking?.activity,
      });
      return createChatCompletionTrackedAttempt(
        { ...args, service_tier: 'default' },
        false,
      );
    }
    throw err;
  }

  const durationMs = Date.now() - t0;
  const choice = completion.choices[0];
  const completionAudit = {
    promptTokens: completion.usage?.prompt_tokens ?? null,
    completionTokens: completion.usage?.completion_tokens ?? null,
    providerCostUsd:
      (completion.usage as unknown as { cost?: number } | undefined)?.cost ??
      null,
    costMultiplier: completion.service_tier === 'flex' ? 0.5 : 1,
    durationMs,
    finishReason: choice?.finish_reason ?? null,
    responseText: choice?.message.content ?? null,
  };

  // Built-in guards run first. Activity-specific `guards` callback only
  // sees the completion if all built-ins passed.
  let result: GuardOutcome;
  try {
    result =
      getBuiltInCompletionGuard(choice) ??
      (guards
        ? await guards(completion)
        : { outcome: 'success', errorMessage: null });
  } catch (err) {
    await settleStartedLlmCall(startedCall, {
      ...completionAudit,
      outcome: 'guard_evaluation_failed',
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  await settleStartedLlmCall(startedCall, {
    ...completionAudit,
    outcome: result.outcome,
    errorMessage: result.errorMessage,
  });

  if (result.errorMessage) {
    if (result.outcome === 'guard_content_filter' && fallbackModel) {
      return runFallback(fallbackModel);
    }
    // Output-cap/completeness failures mostly repeat for the same prompt, but
    // can vary run to run, so allow a couple of retries before failing
    // non-retryably. Retrying them durably (Flex retries for 3 days)
    // otherwise just burns tokens, as one 5.7-hour sermon did 118 times.
    if (
      guardAttempts !== undefined
        ? result.outcome !== 'guard_content_filter'
        : isDeterministicFallbackOutcome(result.outcome) &&
          (isFallbackAttempt ||
            (await repeatedGuardFailures(tracking)) >=
              DETERMINISTIC_GUARD_MAX_FAILURES)
    ) {
      throw ApplicationFailure.nonRetryable(
        result.errorMessage,
        DETERMINISTIC_LLM_FALLBACK_FAILURE,
        { model: createArgs.model, outcome: result.outcome },
      );
    }
    throw new LlmGuardError(result.errorMessage, result.outcome);
  }

  return completion;
}

/**
 * Embeddings equivalent of `createChatCompletionTracked`. Embedding
 * calls have no `finish_reason` and no choices — just `usage` and the
 * vector(s). Only built-in guard is `create_failed` (SDK throw); add a
 * `guards` callback if you need content-level checks (e.g. dim mismatch
 * is still done inline in the activity since it's not really a billing
 * concern).
 */
export type CreateTrackedEmbeddingArgs = OpenAI.EmbeddingCreateParams & {
  tracking?: { activity: string; uploadRecordId?: string | null };
};

export async function createEmbeddingsTracked(
  args: CreateTrackedEmbeddingArgs,
): Promise<OpenAI.CreateEmbeddingResponse> {
  const { tracking, ...createArgs } = args;
  const model =
    typeof createArgs.model === 'string'
      ? createArgs.model
      : String(createArgs.model);
  const startedCall = tracking
    ? await startLlmCall({
        model,
        activity: tracking.activity,
        uploadRecordId: tracking.uploadRecordId,
      })
    : null;
  const t0 = Date.now();

  let res: OpenAI.CreateEmbeddingResponse;
  try {
    // OpenAI direct: bare model id (strip the canonical `openai/` prefix).
    res = await openaiClient.embeddings.create({
      ...createArgs,
      model: stripOpenaiPrefix(model),
    });
  } catch (err) {
    await settleStartedLlmCall(startedCall, {
      promptTokens: null,
      completionTokens: null,
      providerCostUsd: null,
      durationMs: Date.now() - t0,
      finishReason: null,
      outcome: 'create_failed',
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  await settleStartedLlmCall(startedCall, {
    // Embeddings have no completion tokens; use 0 so cost calculation runs
    // against the model's zero output-token price.
    promptTokens: res.usage?.prompt_tokens ?? null,
    completionTokens: 0,
    providerCostUsd: null,
    durationMs: Date.now() - t0,
    finishReason: null,
    outcome: 'success',
    errorMessage: null,
  });

  return res;
}

/**
 * Insert one already-completed `llm_call` directly. Provider call sites should
 * use `startLlmCall` before I/O and `completeLlmCall` afterward; this helper is
 * retained for historical backfills and callers that only receive final usage.
 */
export async function recordLlmCall(args: RecordLlmCallArgs): Promise<void> {
  const at = args.at ?? new Date();
  await db.insert(LlmCall).values({
    model: args.model,
    activity: args.activity,
    uploadRecordId: args.uploadRecordId ?? null,
    ...completedLlmCallValues(args.model, at, args),
    createdAt: at,
  });
}

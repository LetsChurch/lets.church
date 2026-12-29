import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { JEV_SCREEN_MODEL } from './moderation-policy';

// Client for TypeSafe's Jev decision model (System One API). Jev answers typed
// questions about a JSON "state" with probabilities instead of generated text.
// It bills input tokens only ($0.042 per million for jev-1.14.0; output is
// free), counts the state once however many questions share it, and accepts
// about 32k input tokens per request.

const env = z
  .object({
    // Optional so environments without a key (CI, most dev stacks) skip the
    // moderation screen instead of failing to start the worker.
    // docker-compose passes `${TYPESAFE_AI_API_KEY:-}`, i.e. an empty string
    // when unset; treat that the same as missing.
    TYPESAFE_AI_API_KEY: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    TYPESAFE_AI_BASE_URL: z.url().default('https://api.typesafe.ai'),
  })
  .parse(process.env);

/** Pinned in moderation-policy.ts, where it counts toward POLICY_VERSION. */
export const JEV_MODEL = JEV_SCREEN_MODEL;
/** Canonical id for `llm_call` and the pricing table. */
export function jevModelId(model: string) {
  return `typesafe/${model}`;
}
export const JEV_MODEL_ID = jevModelId(JEV_MODEL);
/** Jev's per-request input ceiling, measured at ~32k tokens. */
export const JEV_MAX_INPUT_TOKENS = 32_000;

const REQUEST_TIMEOUT_MS = 2 * 60 * 1000;

export function isJevConfigured(): boolean {
  return env.TYPESAFE_AI_API_KEY !== undefined;
}

export type JevQuestion =
  | {
      type: 'noul';
      instructions: unknown;
      criteria?: { true?: unknown; false?: unknown };
    }
  | {
      type: 'choice';
      instructions: unknown;
      criteria: Record<string, unknown>;
    }
  | { type: 'score'; instructions: unknown; criteria: unknown[] };

const NoulAnswerSchema = z.object({
  type: z.literal('noul'),
  noul: z.number(),
});
const ChoiceAnswerSchema = z.object({
  type: z.literal('choice'),
  choice: z.string(),
  confidence: z.number(),
  probabilities: z.record(z.string(), z.number()),
});
const ScoreAnswerSchema = z.object({
  type: z.literal('score'),
  score: z.number(),
  confidence: z.number(),
  probabilities: z.record(z.string(), z.number()),
});
const JevResponseSchema = z.object({
  model: z.string(),
  answers: z.record(
    z.string(),
    z.discriminatedUnion('type', [
      NoulAnswerSchema,
      ChoiceAnswerSchema,
      ScoreAnswerSchema,
    ]),
  ),
  usage: z.object({
    input_tokens: z.number().int(),
    output_tokens: z.number().int(),
  }),
});
export type JevResponse = z.infer<typeof JevResponseSchema>;

/** The state plus questions exceeded Jev's input window; split and retry. */
export class JevInputTooLargeError extends Error {
  override name = 'JevInputTooLargeError';
}

/**
 * Jev refused this request (a 4xx other than auth, timeout or rate
 * limiting): retrying the same input won't help, but other uploads may be
 * fine.
 */
export class JevRequestRejectedError extends Error {
  override name = 'JevRequestRejectedError';
}

/**
 * Jev answered with something this client can't use (unexpected shape, a
 * missing answer, an unknown choice): asking again won't fix it.
 */
export class JevBadResponseError extends Error {
  override name = 'JevBadResponseError';
}

/**
 * Jev's rate limit (429). Retryable; `retryAfterMs` is the provider's
 * Retry-After when it sent one.
 */
export class JevRateLimitedError extends Error {
  override name = 'JevRateLimitedError';
  constructor(
    message: string,
    readonly retryAfterMs: number | null,
  ) {
    super(message);
  }
}

/** Jev refused the key (401/403): every request will fail the same way. */
export class JevAuthError extends Error {
  override name = 'JevAuthError';
}

/**
 * The request for a question set about images: the JSON body, then each JPEG
 * as its own part. The state names an image by its reference, a UUID so no
 * other text in the request can match it. One image is `image` itself;
 * several are a list.
 */
function imageForm(
  model: string,
  images: ReadonlyArray<Uint8Array>,
  questions: Record<string, JevQuestion>,
): FormData {
  const refs = images.map(() => randomUUID());
  const form = new FormData();
  form.append(
    'request',
    new Blob(
      [
        JSON.stringify({
          model,
          state: { image: refs.length === 1 ? refs[0] : refs },
          assets: Object.fromEntries(
            refs.map((ref, i) => [ref, { type: 'image', part: `image-${i}` }]),
          ),
          questions,
        }),
      ],
      { type: 'application/json' },
    ),
  );
  images.forEach((image, i) => {
    form.append(
      `image-${i}`,
      new Blob([new Uint8Array(image)], { type: 'image/jpeg' }),
      `image-${i}.jpg`,
    );
  });
  return form;
}

type JevOptions = {
  model?: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
};

export function decideWithJev(
  state: unknown,
  questions: Record<string, JevQuestion>,
  { model = JEV_MODEL, ...options }: JevOptions = {},
): Promise<JevResponse> {
  return postToJev(
    { 'Content-Type': 'application/json' },
    JSON.stringify({ model, state, questions }),
    options,
  );
}

/** Ask Jev about JPEGs (see moderationImages), as `image` in the state. */
export function decideImagesWithJev(
  images: ReadonlyArray<Uint8Array>,
  questions: Record<string, JevQuestion>,
  { model = JEV_MODEL, ...options }: JevOptions = {},
): Promise<JevResponse> {
  return postToJev(
    // TypeSafe's opt-in for image input, which they still call experimental.
    { 'TypeSafe-Danger-Zone-Images': 'true' },
    imageForm(model, images, questions),
    options,
  );
}

async function postToJev(
  headers: Record<string, string>,
  body: string | FormData,
  options: Omit<JevOptions, 'model'>,
): Promise<JevResponse> {
  const apiKey = env.TYPESAFE_AI_API_KEY;
  if (!apiKey) throw new Error('TYPESAFE_AI_API_KEY is not set');
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const response = await (options.fetch ?? fetch)(
    `${env.TYPESAFE_AI_BASE_URL}/v1/systemone`,
    {
      method: 'POST',
      headers: {
        ...headers,
        Authorization: `Bearer ${apiKey}`,
      },
      body,
      signal,
    },
  );
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    if (text.includes('max_tokens_exceeded')) {
      throw new JevInputTooLargeError('Jev input exceeded its token limit');
    }
    // Keep provider error bodies out of messages beyond a short excerpt.
    const detail = `Jev request failed: HTTP ${response.status} ${text.slice(0, 200)}`;
    if (response.status === 401 || response.status === 403) {
      throw new JevAuthError(detail);
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      throw new JevRateLimitedError(
        detail,
        Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null,
      );
    }
    if (
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429
    ) {
      throw new JevRequestRejectedError(detail);
    }
    throw new Error(detail);
  }
  const parsed = JevResponseSchema.safeParse(
    await response.json().catch(() => null),
  );
  if (!parsed.success) {
    throw new JevBadResponseError(
      `Jev response did not match the expected shape: ${parsed.error.message.slice(0, 300)}`,
    );
  }
  return parsed.data;
}

import { TRPCError } from '@trpc/server';

/**
 * What the streaming AI procedures yield. `text` chunks concatenate into the
 * answer wire format parsed by `parseAnswerStream` (ai/answer-stream.ts);
 * `rate-limited` is the only item when the shared AI limiter refuses the call.
 */
export type AnswerStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'rate-limited'; retryAfterSeconds: number };

/**
 * How long an answer may take to start streaming (retrieval, query parsing,
 * classification). Generation itself is capped inside the answer modules.
 * The jsonl keepalive ping (trpc.ts) stops Cloudflare's 100s idle timeout from
 * cutting a stalled call off, so this restores that bound explicitly.
 */
export const ANSWER_START_DEADLINE_MS = 90_000;

/**
 * Start an answer and wait for its Response, failing with TIMEOUT after
 * `deadlineMs`. `start` gets a signal that follows `signal` (the request's)
 * and is also aborted at the deadline, so the answer's signal checks (e.g. it
 * skips saving an answer nobody will see) treat it as abandoned. Pre-stream
 * LLM calls that don't take the signal still run to completion. A Response
 * that still arrives has its body cancelled so its generation stops instead
 * of running for nobody.
 */
export async function withAnswerStartDeadline(
  signal: AbortSignal | undefined,
  start: (signal: AbortSignal) => Promise<Response>,
  deadlineMs = ANSWER_START_DEADLINE_MS,
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const pending = start(controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), deadlineMs);
  });
  try {
    const res = await Promise.race([pending, deadline]);
    if (res !== 'deadline') return res;
  } finally {
    // The listener stays: the runner keeps using `controller.signal` while
    // it streams, so a later client abort must still reach it.
    clearTimeout(timer);
  }
  controller.abort(new Error('Answer start deadline exceeded'));
  pending.then(
    (late) => void late.body?.cancel().catch(() => {}),
    () => {},
  );
  throw new TRPCError({
    code: 'TIMEOUT',
    message: 'The answer took too long to start',
  });
}

/**
 * Relay a streamed answer Response as procedure output. The answer modules
 * build plain Responses (status + streamed body); this maps them onto tRPC: 429
 * → a `rate-limited` item, 400 → BAD_REQUEST, other failures → a generic
 * INTERNAL_SERVER_ERROR, and a body → its decoded text chunks. When the client
 * aborts, tRPC returns the generator; `finally` cancels the body so the
 * generation stops too.
 */
export async function* relayAnswer(
  response: Response,
): AsyncGenerator<AnswerStreamEvent> {
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('Retry-After'));
    yield {
      type: 'rate-limited',
      retryAfterSeconds:
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.ceil(retryAfter)
          : 10,
    };
    return;
  }
  if (response.status === 400) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: await response.text(),
    });
  }
  if (!response.ok || !response.body) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to generate answer',
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (text) yield { type: 'text', text };
    }
    finished = true;
    const rest = decoder.decode();
    if (rest) yield { type: 'text', text: rest };
  } finally {
    if (!finished) void reader.cancel();
  }
}

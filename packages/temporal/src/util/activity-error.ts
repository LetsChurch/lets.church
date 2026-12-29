/**
 * Keeps activity failures under Temporal's payload limit (2 MB).
 *
 * A failure over the limit loses its message and its retries: the server
 * replaces it with "Failure exceeds size limit." and marks it non-retryable,
 * so a transient error (a Postgres serialization conflict, a dropped
 * connection) fails the workflow on its first attempt. Drizzle puts every
 * parameter of a failed query in its error message, and a transcript insert
 * carries megabytes of text, word timings and embeddings.
 */
import { DrizzleQueryError } from 'drizzle-orm';

const MAX_QUERY_CHARS = 500;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_STACK_CHARS = 16_000;
const MAX_CAUSE_DEPTH = 5;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n… ${text.length - max} characters omitted …\n${text.slice(-half)}`;
}

/**
 * Set the message, and the copy of it at the top of the stack trace. The
 * header is replaced up to the first frame rather than matched: V8 formats it
 * the first time `stack` is read (a logger may have), with the name and
 * message the error had then.
 */
function setMessage(err: Error, message: string): void {
  err.message = message;
  if (typeof err.stack === 'string') {
    const firstFrame = err.stack.search(/\n\s+at /);
    const stack = `${err.name}: ${message}${firstFrame >= 0 ? err.stack.slice(firstFrame) : ''}`;
    // In case the old message itself held an "at" line.
    err.stack = truncate(stack, MAX_STACK_CHARS);
  }
}

/**
 * Shrinks the error in place, so its class and fields (an ApplicationFailure's
 * nonRetryable flag, a cancellation) are kept, along with its cause chain.
 */
export function compactActivityError(err: unknown): unknown {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (!(current instanceof Error)) break;
    if (current instanceof DrizzleQueryError) {
      // The driver's error (its cause) says what went wrong; the params are
      // the bulk. Name it so it's recognizable once Temporal serializes it.
      current.name = 'DrizzleQueryError';
      // Loggers copy an error's own fields too, and these can be personal data.
      current.params = [];
      setMessage(
        current,
        `Failed query: ${truncate(current.query, MAX_QUERY_CHARS)}`,
      );
    } else if (current.message.length > MAX_MESSAGE_CHARS) {
      setMessage(current, truncate(current.message, MAX_MESSAGE_CHARS));
    }
    current = current.cause;
  }
  return err;
}

/**
 * For errors an activity logs or stores instead of throwing: always an Error,
 * and of a reasonable size.
 */
export function asError(err: unknown): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  compactActivityError(error);
  return error;
}

type Next<I> = (input: I) => Promise<unknown>;

/**
 * Worker `interceptors.activity` entry that applies compactActivityError to
 * every activity failure.
 */
export function compactActivityErrors() {
  return {
    inbound: {
      async execute<I>(input: I, next: Next<I>): Promise<unknown> {
        try {
          return await next(input);
        } catch (err) {
          throw compactActivityError(err);
        }
      },
    },
  };
}

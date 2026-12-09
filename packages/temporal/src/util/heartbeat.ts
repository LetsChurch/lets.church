import { Context } from '@temporalio/activity';

/**
 * Run `fn`, heartbeating every `intervalMs` while it's pending. For activities
 * that spend a long time waiting on one call (an LLM request can take up to an
 * hour) and so have nothing to report progress on: the heartbeat lets Temporal
 * notice a dead worker (e.g. one replaced by a deploy) within the heartbeat
 * timeout instead of the whole start-to-close timeout, and it is how the
 * activity hears about cancellation. A no-op wrapper outside an activity.
 */
export async function whileHeartbeating<T>(fn: () => Promise<T>): Promise<T> {
  let ctx: Context;
  try {
    ctx = Context.current();
  } catch {
    return fn();
  }
  // Several heartbeats per heartbeat timeout, so one late tick isn't fatal.
  // (The SDK batches them to the server.)
  const timeoutMs = ctx.info.heartbeatTimeoutMs;
  const intervalMs = timeoutMs ? Math.max(1000, timeoutMs / 4) : 30_000;
  ctx.heartbeat();
  const timer = setInterval(() => ctx.heartbeat(), intervalMs);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

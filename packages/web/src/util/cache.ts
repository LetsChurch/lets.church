import type {
  TokenBucketOptions,
  TokenBucketResult,
} from '@letschurch/util/rate-limit';

export type {
  TokenBucketOptions,
  TokenBucketResult,
} from '@letschurch/util/rate-limit';

import Redis from 'ioredis';
import { z } from 'zod';

import logger from './logger';

const moduleLogger = logger.child({ module: 'util/cache' });

// Optional: when unset the cache is a no-op (every read misses, writes are
// dropped) so the app still works without Valkey running.
const { VALKEY_URL } = z
  .object({ VALKEY_URL: z.string().optional() })
  .parse(process.env);

// `undefined` = not yet initialized, `null` = disabled / failed to construct.
let client: Redis | null | undefined;

// Atomic token bucket: refill from Valkey's clock, spend only when enough
// tokens remain, and expire idle buckets once they would be full again.
const TOKEN_BUCKET_SCRIPT = `
local time = redis.call('TIME')
local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local values = redis.call('HMGET', KEYS[1], 'tokens', 'updated')
local tokens = tonumber(values[1]) or capacity
local updated = tonumber(values[2]) or now
local elapsed = math.max(0, now - updated)
tokens = tokens + ((elapsed / 1000) * refill)
-- Whole to nine decimals is a whole token plus floating-point noise, not a
-- real shortfall (see snapToWholeTokens in packages/util/src/rate-limit.ts).
local whole = math.floor(tokens + 0.5)
if math.floor(tokens * 1e9 + 0.5) == whole * 1e9 then tokens = whole end
tokens = math.min(capacity, tokens)

local allowed = 0
local retry = 0
if tokens >= cost then
  allowed = 1
  -- Clamp after spend/refund: negative cost (refund) must not exceed capacity.
  tokens = math.min(capacity, tokens - cost)
else
  -- Within a microsecond of a whole second is floating-point noise at the
  -- rates we use, not a wait into the next second (see rate-limit.ts).
  retry = math.max(1, math.ceil(((cost - tokens) / refill) - 0.000001))
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated', now)
redis.call('EXPIRE', KEYS[1], math.max(1, math.ceil(capacity / refill)))
return { allowed, tostring(tokens), retry }
`;

function getClient(): Redis | null {
  if (client !== undefined) return client;
  if (!VALKEY_URL) {
    client = null;
    return null;
  }
  try {
    client = new Redis(VALKEY_URL, {
      // Best-effort cache: fail fast and never queue commands while offline so a
      // Valkey outage degrades to "no cache" instead of hanging requests.
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: (times) => Math.min(times * 200, 2000),
    });
    // Swallow connection errors (logged once) so they don't crash the process.
    client.on('error', (err) => {
      moduleLogger.warn(
        {
          context: { error: err instanceof Error ? err.message : String(err) },
        },
        'Valkey connection error (cache degraded)',
      );
    });
  } catch (err) {
    moduleLogger.warn(
      { context: { error: err instanceof Error ? err.message : String(err) } },
      'Failed to construct Valkey client; cache disabled',
    );
    client = null;
  }
  return client;
}

// The general cache is intentionally fail-fast, but the abuse limiter benefits
// from a very short startup grace period so the first request after boot lands
// in the shared bucket instead of immediately falling back to process memory.
async function waitForReady(c: Redis, timeoutMs = 150): Promise<boolean> {
  if (c.status === 'ready') return true;
  if (c.status === 'end') return false;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      c.off('ready', onReady);
      c.off('end', onEnd);
      resolve(ready);
    };
    const onReady = () => finish(true);
    const onEnd = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    c.once('ready', onReady);
    c.once('end', onEnd);
  });
}

/** Read+parse a JSON value. Returns null on miss, disabled cache, or any error. */
export async function cacheGetJson<T>(key: string): Promise<T | null> {
  const c = getClient();
  if (!c) return null;
  try {
    const raw = await c.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Write a JSON value with a TTL (seconds). No-op on disabled cache or error. */
export async function cacheSetJson(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  const c = getClient();
  if (!c) return;
  try {
    await c.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch {
    // Best-effort: a failed cache write must not fail the request.
  }
}

/**
 * Atomically consume a shared Valkey token bucket. Returns null when Valkey is
 * disabled or unavailable so callers can apply a process-local fallback.
 */
export async function cacheConsumeTokenBucket({
  key,
  capacity,
  refillTokensPerSecond,
  cost,
}: TokenBucketOptions): Promise<TokenBucketResult | null> {
  const c = getClient();
  if (!c) return null;
  try {
    if (!(await waitForReady(c))) return null;
    const raw = await c.eval(
      TOKEN_BUCKET_SCRIPT,
      1,
      key,
      capacity,
      refillTokensPerSecond,
      cost,
    );
    if (!Array.isArray(raw) || raw.length !== 3) return null;
    const allowed = Number(raw[0]) === 1;
    const remainingTokens = Number(raw[1]);
    const retryAfterSeconds = Number(raw[2]);
    if (
      !Number.isFinite(remainingTokens) ||
      !Number.isFinite(retryAfterSeconds)
    ) {
      return null;
    }
    return {
      allowed,
      remainingTokens: Math.max(0, remainingTokens),
      retryAfterSeconds: Math.max(0, Math.ceil(retryAfterSeconds)),
    };
  } catch {
    return null;
  }
}

/**
 * Delete every key matching `${prefix}*` and return how many were removed.
 * Uses SCAN (non-blocking) + UNLINK (async free). Returns 0 on disabled cache;
 * surfaces errors to the caller so an admin "clear cache" action can report them.
 */
export async function clearByPrefix(prefix: string): Promise<number> {
  const c = getClient();
  if (!c) return 0;
  let cleared = 0;
  let cursor = '0';
  do {
    const [next, keys] = await c.scan(
      cursor,
      'MATCH',
      `${prefix}*`,
      'COUNT',
      500,
    );
    cursor = next;
    if (keys.length > 0) cleared += await c.unlink(...keys);
  } while (cursor !== '0');
  return cleared;
}

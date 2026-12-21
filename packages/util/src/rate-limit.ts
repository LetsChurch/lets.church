import { createHash, createHmac } from 'node:crypto';

export type TokenBucketOptions = {
  key: string;
  capacity: number;
  refillTokensPerSecond: number;
  cost: number;
};

export type TokenBucketResult = {
  allowed: boolean;
  remainingTokens: number;
  retryAfterSeconds: number;
};

export type TokenBucketConsumer = (
  options: TokenBucketOptions,
) => Promise<TokenBucketResult | null>;

type MemoryBucket = { tokens: number; updatedAt: number };
export type MemoryTokenBucketStore = {
  consume: (options: TokenBucketOptions, now?: number) => TokenBucketResult;
};

/** A bounded process-local fallback for development and shared-cache outages. */
export function createMemoryTokenBucketStore(
  maxEntries = 10_000,
): MemoryTokenBucketStore {
  const buckets = new Map<string, MemoryBucket>();

  return {
    consume(
      { key, capacity, refillTokensPerSecond, cost }: TokenBucketOptions,
      now = Date.now(),
    ): TokenBucketResult {
      const previous = buckets.get(key);
      const elapsedSeconds = previous
        ? Math.max(0, now - previous.updatedAt) / 1000
        : 0;
      const available = Math.min(
        capacity,
        (previous?.tokens ?? capacity) + elapsedSeconds * refillTokensPerSecond,
      );
      const allowed = available >= cost;
      // Clamp after spend/refund: a negative cost (refund) must not grow the
      // bucket above capacity.
      const remainingTokens = allowed
        ? Math.min(capacity, available - cost)
        : available;

      buckets.delete(key);
      if (!previous && buckets.size >= maxEntries) {
        const oldestKey = buckets.keys().next().value;
        if (typeof oldestKey === 'string') buckets.delete(oldestKey);
      }
      buckets.set(key, { tokens: remainingTokens, updatedAt: now });

      return {
        allowed,
        remainingTokens,
        retryAfterSeconds: allowed
          ? 0
          : retryAfterSeconds(cost - remainingTokens, refillTokensPerSecond),
      };
    },
  };
}

/**
 * Whole seconds until a deficit refills. Clock times are whole milliseconds,
 * and every rate we use refills a token in a whole number of milliseconds
 * (500 ms to an hour), so the exact wait is whole milliseconds too: anything
 * within a microsecond of a whole second is floating-point noise (with one
 * token every 6 s, `(1 - 1/6) / (1/6)` is 5.000000000000001), not a wait into
 * the next second. At a rate without that property (3 a second) the answer
 * can be under a microsecond short. The Valkey script in
 * packages/web/src/util/cache.ts does the same.
 */
function retryAfterSeconds(deficit: number, refillTokensPerSecond: number) {
  return Math.max(1, Math.ceil(deficit / refillTokensPerSecond - 1e-6));
}

const memoryStore = createMemoryTokenBucketStore();

/** Hash an untrusted identifier before it becomes part of a cache key. */
export function rateLimitIdentifier(
  value: string,
  secret = process.env.JWT_SECRET,
): string {
  const digest = secret
    ? createHmac('sha256', secret).update('rate-limit:v1\0').update(value)
    : createHash('sha256').update('rate-limit:v1\0').update(value);
  return digest.digest('base64url').slice(0, 24);
}

/** Use the shared consumer when available, otherwise charge bounded memory. */
export async function consumeTokenBucketWithFallback(
  options: TokenBucketOptions,
  consume: TokenBucketConsumer,
  fallback: MemoryTokenBucketStore = memoryStore,
): Promise<TokenBucketResult> {
  return (await consume(options)) ?? fallback.consume(options);
}

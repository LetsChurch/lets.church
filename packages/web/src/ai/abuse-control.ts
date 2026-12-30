import { type TokenBucketOptions, type TokenBucketResult } from '@/util/cache';
import {
  clientBuckets,
  consumeTokenBucketWithFallback,
  rateLimitIdentifier,
  type RateLimitSubject,
} from '@/util/rate-limit';
import { getClientIpAddress } from '@/util/request-ip';

export { createMemoryTokenBucketStore } from '@/util/rate-limit';

export type AiRequestKind =
  | 'dig-deeper'
  | 'search'
  | 'search-deep'
  | 'search-embed'
  | 'search-meta'
  | 'search-suggest'
  | 'search-warm-embed'
  | 'study-guide';

type BucketScope = 'ip' | 'shared-ip' | 'subject' | 'resource';
type BucketConsumer = (
  options: TokenBucketOptions,
) => Promise<TokenBucketResult | null>;

export type AiRateLimitDecision =
  | { allowed: true }
  | {
      allowed: false;
      limitedBy: BucketScope;
      retryAfterSeconds: number;
    };

// Credits let all public model entry points share one budget. A single chat
// completion costs two credits, a query embedding costs one, and procedures
// that issue two completions are charged for both.
const REQUEST_COST: Record<AiRequestKind, number> = {
  search: 2,
  'search-deep': 4,
  'dig-deeper': 4,
  'search-embed': 1,
  'search-meta': 4,
  'search-suggest': 2,
  'search-warm-embed': 1,
  // One chat completion, on a guide's first request only.
  'study-guide': 2,
};

const IP_BUCKET = {
  capacity: 20,
  refillTokensPerSecond: 1 / 8,
};
const RESOURCE_BUCKET = {
  capacity: 16,
  refillTokensPerSecond: 1 / 10,
};

type LimiterClient = {
  headers: Headers;
  /** A verified per-client identity (see `RateLimitSubject`). */
  subject?: RateLimitSubject | null;
};

/**
 * Charge the client's buckets, then the one every client asking for the same
 * resource shares.
 */
export async function enforceAiRateLimit(
  {
    resourceId,
    kind,
    ...client
  }: LimiterClient & { resourceId: string; kind: AiRequestKind },
  consume: BucketConsumer = consumeTokenBucketWithFallback,
): Promise<AiRateLimitDecision> {
  // The client comes first so rotating resource ids cannot allocate unlimited
  // local buckets or evade the authoritative per-network burst limit.
  const decision = await enforceAiClientLimit({ kind, ...client }, consume);
  return decision.allowed
    ? enforceAiResourceLimit({ resourceId, kind }, consume)
    : decision;
}

/**
 * Only the client's half of `enforceAiRateLimit`: its IP bucket, or the
 * shared-IP ceiling plus the subject's own bucket. For a request a cache may
 * answer, charge this before reading the cache.
 */
export async function enforceAiClientLimit(
  { headers, kind, subject }: LimiterClient & { kind: AiRequestKind },
  consume: BucketConsumer = consumeTokenBucketWithFallback,
): Promise<AiRateLimitDecision> {
  const buckets = clientBuckets({
    prefix: 'ai-rate:v1',
    clientIp: getClientIpAddress(headers),
    subject,
    bucket: IP_BUCKET,
    cost: REQUEST_COST[kind],
  });
  for (const { scope, options } of buckets) {
    const decision = await charge(scope, options, consume);
    if (!decision.allowed) return decision;
  }
  return { allowed: true };
}

/**
 * Only the shared half of `enforceAiRateLimit`. For a request a cache may
 * answer, charge this once the cache has missed and before any model call:
 * reading a popular result must not use up the budget for generating it, and
 * requests that miss together must not all generate.
 */
export async function enforceAiResourceLimit(
  { resourceId, kind }: { resourceId: string; kind: AiRequestKind },
  consume: BucketConsumer = consumeTokenBucketWithFallback,
): Promise<AiRateLimitDecision> {
  return charge(
    'resource',
    {
      key: `ai-rate:v1:resource:${rateLimitIdentifier(resourceId)}`,
      ...RESOURCE_BUCKET,
      cost: REQUEST_COST[kind],
    },
    consume,
  );
}

async function charge(
  limitedBy: BucketScope,
  options: TokenBucketOptions,
  consume: BucketConsumer,
): Promise<AiRateLimitDecision> {
  // A custom consumer returning null has the same fail-soft behavior as a
  // cache outage: the process-local limiter still protects this instance.
  const result =
    (await consume(options)) ?? (await consumeTokenBucketWithFallback(options));
  return result.allowed
    ? { allowed: true }
    : {
        allowed: false,
        limitedBy,
        retryAfterSeconds: Math.max(1, result.retryAfterSeconds),
      };
}

export function aiRateLimitResponse(
  decision: Exclude<AiRateLimitDecision, { allowed: true }>,
): Response {
  return new Response(
    `Too many AI requests. Please try again in ${decision.retryAfterSeconds} seconds.`,
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
        'Retry-After': String(decision.retryAfterSeconds),
      },
    },
  );
}

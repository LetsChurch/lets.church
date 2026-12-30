import {
  consumeTokenBucketWithFallback,
  rateLimitIdentifier,
  type TokenBucketConsumer,
  type TokenBucketOptions,
} from '@letschurch/util/rate-limit';
import { clientNetwork, getClientIpAddress } from '@letschurch/util/request-ip';

import { cacheConsumeTokenBucket } from './cache';

export type AnswerRateLimitDecision =
  | { allowed: true }
  | {
      allowed: false;
      limitedBy: 'ip' | 'resource';
      retryAfterSeconds: number;
    };

const REQUEST_COST = {
  answer: 2,
  deep: 4,
} as const;

const IP_BUCKET = {
  capacity: 20,
  refillTokensPerSecond: 1 / 8,
};

const RESOURCE_BUCKET = {
  capacity: 16,
  refillTokensPerSecond: 1 / 10,
};

/**
 * Charge the client's own bucket (its IPv4 address or IPv6 /64), before any
 * other work: every answer request spends from it, cached or not.
 */
export async function enforceAnswerClientLimit(
  { headers, deepen }: { headers: Headers; deepen: boolean },
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<AnswerRateLimitDecision> {
  const clientIp = getClientIpAddress(headers);
  if (!clientIp) return { allowed: true };
  return charge(
    'ip',
    {
      key: `letsbible-ai-rate:v1:ip:${rateLimitIdentifier(clientNetwork(clientIp))}`,
      ...IP_BUCKET,
      cost: requestCost(deepen),
    },
    consume,
  );
}

/**
 * Charge the question's bucket, which every client shares, before generating
 * an answer to it. Call it only once the answer cache has missed: a cached
 * answer costs nothing, so a popular question must not use up the budget for
 * reading it. Each miss is charged before any model call, so requests that
 * miss together can't all generate.
 */
export async function enforceAnswerGenerationLimit(
  {
    query,
    translation,
    deepen,
  }: { query: string; translation: string; deepen: boolean },
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<AnswerRateLimitDecision> {
  const resource = JSON.stringify([
    query.trim().replace(/\s+/g, ' ').toLowerCase(),
    translation.trim().toUpperCase(),
    deepen ? 'deep' : 'answer',
  ]);
  return charge(
    'resource',
    {
      key: `letsbible-ai-rate:v1:resource:${rateLimitIdentifier(resource)}`,
      ...RESOURCE_BUCKET,
      cost: requestCost(deepen),
    },
    consume,
  );
}

const requestCost = (deepen: boolean) =>
  deepen ? REQUEST_COST.deep : REQUEST_COST.answer;

async function charge(
  limitedBy: 'ip' | 'resource',
  options: TokenBucketOptions,
  consume: TokenBucketConsumer,
): Promise<AnswerRateLimitDecision> {
  const result = await consumeTokenBucketWithFallback(options, consume);
  return result.allowed
    ? { allowed: true }
    : {
        allowed: false,
        limitedBy,
        retryAfterSeconds: Math.max(1, result.retryAfterSeconds),
      };
}

export function answerRateLimitResponse(
  decision: Exclude<AnswerRateLimitDecision, { allowed: true }>,
): Response {
  return new Response(
    `Too many answer requests. Please try again in ${decision.retryAfterSeconds} seconds.`,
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

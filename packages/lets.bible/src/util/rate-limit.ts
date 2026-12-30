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

type Question = { query: string; translation: string };

/**
 * Charge the client's own bucket (its IPv4 address or IPv6 /64), before any
 * other work: every answer request spends from it, cached or not.
 */
export async function enforceAnswerClientLimit(
  { headers, deepen }: { headers: Headers; deepen: boolean },
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<AnswerRateLimitDecision> {
  return chargeClient(headers, requestCost(deepen), consume);
}

/**
 * Charge the question's bucket, which every client shares, before generating
 * an answer to it. Call it only once the answer cache has missed: a cached
 * answer costs nothing, so a popular question must not use up the budget for
 * reading it. Each miss is charged before any model call, so requests that
 * miss together can't all generate.
 *
 * `verseFinder` is an ordinary request that the server already knows it will
 * answer with the verse-finder. It pays the full price here.
 */
export async function enforceAnswerGenerationLimit(
  {
    deepen,
    verseFinder = false,
    ...question
  }: Question & { deepen: boolean; verseFinder?: boolean },
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<AnswerRateLimitDecision> {
  const cost = requestCost(deepen || verseFinder);
  return chargeQuestion(question, deepen, cost, consume);
}

/**
 * Charge the client the rest of a deep request's price, when the server chose
 * the verse-finder for its ordinary one. Call it after the answer cache has
 * missed and before the verse-finder's first model call. A refusal doesn't
 * return the ordinary charge.
 */
export async function enforceAnswerClientUpgrade(
  { headers }: { headers: Headers },
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<AnswerRateLimitDecision> {
  const decision = await chargeClient(headers, UPGRADE_COST, consume);
  // A retry pays the ordinary charge again first, so it has to wait for that
  // too. Otherwise a client that waited as told would be refused every time.
  return decision.allowed
    ? decision
    : {
        ...decision,
        retryAfterSeconds:
          decision.retryAfterSeconds +
          Math.ceil(REQUEST_COST.answer / IP_BUCKET.refillTokensPerSecond),
      };
}

/**
 * Charge the question the rest, when a model call chose the verse-finder after
 * `enforceAnswerGenerationLimit` had charged for an ordinary answer.
 *
 * If it can't pay, that first charge goes back and the full price is tried
 * once. Requests that all paid the first charge at once could otherwise leave
 * none of them the rest, and steady traffic could keep it that way. The
 * client's charges stay spent, so choosing is never free.
 */
export async function enforceAnswerQuestionUpgrade(
  question: Question,
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<AnswerRateLimitDecision> {
  const rest = await chargeQuestion(question, false, UPGRADE_COST, consume);
  if (rest.allowed) return rest;
  await returnAnswerCharge(question, consume);
  return chargeQuestion(question, false, REQUEST_COST.deep, consume);
}

/**
 * Give a question its ordinary charge back, when no answer will be generated
 * for it because the client can't pay for the verse-finder.
 */
export async function returnAnswerCharge(
  question: Question,
  consume: TokenBucketConsumer = cacheConsumeTokenBucket,
): Promise<void> {
  await chargeQuestion(question, false, -REQUEST_COST.answer, consume);
}

const UPGRADE_COST = REQUEST_COST.deep - REQUEST_COST.answer;

const requestCost = (deepen: boolean) =>
  deepen ? REQUEST_COST.deep : REQUEST_COST.answer;

async function chargeClient(
  headers: Headers,
  cost: number,
  consume: TokenBucketConsumer,
): Promise<AnswerRateLimitDecision> {
  const clientIp = getClientIpAddress(headers);
  if (!clientIp) return { allowed: true };
  return charge(
    'ip',
    {
      key: `letsbible-ai-rate:v1:ip:${rateLimitIdentifier(clientNetwork(clientIp))}`,
      ...IP_BUCKET,
      cost,
    },
    consume,
  );
}

async function chargeQuestion(
  { query, translation }: Question,
  deepen: boolean,
  cost: number,
  consume: TokenBucketConsumer,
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
      cost,
    },
    consume,
  );
}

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

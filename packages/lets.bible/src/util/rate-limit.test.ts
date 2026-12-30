import {
  consumeTokenBucketWithFallback,
  createMemoryTokenBucketStore,
  type TokenBucketOptions,
  type TokenBucketResult,
} from '@letschurch/util/rate-limit';
import { describe, expect, it, vi } from 'vitest';

import {
  answerRateLimitResponse,
  enforceAnswerClientLimit,
  enforceAnswerClientUpgrade,
  enforceAnswerGenerationLimit,
  enforceAnswerQuestionUpgrade,
} from './rate-limit';

const allowedResult: TokenBucketResult = {
  allowed: true,
  remainingTokens: 10,
  retryAfterSeconds: 0,
};

describe('lets.bible answer rate limits', () => {
  it('charges the client, then the question, under hashed keys', async () => {
    const consume = vi.fn(
      async (_options: TokenBucketOptions) => allowedResult,
    );

    await expect(
      enforceAnswerClientLimit(
        {
          headers: new Headers({ 'CF-Connecting-IP': '203.0.113.8' }),
          deepen: false,
        },
        consume,
      ),
    ).resolves.toEqual({ allowed: true });
    await expect(
      enforceAnswerGenerationLimit(
        { query: '  What   is Grace? ', translation: 'bsb', deepen: false },
        consume,
      ),
    ).resolves.toEqual({ allowed: true });

    expect(consume).toHaveBeenCalledTimes(2);
    for (const [options] of consume.mock.calls) {
      expect(options.cost).toBe(2);
      expect(options.key).not.toContain('203.0.113.8');
      expect(options.key).not.toContain('Grace');
    }

    // The same question, written another way, spends from the same bucket.
    await enforceAnswerGenerationLimit(
      { query: 'what is grace?', translation: 'BSB', deepen: false },
      consume,
    );
    expect(consume.mock.calls[2]?.[0].key).toBe(consume.mock.calls[1]?.[0].key);
  });

  it('counts an IPv6 client by its /64', async () => {
    const consume = vi.fn(
      async (_options: TokenBucketOptions) => allowedResult,
    );
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2::9', '2001:db8:1:3::1'])
      await enforceAnswerClientLimit(
        { headers: new Headers({ 'CF-Connecting-IP': ip }), deepen: false },
        consume,
      );
    const [first, sameNetwork, otherNetwork] = consume.mock.calls.map(
      ([options]) => options.key,
    );
    expect(sameNetwork).toBe(first);
    expect(otherNetwork).not.toBe(first);
  });

  it('says which budget refused, and when to retry', async () => {
    const consume = vi.fn(async (_options: TokenBucketOptions) => ({
      allowed: false,
      remainingTokens: 0,
      retryAfterSeconds: 17,
    }));

    await expect(
      enforceAnswerClientLimit(
        {
          headers: new Headers({ 'X-Forwarded-For': '198.51.100.4' }),
          deepen: false,
        },
        consume,
      ),
    ).resolves.toEqual({
      allowed: false,
      limitedBy: 'ip',
      retryAfterSeconds: 17,
    });
    await expect(
      enforceAnswerGenerationLimit(
        { query: 'grace', translation: 'BSB', deepen: false },
        consume,
      ),
    ).resolves.toEqual({
      allowed: false,
      limitedBy: 'resource',
      retryAfterSeconds: 17,
    });
  });

  it('returns a non-cacheable 429', () => {
    const response = answerRateLimitResponse({
      allowed: false,
      limitedBy: 'resource',
      retryAfterSeconds: 11,
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('11');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('charges deep requests more than ordinary answers', async () => {
    const consume = vi.fn(
      async (_options: TokenBucketOptions) => allowedResult,
    );

    await enforceAnswerClientLimit(
      { headers: new Headers({ 'X-Real-IP': '198.51.100.7' }), deepen: true },
      consume,
    );
    await enforceAnswerGenerationLimit(
      { query: 'grace', translation: 'BSB', deepen: true },
      consume,
    );

    expect(consume.mock.calls.map(([options]) => options.cost)).toEqual([4, 4]);
  });

  describe('when the server chooses the verse-finder', () => {
    const headers = new Headers({ 'X-Real-IP': '198.51.100.7' });
    const question = { query: 'grace', translation: 'BSB' };
    const ordinary = { ...question, deepen: false };

    it('charges the difference to the same two buckets', async () => {
      const consume = vi.fn(
        async (_options: TokenBucketOptions) => allowedResult,
      );
      await enforceAnswerClientLimit({ headers, deepen: false }, consume);
      await enforceAnswerGenerationLimit(ordinary, consume);
      await enforceAnswerClientUpgrade({ headers }, consume);
      await enforceAnswerGenerationLimit(
        { ...ordinary, verseFinder: true },
        consume,
      );
      await enforceAnswerQuestionUpgrade(question, consume);
      const [client, shared, clientRest, atOnce, sharedRest] =
        consume.mock.calls.map(([options]) => options);
      // An ordinary answer costs 2 and a deep one 4, so the rest is 2 again.
      expect(clientRest).toEqual(client);
      expect(atOnce).toEqual({ ...shared, cost: 4 });
      expect(sharedRest).toEqual(shared);
    });

    it('returns the first charge before trying the full price', async () => {
      const consume = vi.fn(async ({ cost }: TokenBucketOptions) => ({
        allowed: cost < 0,
        remainingTokens: 0,
        retryAfterSeconds: 20,
      }));
      expect(await enforceAnswerQuestionUpgrade(question, consume)).toEqual({
        allowed: false,
        limitedBy: 'resource',
        retryAfterSeconds: 20,
      });
      const charges = consume.mock.calls.map(([options]) => options);
      expect(charges.map(({ cost }) => cost)).toEqual([2, -2, 4]);
      expect(new Set(charges.map(({ key }) => key)).size).toBe(1);
    });

    it('asks a refused client to wait for the whole price', async () => {
      const refuse = async () => ({
        allowed: false,
        remainingTokens: 0,
        retryAfterSeconds: 5,
      });
      // Plus 2 credits at one per 8 seconds.
      expect(await enforceAnswerClientUpgrade({ headers }, refuse)).toEqual({
        allowed: false,
        limitedBy: 'ip',
        retryAfterSeconds: 21,
      });
    });
  });

  it('uses bounded process memory when Valkey is absent', async () => {
    const store = createMemoryTokenBucketStore(2);
    const unavailable = vi.fn(async () => null);
    const options: TokenBucketOptions = {
      key: 'fallback',
      capacity: 2,
      refillTokensPerSecond: 1,
      cost: 2,
    };

    await expect(
      consumeTokenBucketWithFallback(options, unavailable, store),
    ).resolves.toMatchObject({ allowed: true, remainingTokens: 0 });
    await expect(
      consumeTokenBucketWithFallback(
        { ...options, cost: 1 },
        unavailable,
        store,
      ),
    ).resolves.toMatchObject({ allowed: false, retryAfterSeconds: 1 });
  });
});

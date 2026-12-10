import { describe, expect, it } from 'vitest';

import { createMemoryTokenBucketStore } from './rate-limit';

describe('createMemoryTokenBucketStore', () => {
  it('clamps a negative-cost refund so the bucket cannot exceed capacity', () => {
    const store = createMemoryTokenBucketStore();
    const options = {
      key: 'refund-clamp',
      capacity: 2,
      refillTokensPerSecond: 0,
      cost: 1,
    };

    expect(store.consume(options, 1_000)).toMatchObject({
      allowed: true,
      remainingTokens: 1,
    });
    // Refund once: back to capacity.
    expect(store.consume({ ...options, cost: -1 }, 1_000)).toMatchObject({
      allowed: true,
      remainingTokens: 2,
    });
    // Extra refunds must not overfill (e.g. concurrent successful auth).
    expect(store.consume({ ...options, cost: -1 }, 1_000)).toMatchObject({
      allowed: true,
      remainingTokens: 2,
    });
    expect(store.consume({ ...options, cost: -1 }, 1_000)).toMatchObject({
      allowed: true,
      remainingTokens: 2,
    });
  });
});

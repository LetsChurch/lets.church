import { describe, expect, it, vi } from 'vitest';

vi.mock('@/util/cache', () => ({ cacheConsumeTokenBucket: async () => null }));

import { enforceAiRateLimit } from '@/ai/abuse-control';
import type { TokenBucketOptions } from '@/util/cache';

import {
  enforceDonationStatusRateLimit,
  enforcePublicActionRateLimit,
} from './public-action-rate-limit';
import { clientBuckets } from './rate-limit';

const allow = async (_options: TokenBucketOptions) => ({
  allowed: true,
  remainingTokens: 1,
  retryAfterSeconds: 0,
});

/** Each limiter's per-IP bucket key for a client address. */
const ipKeys: Record<string, (ip: string) => Promise<string>> = {
  'clientBuckets, no subject': async (clientIp) =>
    clientBuckets({
      prefix: 'p',
      clientIp,
      subject: null,
      bucket: { capacity: 1, refillTokensPerSecond: 1 },
      cost: 1,
    })[0]!.options.key,
  'clientBuckets, shared ceiling': async (clientIp) =>
    clientBuckets({
      prefix: 'p',
      clientIp,
      subject: { key: 's', sharedIpMultiplier: 2 },
      bucket: { capacity: 1, refillTokensPerSecond: 1 },
      cost: 1,
    })[0]!.options.key,
  'AI answers': async (ip) => {
    const consume = vi.fn(allow);
    await enforceAiRateLimit(
      {
        headers: new Headers({ 'CF-Connecting-IP': ip }),
        resourceId: 'r',
        kind: 'search',
      },
      consume,
    );
    return consume.mock.calls[0]![0].key;
  },
  'public actions': async (ip) => {
    const consume = vi.fn(allow);
    await enforcePublicActionRateLimit(
      {
        headers: new Headers({ 'CF-Connecting-IP': ip }),
        email: 'a@example.com',
        kind: 'registration',
      },
      consume,
    );
    return consume.mock.calls[0]![0].key;
  },
  'donation status': async (ip) => {
    const consume = vi.fn(allow);
    await enforceDonationStatusRateLimit(
      { headers: new Headers({ 'CF-Connecting-IP': ip }), sessionId: 's' },
      consume,
    );
    return consume.mock.calls[0]![0].key;
  },
};

describe.each(Object.entries(ipKeys))('%s', (_name, key) => {
  it('counts an IPv6 /64 as one client', async () => {
    expect(await key('2001:db8:1:2::9')).toBe(await key('2001:db8:1:2::1'));
    expect(await key('2001:db8:1:3::1')).not.toBe(await key('2001:db8:1:2::1'));
  });

  it('counts an IPv4 address on its own, mapped or not', async () => {
    expect(await key('::ffff:192.0.2.1')).toBe(await key('192.0.2.1'));
    expect(await key('192.0.2.2')).not.toBe(await key('192.0.2.1'));
  });
});

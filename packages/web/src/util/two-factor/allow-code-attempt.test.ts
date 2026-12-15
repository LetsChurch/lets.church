import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  // Read at import by the session and pending-cookie modules; CI sets neither.
  process.env.JWT_SECRET ??= '00'.repeat(32);
  process.env.WEB_URL ??= 'http://localhost:3000';
});

// No Valkey: the rate limiter falls back to its in-memory store.
vi.mock('@/util/cache', () => ({ cacheConsumeTokenBucket: async () => null }));

const { allowCodeAttempt } = await import('./index');

describe('allowCodeAttempt', () => {
  it('keeps the current-password check out of reach of sign-in code guesses', async () => {
    const appUserId = crypto.randomUUID();
    const headers = new Headers();
    for (let i = 0; i < 10; i++) {
      expect(await allowCodeAttempt(appUserId, headers)).toBe(true);
    }
    expect(await allowCodeAttempt(appUserId, headers)).toBe(false);
    expect(
      await allowCodeAttempt(appUserId, headers, {
        accountBucket: 'current-password',
      }),
    ).toBe(true);
  });

  it('throttles the current-password check on its own', async () => {
    const appUserId = crypto.randomUUID();
    const headers = new Headers();
    const check = () =>
      allowCodeAttempt(appUserId, headers, {
        accountBucket: 'current-password',
      });
    for (let i = 0; i < 10; i++) expect(await check()).toBe(true);
    expect(await check()).toBe(false);
  });
});

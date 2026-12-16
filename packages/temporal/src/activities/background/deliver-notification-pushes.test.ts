import { createECDH, randomBytes } from 'node:crypto';

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

const mocks = vi.hoisted(() => ({ safeFetch: vi.fn() }));

vi.mock('@letschurch/db', () => ({
  db: {},
  AppUser: {},
  Notification: {},
  PushSubscription: {},
}));
vi.mock('../../util/notification-store', () => ({}));
vi.mock('../../util/import/safe-url', () => ({
  safeFetch: mocks.safeFetch,
}));

import { sendWebPush } from './deliver-notification-pushes';

// The real web-push library builds these requests, so an incompatible version
// fails here.
const browser = createECDH('prime256v1');
const subscription = {
  endpoint: 'https://push.example.test/send/secret',
  p256dh: browser.generateKeys().toString('base64url'),
  auth: randomBytes(16).toString('base64url'),
};
const vapid = { subject: 'https://lets.church', ...generateVAPIDKeys() };
const payload = {
  title: 'Hi',
  body: 'there',
  url: '/',
  tag: '1',
  seenAt: '2026-12-15T00:00:00.000Z',
};

beforeEach(() => mocks.safeFetch.mockReset());

describe('sendWebPush', () => {
  test('sends an encrypted, signed request through safeFetch', async () => {
    mocks.safeFetch.mockResolvedValue(new Response(null, { status: 201 }));
    expect(await sendWebPush(subscription, payload, vapid)).toBe('sent');
    const [url, init, options] = mocks.safeFetch.mock.calls[0]!;
    expect(url).toBe(subscription.endpoint);
    expect(init.method).toBe('POST');
    expect(init.headers.get('authorization')).toMatch(/^vapid t=/);
    expect(init.headers.get('content-encoding')).toBe('aes128gcm');
    expect(init.headers.get('ttl')).toBe('86400');
    expect(Buffer.from(init.body).includes('there')).toBe(false);
    expect(options.maxRedirects).toBe(0);
  });

  test.each([
    [404, 'gone'],
    [410, 'gone'],
    [429, 'retry'],
    [503, 'retry'],
    // Our key is wrong, not their subscription.
    [403, 'rejected'],
  ])('status %i: %s', async (status, expected) => {
    mocks.safeFetch.mockResolvedValue(new Response(null, { status }));
    expect(await sendWebPush(subscription, payload, vapid)).toBe(expected);
  });

  test('retries when the request could not be made', async () => {
    mocks.safeFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await sendWebPush(subscription, payload, vapid)).toBe('retry');
  });
});

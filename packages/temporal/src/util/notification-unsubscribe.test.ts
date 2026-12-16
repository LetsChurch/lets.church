import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import {
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from './notification-unsubscribe';

const user = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  vi.stubEnv('PASSWORDLESS_EMAIL_ENCRYPTION_KEY', 'test:key');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

test('round-trips the user and kind', () => {
  expect(
    verifyUnsubscribeToken(signUnsubscribeToken(user, 'NEW_UPLOAD')),
  ).toEqual({ appUserId: user, kind: 'NEW_UPLOAD' });
});

test('rejects anything altered, malformed or signed with another key', () => {
  const token = signUnsubscribeToken(user, 'NEW_UPLOAD');
  for (const bad of [
    '',
    'v1',
    token.replace(user, other),
    token.replace('NEW_UPLOAD', 'COMMENT_REPLY'),
    token.slice(0, -2),
    `${token}.x`,
    'x'.repeat(5000),
  ]) {
    expect(verifyUnsubscribeToken(bad)).toBeNull();
  }
  vi.stubEnv('PASSWORDLESS_EMAIL_ENCRYPTION_KEY', 'test:rotated');
  expect(verifyUnsubscribeToken(token)).toBeNull();
});

import { createHmac, timingSafeEqual } from 'node:crypto';

import { PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV } from '@letschurch/util/server/encrypted-payload';

import {
  NOTIFICATION_KINDS,
  type NotificationKindValue,
} from './notifications';

// The capability in a notification email's unsubscribe link. It only turns one
// kind's email off for one user, works signed out (mail providers POST it on
// the reader's behalf), and doesn't expire, since old emails must keep working.
// Keyed from the one secret the web app and background worker already share,
// domain-separated from its use as an encryption key.

const VERSION = 'v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function mac(payload: string): Buffer {
  const secret = process.env[PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV];
  if (!secret) {
    throw new Error(`${PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV} is not set`);
  }
  const key = createHmac('sha256', secret)
    .update('lc-notification-unsubscribe:v1')
    .digest();
  return createHmac('sha256', key).update(payload).digest();
}

export function signUnsubscribeToken(
  appUserId: string,
  kind: NotificationKindValue,
): string {
  const payload = `${VERSION}.${appUserId}.${kind}`;
  return `${payload}.${mac(payload).toString('base64url')}`;
}

export function verifyUnsubscribeToken(
  token: string,
): { appUserId: string; kind: NotificationKindValue } | null {
  if (token.length > 200) return null;
  const [version, appUserId, kindValue, signature, ...rest] = token.split('.');
  const kind = NOTIFICATION_KINDS.find((k) => k === kindValue);
  if (
    version !== VERSION ||
    !appUserId ||
    !UUID.test(appUserId) ||
    !kind ||
    !signature ||
    rest.length > 0
  ) {
    return null;
  }
  const given = Buffer.from(signature, 'base64url');
  const expected = mac(`${version}.${appUserId}.${kind}`);
  return given.length === expected.length && timingSafeEqual(given, expected)
    ? { appUserId, kind }
    : null;
}

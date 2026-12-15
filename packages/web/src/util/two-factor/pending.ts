import { createHash } from 'node:crypto';

import {
  deleteCookie,
  getCookie,
  setCookie,
} from '@tanstack/react-start/server';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

// Between the first factor (password or email link) and the second, the
// browser holds this cookie instead of a session. It names the account and
// proves the first factor passed in the last 10 minutes; it grants nothing
// else. Its signing key is derived apart from the session JWT's, so neither
// token can ever be accepted as the other.
export const TWO_FACTOR_COOKIE = 'lc-2fa';
const TTL_SECONDS = 10 * 60;

const { JWT_SECRET, WEB_URL } = z
  .object({ JWT_SECRET: z.string(), WEB_URL: z.string() })
  .parse(process.env);
const key = createHash('sha512')
  .update(Buffer.from(JWT_SECRET, 'hex'))
  .update('lets.church/two-factor-pending/v1')
  .digest();

const cookieOptions = {
  httpOnly: true,
  secure: WEB_URL.startsWith('https://'),
  sameSite: 'lax',
  path: '/',
} as const;

const payloadSchema = z.object({
  sub: z.uuid(),
  typ: z.literal('two-factor-pending'),
  iat: z.number(),
});

export async function setPendingTwoFactor(appUserId: string) {
  const jwt = await new SignJWT({ typ: 'two-factor-pending' })
    .setProtectedHeader({ alg: 'HS512' })
    .setSubject(appUserId)
    .setIssuedAt()
    .setExpirationTime(`${TTL_SECONDS}s`)
    .sign(key);
  setCookie(TWO_FACTOR_COOKIE, jwt, { ...cookieOptions, maxAge: TTL_SECONDS });
}

/**
 * The account waiting on its second factor and when its first factor
 * passed (ms), or null. Callers must also check the account hasn't changed
 * since (see `pendingSignIn` in trpc/procedures/two-factor.ts).
 */
export async function getPendingTwoFactor(): Promise<{
  appUserId: string;
  issuedAt: number;
} | null> {
  const jwt = getCookie(TWO_FACTOR_COOKIE);
  if (!jwt) return null;
  try {
    const { payload } = await jwtVerify(jwt, key, { algorithms: ['HS512'] });
    const parsed = payloadSchema.safeParse(payload);
    return parsed.success
      ? { appUserId: parsed.data.sub, issuedAt: parsed.data.iat * 1000 }
      : null;
  } catch {
    return null;
  }
}

export function clearPendingTwoFactor() {
  deleteCookie(TWO_FACTOR_COOKIE, cookieOptions);
}

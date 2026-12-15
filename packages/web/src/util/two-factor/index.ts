import {
  AppSession,
  AppUserPasskey,
  AppUserRecoveryCode,
  AppUserTotp,
  db,
  type TransactionClient,
  WebauthnChallenge,
} from '@letschurch/db';
import type { EncryptedPayload } from '@letschurch/util/server/encrypted-payload-types';
import { setCookie } from '@tanstack/react-start/server';
import { and, count, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import * as OTPAuth from 'otpauth';

import type { TokenBucketOptions } from '@/util/cache';
import { createSessionJwt } from '@/util/jwt';
import logger from '@/util/logger';
import { clientNetwork } from '@/util/login-throttle';
import {
  consumeTokenBucketWithFallback,
  rateLimitIdentifier,
} from '@/util/rate-limit';
import { getClientIpAddress } from '@/util/request-ip';
import { SESSION_COOKIE, sessionCookieOptions } from '@/util/session-cookie';

import {
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
  parseTotpCode,
} from './codes';
import { clearPendingTwoFactor } from './pending';
import { decryptTotpSecret, encryptTotpSecret } from './secret-box';

type Client = typeof db | TransactionClient;

const moduleLogger = logger.child({ module: 'util/two-factor' });

const TOTP_ISSUER = "Let's Church";
// One step either side of now, for clock drift. Wider windows make guessing
// easier; see RFC 6238 §5.
const TOTP_WINDOW = 1;

function totpFor(secretBase32: string, label = '') {
  return new OTPAuth.TOTP({
    issuer: TOTP_ISSUER,
    label,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
}

export type TwoFactorStatus = {
  /** Two-factor is on: the account has a confirmed TOTP or a passkey. */
  enabled: boolean;
  totp: boolean;
  passkeys: number;
  recoveryCodesRemaining: number;
};

export async function getTwoFactorStatus(
  appUserId: string,
  client: Client = db,
): Promise<TwoFactorStatus> {
  const [totp, passkeys, codes] = await Promise.all([
    client
      .select({ id: AppUserTotp.id })
      .from(AppUserTotp)
      .where(
        and(
          eq(AppUserTotp.appUserId, appUserId),
          isNotNull(AppUserTotp.confirmedAt),
        ),
      ),
    client
      .select({ n: count() })
      .from(AppUserPasskey)
      .where(eq(AppUserPasskey.appUserId, appUserId)),
    client
      .select({ n: count() })
      .from(AppUserRecoveryCode)
      .where(
        and(
          eq(AppUserRecoveryCode.appUserId, appUserId),
          isNull(AppUserRecoveryCode.usedAt),
        ),
      ),
  ]);
  const hasTotp = totp.length > 0;
  const passkeyCount = passkeys[0]?.n ?? 0;
  return {
    enabled: hasTotp || passkeyCount > 0,
    totp: hasTotp,
    passkeys: passkeyCount,
    recoveryCodesRemaining: codes[0]?.n ?? 0,
  };
}

// --- TOTP -------------------------------------------------------------------

/**
 * Starts (or restarts) authenticator-app setup with a fresh secret. The row
 * stays unconfirmed, and doesn't count, until `confirmTotp` sees a code from
 * it. Refuses when the account already has a confirmed authenticator.
 */
export async function startTotpSetup(appUserId: string, username: string) {
  const secret = new OTPAuth.Secret({ size: 20 });
  const stored = encryptTotpSecret(appUserId, secret.base32);
  const inserted = await db
    .insert(AppUserTotp)
    .values({ appUserId, secret: stored })
    .onConflictDoUpdate({
      target: AppUserTotp.appUserId,
      set: { secret: stored, lastUsedCounter: null, createdAt: new Date() },
      setWhere: isNull(AppUserTotp.confirmedAt),
    })
    .returning({ id: AppUserTotp.id });
  if (inserted.length === 0) return null;
  return {
    secret: secret.base32,
    uri: totpFor(secret.base32, username).toString(),
  };
}

/**
 * Checks a code against the account's authenticator and records its time
 * step, so the same code (or an earlier one) is refused next time. The
 * update is conditional on the step, so two requests racing with one code
 * can't both succeed. `pending` checks the unconfirmed setup instead and
 * confirms it.
 */
async function checkTotp(
  appUserId: string,
  input: string,
  { pending }: { pending: boolean },
): Promise<boolean> {
  const token = parseTotpCode(input);
  if (!token) return false;
  const row = await db.query.AppUserTotp.findFirst({
    where: (t, { and, eq, isNull, isNotNull }) =>
      and(
        eq(t.appUserId, appUserId),
        pending ? isNull(t.confirmedAt) : isNotNull(t.confirmedAt),
      ),
  });
  if (!row) return false;

  let secret: string;
  let stale: boolean;
  try {
    ({ secret, stale } = decryptTotpSecret(
      appUserId,
      row.secret as EncryptedPayload,
    ));
  } catch (error) {
    // Most likely the key it was written under was dropped from
    // TWO_FACTOR_ENCRYPTION_KEYS before it was re-encrypted.
    moduleLogger.error(
      {
        appUserId,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'TOTP secret could not be decrypted',
    );
    return false;
  }
  const totp = totpFor(secret);
  const timestamp = Date.now();
  const delta = totp.validate({
    token,
    timestamp,
    window: TOTP_WINDOW,
    afterCounter: row.lastUsedCounter,
  });
  if (delta === null) return false;
  const usedCounter = totp.counter({ timestamp }) + delta;

  const updated = await db
    .update(AppUserTotp)
    .set({
      lastUsedCounter: usedCounter,
      ...(pending ? { confirmedAt: new Date() } : {}),
      // Moves a secret written under an older key onto the active one.
      ...(stale ? { secret: encryptTotpSecret(appUserId, secret) } : {}),
    })
    .where(
      and(
        eq(AppUserTotp.id, row.id),
        // A setup restarted meanwhile (another tab) rewrote the secret and
        // createdAt; don't confirm a secret this code wasn't checked against.
        eq(AppUserTotp.createdAt, row.createdAt),
        or(
          isNull(AppUserTotp.lastUsedCounter),
          lt(AppUserTotp.lastUsedCounter, usedCounter),
        ),
      ),
    )
    .returning({ id: AppUserTotp.id });
  return updated.length > 0;
}

export function verifyTotp(appUserId: string, code: string) {
  return checkTotp(appUserId, code, { pending: false });
}

export function confirmTotp(appUserId: string, code: string) {
  return checkTotp(appUserId, code, { pending: true });
}

export async function removeTotp(appUserId: string) {
  await db.delete(AppUserTotp).where(eq(AppUserTotp.appUserId, appUserId));
}

// --- Recovery codes ---------------------------------------------------------

function lockRecoveryCodes(tx: TransactionClient, appUserId: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`recovery-codes:${appUserId}`}, 0))`,
  );
}

/**
 * Replaces the account's recovery codes and returns the new ones, in plain.
 * With `onlyIfNone`, does nothing (and returns null) while unused codes
 * remain. One transaction under a per-account lock, so two requests can't
 * each make a set and leave the user holding the one that was replaced.
 */
export async function replaceRecoveryCodes(
  appUserId: string,
  { onlyIfNone = false }: { onlyIfNone?: boolean } = {},
): Promise<Array<string> | null> {
  return db.transaction(async (tx) => {
    await lockRecoveryCodes(tx, appUserId);
    if (onlyIfNone) {
      const [remaining] = await tx
        .select({ n: count() })
        .from(AppUserRecoveryCode)
        .where(
          and(
            eq(AppUserRecoveryCode.appUserId, appUserId),
            isNull(AppUserRecoveryCode.usedAt),
          ),
        );
      if ((remaining?.n ?? 0) > 0) return null;
    }
    const codes = generateRecoveryCodes();
    await tx
      .delete(AppUserRecoveryCode)
      .where(eq(AppUserRecoveryCode.appUserId, appUserId));
    await tx.insert(AppUserRecoveryCode).values(
      codes.map((code) => ({
        appUserId,
        codeHash: hashRecoveryCode(normalizeRecoveryCode(code)!),
      })),
    );
    return codes;
  });
}

/** Uses up a recovery code; false if it isn't one of the account's unused. */
export async function consumeRecoveryCode(
  appUserId: string,
  input: string,
): Promise<boolean> {
  const normalized = normalizeRecoveryCode(input);
  if (!normalized) return false;
  const used = await db
    .update(AppUserRecoveryCode)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(AppUserRecoveryCode.appUserId, appUserId),
        eq(AppUserRecoveryCode.codeHash, hashRecoveryCode(normalized)),
        isNull(AppUserRecoveryCode.usedAt),
      ),
    )
    .returning({ id: AppUserRecoveryCode.id });
  return used.length > 0;
}

/**
 * Drops recovery codes once the account has no second factor left: they
 * only stand in for one.
 */
export async function dropRecoveryCodesIfUnused(appUserId: string) {
  // Same lock as replaceRecoveryCodes, so a factor added meanwhile can't
  // find codes, skip making them, and then have them deleted here.
  await db.transaction(async (tx) => {
    await lockRecoveryCodes(tx, appUserId);
    if (!(await getTwoFactorStatus(appUserId, tx)).enabled) {
      await tx
        .delete(AppUserRecoveryCode)
        .where(eq(AppUserRecoveryCode.appUserId, appUserId));
    }
  });
}

/**
 * Removes every second factor. Only for an inbox-proven takeover (see
 * `revokeAccountCredentials`), where a squatter's authenticator must not lock
 * the real owner out, and an admin's reset (`resetTwoFactor`).
 */
export async function clearTwoFactor(tx: TransactionClient, appUserId: string) {
  await tx.delete(AppUserTotp).where(eq(AppUserTotp.appUserId, appUserId));
  await tx
    .delete(AppUserPasskey)
    .where(eq(AppUserPasskey.appUserId, appUserId));
  await tx
    .delete(AppUserRecoveryCode)
    .where(eq(AppUserRecoveryCode.appUserId, appUserId));
  await tx
    .delete(WebauthnChallenge)
    .where(eq(WebauthnChallenge.appUserId, appUserId));
}

// --- Throttling -------------------------------------------------------------

// A six-digit code with a ±1 step window has 3 right answers in a million,
// so guesses must be scarce. Every TOTP attempt spends a token, right or
// wrong (checked before the code, so parallel guesses can't slip past): ten
// per account, enough for setup and a few sign-ins in a row, then one every
// 10 minutes (about 150 a day). The IP bucket stops one client spraying many
// accounts.
//
// Someone who knows the password, or holds one of the account's sessions
// (re-authenticating spends it too), can drain the account bucket and keep
// the owner's TOTP codes out. Recovery codes (50 bits) can't be guessed, so they
// skip the account bucket and stay usable; passkeys aren't throttled.
const CODE_BUCKETS = {
  user: { capacity: 10, refillTokensPerSecond: 1 / 600 },
  ip: { capacity: 20, refillTokensPerSecond: 1 / 60 },
};

export const TWO_FACTOR_RATE_LIMIT_MESSAGE =
  'Too many attempts. Wait a few minutes and try again.';

/**
 * Spends one code attempt; false when throttled. `perAccount: false` (for
 * recovery codes) charges only the IP bucket. `accountBucket` names a
 * separate per-account budget, for a check that sign-in code guesses must not
 * be able to use up (the current password in account settings).
 */
export async function allowCodeAttempt(
  appUserId: string,
  headers: Headers,
  {
    perAccount = true,
    accountBucket = 'code',
  }: { perAccount?: boolean; accountBucket?: 'code' | 'current-password' } = {},
): Promise<boolean> {
  const buckets: Array<TokenBucketOptions> = perAccount
    ? [
        {
          key: `two-factor:v1:${accountBucket}:user:${appUserId}`,
          ...CODE_BUCKETS.user,
          cost: 1,
        },
      ]
    : [];
  const clientIp = getClientIpAddress(headers);
  if (clientIp) {
    buckets.unshift({
      key: `two-factor:v1:code:ip:${rateLimitIdentifier(clientNetwork(clientIp))}`,
      ...CODE_BUCKETS.ip,
      cost: 1,
    });
  }
  for (const bucket of buckets) {
    if (!(await consumeTokenBucketWithFallback(bucket)).allowed) return false;
  }
  return true;
}

// --- Sessions ---------------------------------------------------------------

/** Signs the account in on this browser: new session, session cookie. */
export async function issueSession(appUserId: string) {
  const [session] = await db
    .insert(AppSession)
    .values({ appUserId, updatedAt: new Date() })
    .returning({ id: AppSession.id });
  if (!session) throw new Error('Failed to create session');
  setCookie(
    SESSION_COOKIE,
    await createSessionJwt({ sub: session.id }),
    sessionCookieOptions,
  );
  clearPendingTwoFactor();
  return session;
}

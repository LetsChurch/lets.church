/**
 * API keys for the public API (`/api/v1`, see docs/api.md and
 * docs/security.md).
 *
 * A key is a random bearer token that stands in for its owner on that API
 * only. The token is shown once, when it is created; the database holds a
 * SHA-256 hash, so a database read can't recover a usable key. SHA-256 (not a
 * password hash) is enough because the token is 256 random bits, not a
 * guessable secret.
 */
import { randomBytes } from 'node:crypto';

import { AppApiKey, AppUser, db, type TransactionClient } from '@letschurch/db';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';

import { hashAuthToken } from './auth-token';

export const API_KEY_TOKEN_PREFIX = 'lc_';
// `lc_` + 32 random bytes as base64url (43 characters, no padding).
const API_KEY_SECRET_LENGTH = 43;
const API_KEY_LENGTH = API_KEY_TOKEN_PREFIX.length + API_KEY_SECRET_LENGTH;
const API_KEY_PATTERN = /^lc_[A-Za-z0-9_-]{43}$/;
// Leading characters stored in the clear so the owner can tell keys apart.
const DISPLAY_PREFIX_LENGTH = 8;
// `lastUsedAt` is informational, so don't write it on every request.
const LAST_USED_RESOLUTION_MS = 5 * 60_000;

export function hashApiKey(token: string) {
  return hashAuthToken(token);
}

export function generateApiKey() {
  const token = `${API_KEY_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return {
    token,
    tokenHash: hashApiKey(token),
    tokenPrefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
  };
}

/** Whether a string has the shape of a key, checked before any database work. */
export function isApiKeyShaped(token: string) {
  // Exact length first: in some engines `$` can match before a final newline,
  // so `lc_<43>\n` would otherwise pass the pattern and reach a DB lookup.
  return token.length === API_KEY_LENGTH && API_KEY_PATTERN.test(token);
}

/** Keys that still work at `now`: not revoked and not past their expiry. */
export function usableApiKeyFilter(now: Date) {
  return and(
    isNull(AppApiKey.revokedAt),
    or(isNull(AppApiKey.expiresAt), gt(AppApiKey.expiresAt, now)),
  );
}

export type ApiKeyPrincipal = {
  keyId: string;
  scopes: string[];
  channelIds: string[] | null;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  appUser: {
    id: string;
    bannedAt: Date | null;
    deletedAt: Date | null;
    statementOfTheologyAcceptedAt: Date | null;
    termsAcceptedAt: Date | null;
  };
};

/**
 * Resolve a presented token to its key and owner, or null when it must not be
 * accepted: unknown, revoked, expired, or owned by a banned or deleted account.
 * Like `getSession`, the owner's state is read fresh on every call, so a ban
 * takes effect on the key's next request.
 */
export async function findApiKeyPrincipal(
  token: string,
  now = new Date(),
): Promise<ApiKeyPrincipal | null> {
  if (!isApiKeyShaped(token)) {
    return null;
  }

  const [row] = await db
    .select({
      keyId: AppApiKey.id,
      scopes: AppApiKey.scopes,
      channelIds: AppApiKey.channelIds,
      createdAt: AppApiKey.createdAt,
      expiresAt: AppApiKey.expiresAt,
      lastUsedAt: AppApiKey.lastUsedAt,
      appUser: {
        id: AppUser.id,
        bannedAt: AppUser.bannedAt,
        deletedAt: AppUser.deletedAt,
        statementOfTheologyAcceptedAt: AppUser.statementOfTheologyAcceptedAt,
        termsAcceptedAt: AppUser.termsAcceptedAt,
      },
    })
    .from(AppApiKey)
    .innerJoin(AppUser, eq(AppUser.id, AppApiKey.appUserId))
    .where(
      and(eq(AppApiKey.tokenHash, hashApiKey(token)), usableApiKeyFilter(now)),
    )
    .limit(1);

  if (!row || row.appUser.bannedAt || row.appUser.deletedAt) {
    return null;
  }

  return row;
}

/** Record that a key was used, at most once per `LAST_USED_RESOLUTION_MS`. */
export async function touchApiKey(
  principal: Pick<ApiKeyPrincipal, 'keyId' | 'lastUsedAt'>,
  now = new Date(),
) {
  const staleBefore = new Date(now.getTime() - LAST_USED_RESOLUTION_MS);
  if (principal.lastUsedAt && principal.lastUsedAt >= staleBefore) {
    return;
  }

  await db
    .update(AppApiKey)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(AppApiKey.id, principal.keyId),
        or(isNull(AppApiKey.lastUsedAt), lt(AppApiKey.lastUsedAt, staleBefore)),
      ),
    );
}

/**
 * Per-user transaction lock shared by key creation and account-wide
 * revocation. Without it, a create that authenticated before password reset /
 * takeover can insert a usable key after `revokeApiKeysForUser` has run.
 */
export async function lockApiKeysForUser(
  tx: TransactionClient,
  appUserId: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`api-key:${appUserId}`}, 0))`,
  );
}

/**
 * Revoke every key an account holds. Called wherever the account's sessions
 * are ended for security reasons (password reset, inbox-proven takeover,
 * account deletion, admin ban), in the same transaction. Takes the same lock
 * as `apiKeys.create` so a concurrent create can't land a key after this runs.
 */
export async function revokeApiKeysForUser(
  tx: TransactionClient,
  appUserId: string,
  now = new Date(),
) {
  await lockApiKeysForUser(tx, appUserId);
  await tx
    .update(AppApiKey)
    .set({ revokedAt: now })
    .where(
      and(eq(AppApiKey.appUserId, appUserId), isNull(AppApiKey.revokedAt)),
    );
}

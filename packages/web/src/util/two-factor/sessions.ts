import {
  AppSession,
  db,
  OidcAuthorizationCode,
  OidcRefreshToken,
  type TransactionClient,
} from '@letschurch/db';
import { and, eq, isNull, ne } from 'drizzle-orm';

import { revokeApiKeysForUser } from '@/util/api-key';
import { sendBackchannelLogout } from '@/util/oidc/backchannel-logout';

import { clearTwoFactor } from './index';

export async function markReauthenticated(sessionId: string) {
  const now = new Date();
  await db
    .update(AppSession)
    .set({ authenticatedAt: now, updatedAt: now })
    .where(eq(AppSession.id, sessionId));
}

/**
 * Ends every web session (except `keepSessionId`, if given) and every
 * first-party OIDC grant, so relying parties like lets.bible sign out too.
 * API keys are left alone: they are credentials the user made on purpose,
 * listed and revocable on the same page.
 */
async function revokeSessions(
  tx: TransactionClient,
  appUserId: string,
  keepSessionId: string | null,
) {
  const now = new Date();
  await tx
    .update(AppSession)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        eq(AppSession.appUserId, appUserId),
        isNull(AppSession.deletedAt),
        keepSessionId ? ne(AppSession.id, keepSessionId) : undefined,
      ),
    );
  // An unredeemed code would mint a fresh refresh-token family after this.
  await tx
    .delete(OidcAuthorizationCode)
    .where(eq(OidcAuthorizationCode.appUserId, appUserId));
  await tx
    .update(OidcRefreshToken)
    .set({ revokedAt: now })
    .where(
      and(
        eq(OidcRefreshToken.appUserId, appUserId),
        isNull(OidcRefreshToken.revokedAt),
      ),
    );
}

/**
 * Turning on two-factor authentication signs out every other session, so
 * one that was already stolen (perhaps the reason for turning it on) can't
 * carry on without the new factor.
 */
export async function signOutOtherSessions(
  appUserId: string,
  keepSessionId: string,
) {
  await db.transaction((tx) => revokeSessions(tx, appUserId, keepSessionId));
  await sendBackchannelLogout(appUserId);
}

/**
 * An admin's reset for a user who lost every factor: removes them all and
 * signs the account out everywhere, so whoever signs in next proves it with
 * the password or email link alone, as before two-factor was on.
 */
export async function resetTwoFactor(appUserId: string) {
  await db.transaction(async (tx) => {
    await clearTwoFactor(tx, appUserId);
    await revokeSessions(tx, appUserId, null);
    // Whoever asked for the reset may not be the one who made these keys.
    await revokeApiKeysForUser(tx, appUserId);
  });
  await sendBackchannelLogout(appUserId);
}

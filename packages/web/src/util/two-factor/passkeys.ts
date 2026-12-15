import { AppUser, AppUserPasskey, db, WebauthnChallenge } from '@letschurch/db';
import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers';
import { and, count, eq, gt, isNull, lt } from 'drizzle-orm';
import { z } from 'zod';

import logger from '@/util/logger';

const moduleLogger = logger.child({ module: 'util/two-factor/passkeys' });

// The relying party is this site: passkeys are bound to WEB_URL's host and
// only accepted from its origin.
const { WEB_URL } = z.object({ WEB_URL: z.string() }).parse(process.env);
const ORIGIN = new URL(WEB_URL).origin;
const RP_ID = new URL(WEB_URL).hostname;
const RP_NAME = "Let's Church";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 20;

type ChallengePurpose = 'REGISTRATION' | 'AUTHENTICATION' | 'REAUTHENTICATION';

async function storeChallenge(
  purpose: ChallengePurpose,
  challenge: string,
  appUserId: string | null,
) {
  // Expired challenges are only ever deleted here; nothing else reads them.
  await db
    .delete(WebauthnChallenge)
    .where(lt(WebauthnChallenge.expiresAt, new Date()));
  const [row] = await db
    .insert(WebauthnChallenge)
    .values({
      purpose,
      challenge,
      appUserId,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    })
    .returning({ id: WebauthnChallenge.id });
  if (!row) throw new Error('Failed to store WebAuthn challenge');
  return row.id;
}

/**
 * Takes the challenge out of the table, so the response answering it can be
 * verified once. It must be unexpired, for this purpose, and issued for the
 * same account (or for no account, for a passkey sign-in).
 */
async function consumeChallenge(
  id: string,
  purpose: ChallengePurpose,
  appUserId: string | null,
): Promise<string | null> {
  const [row] = await db
    .delete(WebauthnChallenge)
    .where(
      and(
        eq(WebauthnChallenge.id, id),
        eq(WebauthnChallenge.purpose, purpose),
        gt(WebauthnChallenge.expiresAt, new Date()),
        appUserId === null
          ? isNull(WebauthnChallenge.appUserId)
          : eq(WebauthnChallenge.appUserId, appUserId),
      ),
    )
    .returning({ challenge: WebauthnChallenge.challenge });
  return row?.challenge ?? null;
}

function userHandle(appUserId: string) {
  return isoUint8Array.fromUTF8String(appUserId);
}

export async function listPasskeys(appUserId: string) {
  return db.query.AppUserPasskey.findMany({
    where: (t, { eq }) => eq(t.appUserId, appUserId),
    columns: {
      id: true,
      name: true,
      createdAt: true,
      lastUsedAt: true,
      backedUp: true,
    },
    orderBy: (t, { asc }) => asc(t.createdAt),
  });
}

// --- Registration -----------------------------------------------------------

export async function passkeyRegistrationOptions(user: {
  id: string;
  username: string;
  fullName: string | null;
}) {
  const existing = await db.query.AppUserPasskey.findMany({
    where: (t, { eq }) => eq(t.appUserId, user.id),
    columns: { credentialId: true, transports: true },
  });
  if (existing.length >= MAX_PASSKEYS) return null;

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
    userID: userHandle(user.id),
    userName: user.username,
    userDisplayName: user.fullName ?? user.username,
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({
      id: p.credentialId,
      transports: (p.transports ?? undefined) as
        | Array<AuthenticatorTransport>
        | undefined,
    })),
    authenticatorSelection: {
      // Discoverable, so it can sign in without a username, and verified
      // (PIN or biometric), so on its own it counts as two factors.
      residentKey: 'required',
      userVerification: 'required',
    },
  });
  const challengeId = await storeChallenge(
    'REGISTRATION',
    options.challenge,
    user.id,
  );
  return { challengeId, options };
}

export async function registerPasskey({
  appUserId,
  challengeId,
  response,
  name,
}: {
  appUserId: string;
  challengeId: string;
  response: RegistrationResponseJSON;
  name: string;
}): Promise<boolean> {
  const challenge = await consumeChallenge(
    challengeId,
    'REGISTRATION',
    appUserId,
  );
  if (!challenge) return false;

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: true,
    });
  } catch (error) {
    moduleLogger.warn(
      {
        appUserId,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Passkey registration failed verification',
    );
    return false;
  }
  const info = verification.registrationInfo;
  if (!verification.verified || !info) return false;

  // The limit is checked again here, under a lock on the account, because
  // several registrations can be started while the account is under it.
  return db.transaction(async (tx) => {
    await tx
      .select({ id: AppUser.id })
      .from(AppUser)
      .where(eq(AppUser.id, appUserId))
      .for('update');
    const [held] = await tx
      .select({ n: count() })
      .from(AppUserPasskey)
      .where(eq(AppUserPasskey.appUserId, appUserId));
    if ((held?.n ?? 0) >= MAX_PASSKEYS) return false;

    const inserted = await tx
      .insert(AppUserPasskey)
      .values({
        appUserId,
        credentialId: info.credential.id,
        publicKey: isoBase64URL.fromBuffer(info.credential.publicKey),
        counter: info.credential.counter,
        transports: info.credential.transports ?? null,
        deviceType: info.credentialDeviceType,
        backedUp: info.credentialBackedUp,
        name,
      })
      .onConflictDoNothing({ target: AppUserPasskey.credentialId })
      .returning({ id: AppUserPasskey.id });
    return inserted.length > 0;
  });
}

// --- Authentication ---------------------------------------------------------

/**
 * Options for a passkey assertion. With an account (the second step of a
 * sign-in, or `reauth`: a signed-in user confirming it's them) only that
 * account's passkeys are offered; without one (passkey sign-in) the browser
 * offers any discoverable passkey for this site.
 */
export async function passkeyAuthenticationOptions(
  appUserId: string | null,
  { reauth = false }: { reauth?: boolean } = {},
) {
  const allowCredentials = appUserId
    ? (
        await db.query.AppUserPasskey.findMany({
          where: (t, { eq }) => eq(t.appUserId, appUserId),
          columns: { credentialId: true, transports: true },
        })
      ).map((p) => ({
        id: p.credentialId,
        transports: (p.transports ?? undefined) as
          | Array<AuthenticatorTransport>
          | undefined,
      }))
    : [];
  if (appUserId && allowCredentials.length === 0) return null;

  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    allowCredentials,
    userVerification: appUserId && !reauth ? 'preferred' : 'required',
  });
  const challengeId = await storeChallenge(
    reauth ? 'REAUTHENTICATION' : 'AUTHENTICATION',
    options.challenge,
    appUserId,
  );
  return { challengeId, options };
}

/**
 * Verifies a passkey assertion and returns the account it signs in, or null.
 * `appUserId` set: the second step of a sign-in for that account, where the
 * password or email link already proved one factor. Null: a passkey sign-in,
 * which must be user-verified to stand in for both. `reauth`: a signed-in
 * user confirming it's them, also user-verified, since it's the only proof.
 */
export async function verifyPasskeyAuthentication({
  appUserId,
  challengeId,
  response,
  reauth = false,
}: {
  appUserId: string | null;
  challengeId: string;
  response: AuthenticationResponseJSON;
  reauth?: boolean;
}): Promise<string | null> {
  const challenge = await consumeChallenge(
    challengeId,
    reauth ? 'REAUTHENTICATION' : 'AUTHENTICATION',
    appUserId,
  );
  if (!challenge) return null;

  const passkey = await db.query.AppUserPasskey.findFirst({
    where: (t, { eq }) => eq(t.credentialId, response.id),
  });
  if (!passkey) return null;
  if (appUserId && passkey.appUserId !== appUserId) return null;

  // A discoverable passkey reports the user handle it was registered with;
  // it must name the account that owns the credential.
  const handle = response.response.userHandle;
  if (handle) {
    let named: string;
    try {
      named = isoUint8Array.toUTF8String(isoBase64URL.toBuffer(handle));
    } catch {
      return null;
    }
    if (named !== passkey.appUserId) return null;
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: {
        id: passkey.credentialId,
        publicKey: isoBase64URL.toBuffer(passkey.publicKey),
        counter: passkey.counter,
        transports: passkey.transports ?? undefined,
      },
      requireUserVerification: appUserId === null || reauth,
    });
  } catch (error) {
    moduleLogger.warn(
      {
        appUserId: passkey.appUserId,
        err: error instanceof Error ? error : new Error(String(error)),
      },
      'Passkey authentication failed verification',
    );
    return null;
  }
  if (!verification.verified) return null;

  const info = verification.authenticationInfo;
  // Compare-and-set on the counter that was verified, so a cloned
  // authenticator racing the original can't have both uses accepted.
  const updated = await db
    .update(AppUserPasskey)
    .set({
      counter: info.newCounter,
      backedUp: info.credentialBackedUp,
      deviceType: info.credentialDeviceType,
      lastUsedAt: new Date(),
    })
    .where(
      and(
        eq(AppUserPasskey.id, passkey.id),
        eq(AppUserPasskey.counter, passkey.counter),
      ),
    )
    .returning({ id: AppUserPasskey.id });
  if (updated.length === 0) return null;
  return passkey.appUserId;
}

export async function removePasskey(appUserId: string, id: string) {
  const deleted = await db
    .delete(AppUserPasskey)
    .where(
      and(eq(AppUserPasskey.id, id), eq(AppUserPasskey.appUserId, appUserId)),
    )
    .returning({ name: AppUserPasskey.name });
  return deleted[0] ?? null;
}

import crypto from 'node:crypto';

import {
  AppUser,
  db,
  OidcAuthorizationCode,
  OidcRefreshToken,
  type TransactionClient,
} from '@letschurch/db';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';

import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  getIssuer,
  ID_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
} from './config';
import {
  getActiveSigningKey,
  getVerificationKeySet,
  SIGNING_ALG,
} from './keys';
import { verifyPkceS256 } from './pkce';

// Either the base db handle or a transaction handle — lets the refresh-token
// helpers run inside the rotation transaction (for row-locked serialization).
type DbClient = typeof db | TransactionClient;

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// Tokens are stored only as SHA-256 hashes; the raw value lives only in the
// client's possession.
function hashToken(raw: string) {
  return crypto.createHash('sha256').update(raw).digest('base64url');
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// JWTs (ID token + access token)
// ---------------------------------------------------------------------------

export async function mintIdToken(params: {
  sub: string;
  clientId: string;
  authTime: number;
  nonce: string | null;
  claims: Record<string, unknown>;
}): Promise<string> {
  const { kid, privateKey } = await getActiveSigningKey();
  const iat = nowSeconds();
  const payload: Record<string, unknown> = {
    ...params.claims,
    auth_time: params.authTime,
  };
  if (params.nonce) {
    payload.nonce = params.nonce;
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: SIGNING_ALG, kid })
    .setIssuer(getIssuer())
    .setSubject(params.sub)
    .setAudience(params.clientId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ID_TOKEN_TTL_SECONDS)
    .sign(privateKey);
}

export const BACKCHANNEL_LOGOUT_EVENT =
  'http://schemas.openid.net/event/backchannel-logout';
const LOGOUT_TOKEN_TTL_SECONDS = 2 * 60;

// OIDC Back-Channel Logout 1.0 §2.4 logout token: identifies the user (`sub`)
// and carries the logout event; never a `nonce`, so it can't be replayed as an
// ID token. `typ: logout+jwt` stops it being mistaken for any other JWT.
export async function mintLogoutToken(params: {
  sub: string;
  clientId: string;
}): Promise<string> {
  const { kid, privateKey } = await getActiveSigningKey();
  const iat = nowSeconds();
  return new SignJWT({ events: { [BACKCHANNEL_LOGOUT_EVENT]: {} } })
    .setProtectedHeader({ alg: SIGNING_ALG, kid, typ: 'logout+jwt' })
    .setIssuer(getIssuer())
    .setSubject(params.sub)
    .setAudience(params.clientId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + LOGOUT_TOKEN_TTL_SECONDS)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}

export async function mintAccessToken(params: {
  sub: string;
  clientId: string;
  scope: string;
}): Promise<string> {
  const { kid, privateKey } = await getActiveSigningKey();
  const iat = nowSeconds();
  const issuer = getIssuer();
  // Audience is the issuer itself: the access token is consumed by our own
  // /userinfo endpoint. `token_use` distinguishes it from ID tokens.
  return new SignJWT({
    token_use: 'access',
    client_id: params.clientId,
    scope: params.scope,
  })
    .setProtectedHeader({ alg: SIGNING_ALG, kid, typ: 'at+jwt' })
    .setIssuer(issuer)
    .setSubject(params.sub)
    .setAudience(issuer)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ACCESS_TOKEN_TTL_SECONDS)
    .sign(privateKey);
}

export async function verifyAccessToken(token: string): Promise<{
  sub: string;
  scope: string;
  clientId: string;
  issuedAt: number;
  expiresAt: number;
} | null> {
  try {
    const keySet = await getVerificationKeySet();
    const issuer = getIssuer();
    const { payload } = await jwtVerify(token, keySet, {
      issuer,
      audience: issuer,
      algorithms: [SIGNING_ALG],
    });
    if (
      payload.token_use !== 'access' ||
      typeof payload.sub !== 'string' ||
      typeof payload.client_id !== 'string' ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    return {
      sub: payload.sub,
      scope: typeof payload.scope === 'string' ? payload.scope : '',
      clientId: payload.client_id,
      issuedAt: payload.iat,
      expiresAt: payload.exp,
    };
  } catch {
    return null;
  }
}

// Verify an id token presented as `id_token_hint` at the end-session endpoint.
// We only need to confirm WE signed it and for whom — NOT that it's still
// unexpired: id tokens live 10 minutes but a logout can happen days into a
// session, so expiry is intentionally ignored (per the OIDC RP-initiated logout
// spec, id_token_hint is a hint and may be expired). Returns the subject, or
// null if the token isn't a valid token we issued.
const HINT_CLOCK_TOLERANCE_SECONDS = 100 * 365 * 24 * 60 * 60; // 100 years

export async function verifyIdTokenHint(token: string): Promise<string | null> {
  try {
    const keySet = await getVerificationKeySet();
    const { payload } = await jwtVerify(token, keySet, {
      issuer: getIssuer(),
      algorithms: [SIGNING_ALG],
      clockTolerance: HINT_CLOCK_TOLERANCE_SECONDS,
    });
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Authorization codes (opaque, single-use, hashed at rest)
// ---------------------------------------------------------------------------

export async function mintAuthorizationCode(params: {
  appUserId: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  nonce: string | null;
  codeChallenge: string;
  codeChallengeMethod: string;
  authTime: number;
}): Promise<string> {
  const code = randomToken();
  await db.insert(OidcAuthorizationCode).values({
    codeHash: hashToken(code),
    appUserId: params.appUserId,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    scope: params.scope,
    nonce: params.nonce,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    authTime: new Date(params.authTime * 1000),
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
  });
  return code;
}

export type ConsumedCode = typeof OidcAuthorizationCode.$inferSelect;

export type CodeRedemption =
  | { ok: false; reason: 'invalid' | 'pkce' }
  | { ok: true; code: ConsumedCode; refreshToken?: string };

/**
 * Redeem an authorization code (the authorization_code grant, minus the JWTs):
 * claim it, check that it was issued to this client and redirect URI, verify
 * PKCE and that the user is in good standing, and mint the refresh token when
 * `offline_access` was granted. The code is used up by the first presentation,
 * whether or not the checks after the claim pass, so a code can't be retried
 * with other verifiers.
 *
 * A code presented again means two parties hold it, so its refresh tokens are
 * revoked (RFC 6749 §4.1.2). They are found by family: the code's id is the
 * family id of the refresh token it issues, which rotation carries on.
 */
export async function redeemAuthorizationCode(params: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<CodeRedemption> {
  // The row lock makes a second presentation wait until the first has
  // committed its refresh token, so the replay revokes it.
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(OidcAuthorizationCode)
      .where(eq(OidcAuthorizationCode.codeHash, hashToken(params.code)))
      .for('update');

    if (!row) {
      return { ok: false, reason: 'invalid' };
    }
    if (row.consumedAt) {
      await revokeFamily(row.id, tx);
      return { ok: false, reason: 'invalid' };
    }
    if (row.expiresAt <= new Date()) {
      return { ok: false, reason: 'invalid' };
    }
    await tx
      .update(OidcAuthorizationCode)
      .set({ consumedAt: new Date() })
      .where(eq(OidcAuthorizationCode.id, row.id));

    if (
      row.clientId !== params.clientId ||
      row.redirectUri !== params.redirectUri
    ) {
      return { ok: false, reason: 'invalid' };
    }
    if (
      !verifyPkceS256(
        params.codeVerifier,
        row.codeChallenge,
        row.codeChallengeMethod,
      )
    ) {
      return { ok: false, reason: 'pkce' };
    }
    if (!(await isActiveUser(row.appUserId, tx))) {
      return { ok: false, reason: 'invalid' };
    }

    const refreshToken = row.scope.split(/\s+/).includes('offline_access')
      ? await mintRefreshToken(
          {
            appUserId: row.appUserId,
            clientId: params.clientId,
            scope: row.scope,
            authTime: Math.floor(row.authTime.getTime() / 1000),
            familyId: row.id,
          },
          tx,
        )
      : undefined;
    return { ok: true, code: row, refreshToken };
  });
}

// ---------------------------------------------------------------------------
// Refresh tokens (opaque, hashed, rotating, with reuse detection)
// ---------------------------------------------------------------------------

export async function mintRefreshToken(
  params: {
    appUserId: string;
    clientId: string;
    scope: string;
    authTime: number;
    familyId?: string;
  },
  client: DbClient = db,
): Promise<string> {
  const token = randomToken();
  await client.insert(OidcRefreshToken).values({
    tokenHash: hashToken(token),
    familyId: params.familyId ?? crypto.randomUUID(),
    appUserId: params.appUserId,
    clientId: params.clientId,
    scope: params.scope,
    authTime: new Date(params.authTime * 1000),
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
  });
  return token;
}

/**
 * Holds a refresh-token family's lock until the transaction ends. Everything
 * that reads a family to change it takes this first, so two requests on one
 * family run one after the other: neither waits on rows the other holds, and
 * the second reads what the first committed.
 */
export async function lockFamily(familyId: string, tx: TransactionClient) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${familyId}, 0))`,
  );
}

async function revokeFamily(familyId: string, tx: TransactionClient) {
  await lockFamily(familyId, tx);
  await tx
    .update(OidcRefreshToken)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(OidcRefreshToken.familyId, familyId),
        isNull(OidcRefreshToken.revokedAt),
      ),
    );
}

/**
 * Revoke a refresh token's whole family (RFC 7009 revocation). Unknown tokens
 * and tokens issued to another client are ignored: the endpoint answers the
 * same either way, so it reveals nothing about which tokens exist.
 */
export async function revokeRefreshToken(
  rawToken: string,
  clientId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ familyId: OidcRefreshToken.familyId })
      .from(OidcRefreshToken)
      .where(
        and(
          eq(OidcRefreshToken.tokenHash, hashToken(rawToken)),
          eq(OidcRefreshToken.clientId, clientId),
        ),
      );
    if (row) await revokeFamily(row.familyId, tx);
  });
}

// How long the token just rotated away stays usable, so a client whose refresh
// response was lost (network drop, a suspended extension worker) can retry
// with the token it still holds. Okta's default; the OAuth security BCP
// (RFC 9700) requires reuse detection but sets no window.
export const REFRESH_REUSE_GRACE_MS = 30_000;

export type RefreshRotation =
  | { ok: true; appUserId: string; scope: string; authTime: number }
  | { ok: false; reason: 'invalid' | 'reuse' };

// Whether the user may still sign in: exists, not banned, not deleted.
async function isActiveUser(
  appUserId: string,
  tx: TransactionClient,
): Promise<boolean> {
  const active = await tx.$count(
    AppUser,
    and(
      eq(AppUser.id, appUserId),
      isNull(AppUser.bannedAt),
      isNull(AppUser.deletedAt),
    ),
  );
  return active > 0;
}

/**
 * For a retried rotation: the presented token's successor, if it is the
 * family's only live newer token. Under the family lock a successor that was
 * used has a live successor of its own, so standing alone means unused.
 */
async function unusedSuccessor(
  row: typeof OidcRefreshToken.$inferSelect,
  tx: TransactionClient,
): Promise<string | null> {
  const newer = await tx
    .select({ id: OidcRefreshToken.id })
    .from(OidcRefreshToken)
    .where(
      and(
        eq(OidcRefreshToken.familyId, row.familyId),
        gt(OidcRefreshToken.createdAt, row.createdAt),
        // Successors an earlier retry already replaced don't count.
        isNull(OidcRefreshToken.revokedAt),
      ),
    );
  return newer.length === 1 ? newer[0]!.id : null;
}

// Rotate a refresh token: validate, mark the presented token rotated, and return
// the context needed to mint a successor in the same family. Presenting an
// already-rotated/revoked token is treated as theft and revokes the whole
// family, as is presenting one for a banned or deleted user.
export async function rotateRefreshToken(
  rawToken: string,
  clientId: string,
): Promise<{ rotation: RefreshRotation; newRefreshToken?: string }> {
  // Hold the family's lock for the whole rotation so reuse detection and
  // successor minting can't interleave: two concurrent requests in one family
  // would otherwise let the loser revoke the family *before* the winner
  // inserts its successor, leaving a live successor in a family that should
  // be dead, or deadlock on each other's rows.
  return db.transaction(async (tx) => {
    const tokenHash = hashToken(rawToken);
    const [owned] = await tx
      .select({ familyId: OidcRefreshToken.familyId })
      .from(OidcRefreshToken)
      .where(
        and(
          eq(OidcRefreshToken.tokenHash, tokenHash),
          eq(OidcRefreshToken.clientId, clientId),
        ),
      );
    if (!owned) return { rotation: { ok: false, reason: 'invalid' } };
    await lockFamily(owned.familyId, tx);
    // Read again under the lock. Tokens are never deleted (users are only
    // soft-deleted), so the row is still there.
    const row = (
      await tx
        .select()
        .from(OidcRefreshToken)
        .where(eq(OidcRefreshToken.tokenHash, tokenHash))
    )[0]!;

    // Already rotated/revoked → presumed token theft; kill the whole family.
    // With the lock held, a concurrent winner has already committed (including
    // its successor), so revokeFamily here also revokes that successor.
    //
    // One exception: a retry of a rotation whose response the client never
    // got. That is the token rotated within the grace window whose successor
    // nobody has used yet; the successor is revoked and replaced, so only one
    // live token remains. A successor that was used means two parties hold
    // the family, which is the theft case.
    if (row.revokedAt || row.rotatedAt) {
      // A revoked token's family is revoked whole, so it finds no successor.
      const successor =
        row.rotatedAt &&
        Date.now() - row.rotatedAt.getTime() <= REFRESH_REUSE_GRACE_MS
          ? await unusedSuccessor(row, tx)
          : null;
      if (!successor) {
        await revokeFamily(row.familyId, tx);
        return { rotation: { ok: false, reason: 'reuse' } };
      }
      // A retry of a token that has expired since it was rotated can't be
      // honored; refuse it without touching the successor, which stays the
      // family's live token.
      if (row.expiresAt <= new Date()) {
        return { rotation: { ok: false, reason: 'invalid' } };
      }
      await tx
        .update(OidcRefreshToken)
        .set({ revokedAt: new Date() })
        .where(eq(OidcRefreshToken.id, successor));
    }

    if (row.expiresAt <= new Date()) {
      return { rotation: { ok: false, reason: 'invalid' } };
    }

    // A ban or deletion ends every refresh-token family the user holds: login
    // already refuses them, so refresh must not keep minting tokens either.
    if (!(await isActiveUser(row.appUserId, tx))) {
      await revokeFamily(row.familyId, tx);
      return { rotation: { ok: false, reason: 'invalid' } };
    }

    // We hold the row lock, so this claim can't race another rotation. (On a
    // retry it is already set; keep the first time, so the grace window
    // doesn't slide.)
    if (!row.rotatedAt) {
      await tx
        .update(OidcRefreshToken)
        .set({ rotatedAt: new Date() })
        .where(eq(OidcRefreshToken.id, row.id));
    }

    const authTime = Math.floor(row.authTime.getTime() / 1000);
    const newRefreshToken = await mintRefreshToken(
      {
        appUserId: row.appUserId,
        clientId,
        scope: row.scope,
        authTime,
        familyId: row.familyId,
      },
      tx,
    );

    return {
      rotation: {
        ok: true,
        appUserId: row.appUserId,
        scope: row.scope,
        authTime,
      },
      newRefreshToken,
    };
  });
}

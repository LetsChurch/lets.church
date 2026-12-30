/**
 * Authentication for the public API (`/api/v1`, docs/api.md): one
 * `Authorization: Bearer` header carrying either
 *
 * - an API key (`lc_…`, util/api-key.ts) for scripts and integrations, or
 * - an OAuth access token from our OIDC provider (util/oidc) for first-party
 *   native apps, whose `scope` claim carries the API scopes it was granted.
 *
 * Both resolve to an `ApiAuth`: the owner, the scopes, and (keys only) the
 * channels the credential is limited to. Nothing here reads the `lc-session`
 * cookie, so a browser can't be made to send a credential and these endpoints
 * have no CSRF surface.
 */
import { AppUser, db } from '@letschurch/db';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';

import type { Context } from '@/trpc/context';
import {
  findApiKeyPrincipal,
  isApiKeyShaped,
  touchApiKey,
} from '@/util/api-key';
import logger from '@/util/logger';
import { verifyAccessToken } from '@/util/oidc/tokens';
import {
  consumeTokenBucketWithFallback,
  rateLimitIdentifier,
} from '@/util/rate-limit';
import { clientNetwork, getClientIpAddress } from '@/util/request-ip';

import { apiScopesFromOAuthScope, isApiScope, type ApiScope } from './scopes';

const moduleLogger = logger.child({ module: 'api/auth' });

// Failed authentications per client IP: a burst of 20, refilling one every 30
// seconds. Only failures are charged, so a working credential is never
// blocked by someone else's bad requests from the same network. Credentials
// are 256 random bits or signed JWTs, so this isn't what stops guessing; it
// slows a misconfigured client hammering with a dead key. Every well-formed
// credential is still looked up (one indexed query, the same cost as the
// session lookup on any cookie-bearing web request).
const FAILED_AUTH_BUCKET = { capacity: 20, refillTokensPerSecond: 1 / 30 };

// Requests per credential: a burst of 120, refilling two per second. Enough
// to poll several uploads' status while still stopping a runaway client.
// Creating uploads has its own, stricter per-user limit in the procedures.
const CREDENTIAL_BUCKET = { capacity: 120, refillTokensPerSecond: 2 };

// A date far enough ahead to stand in for "never" on the synthetic session.
const NO_EXPIRY = new Date(8_640_000_000_000_000);

// `header.payload.signature`, base64url. Shape only; the signature is checked
// by `verifyAccessToken`.
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const JWT_MAX_LENGTH = 4096;

type ApiUser = {
  id: string;
  statementOfTheologyAcceptedAt: Date | null;
  termsAcceptedAt: Date | null;
};

export type ApiAuth = {
  kind: 'api-key' | 'oauth';
  /** Stable id of the credential, for rate limits and logs. */
  credentialId: string;
  appUser: ApiUser;
  scopes: ReadonlySet<ApiScope>;
  /** Channels the credential may act in; null = all its owner can use. */
  channelIds: ReadonlySet<string> | null;
  createdAt: Date;
  expiresAt: Date | null;
};

/** The token from `Authorization: Bearer <token>`, or null. */
export function readBearerToken(headers: Headers): string | null {
  const header = headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer +(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function unauthorized(message: string) {
  return new TRPCError({ code: 'UNAUTHORIZED', message });
}

function rateLimited(resHeaders: Headers, retryAfterSeconds: number) {
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
  resHeaders.set('Retry-After', String(seconds));
  return new TRPCError({
    code: 'TOO_MANY_REQUESTS',
    message: `Too many requests. Try again in ${seconds} seconds.`,
  });
}

async function authenticateApiKey(token: string): Promise<ApiAuth | null> {
  const principal = await findApiKeyPrincipal(token);
  if (!principal) return null;

  // Informational only; a failed write must not fail the request.
  try {
    await touchApiKey(principal);
  } catch (err) {
    moduleLogger.warn(
      {
        err: err instanceof Error ? err : new Error(String(err)),
        context: { apiKeyId: principal.keyId },
      },
      'Failed to record API key use',
    );
  }

  return {
    kind: 'api-key',
    credentialId: `key:${principal.keyId}`,
    appUser: principal.appUser,
    // Unknown strings (a scope retired from the catalog) grant nothing.
    scopes: new Set(principal.scopes.filter(isApiScope)),
    channelIds: principal.channelIds ? new Set(principal.channelIds) : null,
    createdAt: principal.createdAt,
    expiresAt: principal.expiresAt,
  };
}

async function authenticateAccessToken(token: string): Promise<ApiAuth | null> {
  if (token.length > JWT_MAX_LENGTH || !JWT_SHAPE.test(token)) return null;

  const verified = await verifyAccessToken(token);
  if (!verified) return null;

  const scopes = apiScopesFromOAuthScope(verified.scope);
  // A token minted for sign-in only (openid/profile/email) can't call the API.
  if (scopes.length === 0) return null;

  // Read the owner fresh, like `getSession`: a ban or deletion takes effect on
  // the token's next request, not at its expiry.
  const appUser = await db.query.AppUser.findFirst({
    columns: {
      id: true,
      bannedAt: true,
      deletedAt: true,
      statementOfTheologyAcceptedAt: true,
      termsAcceptedAt: true,
    },
    where: eq(AppUser.id, verified.sub),
  });
  if (!appUser || appUser.bannedAt || appUser.deletedAt) return null;

  return {
    kind: 'oauth',
    credentialId: `oauth:${verified.clientId}:${appUser.id}`,
    appUser,
    scopes: new Set(scopes),
    channelIds: null,
    createdAt: new Date(verified.issuedAt * 1000),
    expiresAt: new Date(verified.expiresAt * 1000),
  };
}

/**
 * Resolve the request's bearer credential, or throw UNAUTHORIZED /
 * TOO_MANY_REQUESTS. Applies the failed-authentication and per-credential
 * rate limits; `Retry-After` goes on `resHeaders`.
 */
export async function authenticateApiRequest(
  request: Request,
  resHeaders: Headers,
): Promise<ApiAuth> {
  const token = readBearerToken(request.headers);

  const auth = !token
    ? null
    : isApiKeyShaped(token)
      ? await authenticateApiKey(token)
      : await authenticateAccessToken(token);

  if (!auth) {
    const clientIp = getClientIpAddress(request.headers);
    if (clientIp) {
      const failures = await consumeTokenBucketWithFallback({
        key: `api-auth-failure:ip:${rateLimitIdentifier(clientNetwork(clientIp))}`,
        cost: 1,
        ...FAILED_AUTH_BUCKET,
      });
      if (!failures.allowed) {
        throw rateLimited(resHeaders, failures.retryAfterSeconds);
      }
    }
    resHeaders.set('WWW-Authenticate', 'Bearer realm="lets.church"');
    throw unauthorized(
      token
        ? 'The credential is not valid. It may have been revoked or expired.'
        : 'Send your API key or access token in the Authorization header: "Authorization: Bearer <token>".',
    );
  }

  const limit = await consumeTokenBucketWithFallback({
    key: `api:credential:${auth.credentialId}`,
    cost: 1,
    ...CREDENTIAL_BUCKET,
  });
  if (!limit.allowed) {
    throw rateLimited(resHeaders, limit.retryAfterSeconds);
  }

  return auth;
}

/**
 * The tRPC context for an authenticated API request.
 *
 * The session is synthetic: it carries the owner's id and agreement state, so
 * the dashboard procedures the API calls authorize the request exactly as
 * they would for the owner. Site-admin reach is deliberately not carried
 * over: `isSiteAdmin` is false and the role is `USER` whatever the owner's
 * role, so a leaked credential can't moderate or administer. The incoming
 * `Authorization` and `Cookie` headers are dropped from `req` so nothing
 * downstream can log or reuse them.
 */
export function buildApiContext(
  request: Request,
  resHeaders: Headers,
  auth: ApiAuth,
): Context {
  const headers = new Headers(request.headers);
  headers.delete('authorization');
  headers.delete('cookie');

  return {
    session: {
      id: auth.credentialId,
      appUserId: auth.appUser.id,
      createdAt: auth.createdAt,
      // A credential never counts as a fresh sign-in, so it can't make
      // changes that ask the user to confirm it's them.
      authenticatedAt: new Date(0),
      updatedAt: auth.createdAt,
      expiresAt: auth.expiresAt ?? NO_EXPIRY,
      deletedAt: null,
      appUser: {
        ...auth.appUser,
        bannedAt: null,
        deletedAt: null,
        role: 'USER',
      },
    },
    req: new Request(request.url, { method: request.method, headers }),
    resHeaders,
    isSiteAdmin: false,
    rateLimitSubject: null,
    // Bodies can carry descriptions and presigned handles; API requests log
    // method and path only (docs/security.md).
    omitProcedureInputFromLogs: true,
    apiAuth: auth,
  };
}

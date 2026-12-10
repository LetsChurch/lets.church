/**
 * Sign-in to Let's Church for the public API: OAuth 2.0 authorization code
 * with PKCE against lets.church's OIDC provider (client
 * `lets.church-mirror`), run through `identity.launchWebAuthFlow`.
 *
 * - Connecting opens lets.church's authorize page in a browser-managed window.
 *   A user already signed in on the site comes straight back (first-party
 *   clients have implicit consent); anyone else signs in first.
 * - The refresh token (rotating, four weeks) is kept in `storage.local`; the
 *   access token (ten minutes) next to it. Nothing here touches the site's
 *   session cookie.
 * - Refreshing rotates the refresh token, and presenting an old one revokes
 *   the whole family. Every extension context (background, queue page,
 *   popup) can call the API, so refreshes are serialized with a Web Lock and
 *   each one re-reads storage first; whoever refreshed second just uses the
 *   result.
 *
 * `connect` must run in the background: a popup closes when the sign-in
 * window takes focus, which would drop the flow.
 */
import { browser } from 'wxt/browser';

import { LC_URL } from './config';

export const OIDC_CLIENT_ID = 'lets.church-mirror';
const SCOPE = 'openid offline_access account:read uploads:read uploads:write';
const STORAGE_KEY = 'lc:auth';
const REFRESH_LOCK = 'lc:auth-refresh';
// Refresh a little early so a token can't expire in flight.
const EXPIRY_MARGIN_MS = 60_000;

type StoredAuth = {
  refreshToken: string;
  accessToken: string;
  /** Epoch ms. */
  accessTokenExpiresAt: number;
};

type TokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
};

export class NotSignedInError extends Error {
  override name = 'NotSignedInError';
  constructor(
    message = "Connect the extension to your Let's Church account first.",
  ) {
    super(message);
  }
}

/** The redirect URI the browser uses for this extension's sign-in flow. */
export function redirectUrl(): string {
  return browser.identity.getRedirectURL();
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function randomString(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** An RFC 7636 verifier and its S256 challenge. */
export async function createPkcePair() {
  const verifier = randomString(32);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

async function readStored(): Promise<StoredAuth | null> {
  const stored = await browser.storage.local.get(STORAGE_KEY);
  return (stored[STORAGE_KEY] as StoredAuth | undefined) ?? null;
}

async function writeStored(auth: StoredAuth | null) {
  if (auth) {
    await browser.storage.local.set({ [STORAGE_KEY]: auth });
  } else {
    await browser.storage.local.remove(STORAGE_KEY);
  }
}

async function requestTokens(
  params: Record<string, string>,
): Promise<StoredAuth> {
  const res = await fetch(`${LC_URL}/oidc/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: OIDC_CLIENT_ID, ...params }),
  });
  if (res.status === 400 || res.status === 401) {
    // invalid_grant: revoked, expired, reused, or the account was signed out
    // everywhere (password reset, ban). Only a new sign-in helps.
    throw new NotSignedInError(
      "Your Let's Church connection has ended. Connect again to continue.",
    );
  }
  if (!res.ok) {
    throw new Error(`Let's Church sign-in failed (${res.status}).`);
  }
  const body = (await res.json()) as TokenResponse;
  if (!body.refresh_token) {
    throw new Error("Let's Church didn't grant offline access.");
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    accessTokenExpiresAt: Date.now() + body.expires_in * 1000,
  };
}

/**
 * Sign in through lets.church and keep the tokens. `interactive: false` only
 * succeeds for a user already signed in on the site.
 */
export async function connect({ interactive = true } = {}): Promise<void> {
  const { verifier, challenge } = await createPkcePair();
  const state = randomString(16);
  const redirectUri = redirectUrl();

  const authorize = new URL(`${LC_URL}/oidc/authorize`);
  authorize.search = new URLSearchParams({
    client_id: OIDC_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    ...(interactive ? {} : { prompt: 'none' }),
  }).toString();

  const returned = await browser.identity.launchWebAuthFlow({
    url: authorize.toString(),
    interactive,
  });
  if (!returned) {
    throw new Error('Sign-in was cancelled.');
  }

  const result = new URL(returned);
  if (result.searchParams.get('state') !== state) {
    throw new Error('Sign-in failed: the response did not match the request.');
  }
  const error = result.searchParams.get('error');
  if (error) {
    throw new NotSignedInError(
      error === 'login_required'
        ? "Sign in to Let's Church to connect."
        : `Sign-in failed: ${result.searchParams.get('error_description') ?? error}`,
    );
  }
  const code = result.searchParams.get('code');
  if (!code) {
    throw new Error('Sign-in failed: no authorization code came back.');
  }

  const tokens = await requestTokens({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  // Under the refresh lock, so a refresh already in flight (which may fail
  // and clear storage, or succeed and write its tokens) finishes first and
  // can't overwrite these.
  await navigator.locks.request(REFRESH_LOCK, () => writeStored(tokens));
}

/**
 * Forget the tokens, then revoke the grant on the server (RFC 7009), so a
 * refresh token copied out of storage stops working too. Clearing happens
 * under the refresh lock, so an in-flight refresh can't write its tokens back
 * afterwards. Revoking is best effort: offline, the local tokens are still
 * gone and the grant lapses when its refresh token expires.
 */
export async function disconnect(): Promise<void> {
  const previous = await navigator.locks.request(REFRESH_LOCK, async () => {
    const stored = await readStored();
    await writeStored(null);
    return stored;
  });
  if (!previous) {
    return;
  }
  try {
    await fetch(`${LC_URL}/oidc/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: previous.refreshToken,
        token_type_hint: 'refresh_token',
        client_id: OIDC_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Disconnected locally either way.
  }
}

export async function isConnected(): Promise<boolean> {
  return (await readStored()) !== null;
}

function fresh(auth: StoredAuth) {
  return auth.accessTokenExpiresAt - EXPIRY_MARGIN_MS > Date.now();
}

/**
 * A current access token, refreshing it if needed. `force` refreshes even a
 * token that looks current (after the API rejected it). Throws
 * `NotSignedInError` when not connected or the connection has ended.
 */
export async function getAccessToken({ force = false } = {}): Promise<string> {
  const current = await readStored();
  if (!current) {
    throw new NotSignedInError();
  }
  if (!force && fresh(current)) {
    return current.accessToken;
  }

  return navigator.locks.request(REFRESH_LOCK, async () => {
    // Another context may have refreshed while we waited for the lock.
    const latest = await readStored();
    if (!latest) {
      throw new NotSignedInError();
    }
    if (latest.refreshToken !== current.refreshToken && fresh(latest)) {
      return latest.accessToken;
    }
    if (!force && fresh(latest)) {
      return latest.accessToken;
    }
    try {
      const refreshed = await requestTokens({
        grant_type: 'refresh_token',
        refresh_token: latest.refreshToken,
      });
      await writeStored(refreshed);
      return refreshed.accessToken;
    } catch (err) {
      if (err instanceof NotSignedInError) {
        // Clear only the connection that failed (belt and braces: connect
        // writes under this lock too).
        const now = await readStored();
        if (now?.refreshToken === latest.refreshToken) {
          await writeStored(null);
        }
      }
      throw err;
    }
  });
}

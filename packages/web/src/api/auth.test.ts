import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiKeyPrincipal } from '@/util/api-key';
import type { TokenBucketOptions } from '@/util/cache';

import {
  authenticateApiRequest,
  buildApiContext,
  readBearerToken,
  type ApiAuth,
} from './auth';

const mocks = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  return {
    consume: vi.fn(),
    findApiKeyPrincipal: vi.fn(),
    touchApiKey: vi.fn(),
    verifyAccessToken: vi.fn(),
    findUser: vi.fn(),
  };
});

vi.mock('@letschurch/db', () => ({
  AppUser: { id: 'id' },
  db: { query: { AppUser: { findFirst: mocks.findUser } } },
}));
vi.mock('@/util/api-key', () => ({
  findApiKeyPrincipal: mocks.findApiKeyPrincipal,
  touchApiKey: mocks.touchApiKey,
  isApiKeyShaped: (token: string) => /^lc_[A-Za-z0-9_-]{43}$/.test(token),
}));
vi.mock('@/util/oidc/tokens', () => ({
  verifyAccessToken: mocks.verifyAccessToken,
}));
vi.mock('@/util/rate-limit', () => ({
  consumeTokenBucketWithFallback: mocks.consume,
  rateLimitIdentifier: (value: string) => `hashed(${value.length})`,
}));
vi.mock('@/util/logger', () => ({
  default: { child: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }) },
}));

const KEY = `lc_${'a'.repeat(43)}`;
const JWT = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
const IP = '198.51.100.4';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CHANNEL_ID = '33333333-3333-4333-8333-333333333333';
const agreedAt = new Date('2026-01-01T00:00:00.000Z');

const principal: ApiKeyPrincipal = {
  keyId: '11111111-1111-4111-8111-111111111111',
  createdAt: agreedAt,
  expiresAt: null,
  lastUsedAt: null,
  scopes: ['uploads:read', 'uploads:write', 'retired:scope'],
  channelIds: [CHANNEL_ID],
  appUser: {
    id: USER_ID,
    bannedAt: null,
    deletedAt: null,
    statementOfTheologyAcceptedAt: agreedAt,
    termsAcceptedAt: agreedAt,
  },
};

function request(authorization?: string) {
  return new Request('https://lets.church/api/v1/me', {
    headers: {
      'x-real-ip': IP,
      cookie: 'lc-session=secret',
      ...(authorization ? { authorization } : {}),
    },
  });
}

/** The buckets consumed, by key prefix. */
function buckets() {
  return mocks.consume.mock.calls.map(([options]) =>
    (options as TokenBucketOptions).key.split(':').slice(0, 2).join(':'),
  );
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof TRPCError)) throw new Error('expected a TRPCError');
  return error;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.consume.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  mocks.findApiKeyPrincipal.mockResolvedValue(null);
  mocks.verifyAccessToken.mockResolvedValue(null);
  mocks.findUser.mockResolvedValue(undefined);
});

describe('readBearerToken', () => {
  it.each([
    ['Bearer abc', 'abc'],
    ['bearer   abc', 'abc'],
    ['  Bearer abc  ', 'abc'],
    ['Basic abc', null],
    ['Bearer', null],
    ['Bearer a b', null],
  ])('%j → %j', (header, expected) => {
    expect(readBearerToken(new Headers({ authorization: header }))).toBe(
      expected,
    );
  });
});

describe('authenticateApiRequest with an API key', () => {
  it('resolves the key, keeping known scopes and the channel list', async () => {
    mocks.findApiKeyPrincipal.mockResolvedValue(principal);
    const auth = await authenticateApiRequest(
      request(`Bearer ${KEY}`),
      new Headers(),
    );

    expect(auth).toMatchObject({
      kind: 'api-key',
      credentialId: `key:${principal.keyId}`,
      appUser: { id: USER_ID },
    });
    expect([...auth.scopes]).toEqual(['uploads:read', 'uploads:write']);
    expect([...(auth.channelIds ?? [])]).toEqual([CHANNEL_ID]);
    expect(mocks.touchApiKey).toHaveBeenCalledWith(principal);
    // A working key charges its own bucket, never the failure bucket.
    expect(buckets()).toEqual(['api:credential']);
  });

  it('still authenticates when recording last use fails', async () => {
    mocks.findApiKeyPrincipal.mockResolvedValue(principal);
    mocks.touchApiKey.mockRejectedValue(new Error('db down'));
    await expect(
      authenticateApiRequest(request(`Bearer ${KEY}`), new Headers()),
    ).resolves.toMatchObject({ kind: 'api-key' });
  });

  it('rejects an unknown key and charges the failure bucket', async () => {
    const headers = new Headers();
    const error = await rejection(
      authenticateApiRequest(request(`Bearer ${KEY}`), headers),
    );
    expect(error.code).toBe('UNAUTHORIZED');
    expect(headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
    expect(buckets()).toEqual(['api-auth-failure:ip']);
  });

  it('counts failures from an IPv6 client by its /64', async () => {
    const failed = request(`Bearer ${KEY}`);
    failed.headers.set('x-real-ip', '2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    await rejection(authenticateApiRequest(failed, new Headers()));
    expect(mocks.consume.mock.calls[0]?.[0].key).toBe(
      `api-auth-failure:ip:hashed(${'2001:db8:1:2::/64'.length})`,
    );
  });

  it('answers 429 with Retry-After once failures are exhausted', async () => {
    mocks.consume.mockResolvedValue({
      allowed: false,
      retryAfterSeconds: 12.2,
    });
    const headers = new Headers();
    const error = await rejection(
      authenticateApiRequest(request(`Bearer ${KEY}`), headers),
    );
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(headers.get('Retry-After')).toBe('13');
  });

  it('answers 429 when the credential itself is over its limit', async () => {
    mocks.findApiKeyPrincipal.mockResolvedValue(principal);
    mocks.consume.mockResolvedValue({ allowed: false, retryAfterSeconds: 1 });
    const error = await rejection(
      authenticateApiRequest(request(`Bearer ${KEY}`), new Headers()),
    );
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(buckets()).toEqual(['api:credential']);
  });

  it('asks for a credential when none is sent', async () => {
    const error = await rejection(
      authenticateApiRequest(request(), new Headers()),
    );
    expect(error.code).toBe('UNAUTHORIZED');
    expect(error.message).toMatch(/Authorization: Bearer/);
    expect(mocks.findApiKeyPrincipal).not.toHaveBeenCalled();
  });

  it('ignores the session cookie', async () => {
    await rejection(authenticateApiRequest(request(), new Headers()));
    expect(mocks.findApiKeyPrincipal).not.toHaveBeenCalled();
    expect(mocks.verifyAccessToken).not.toHaveBeenCalled();
  });
});

describe('authenticateApiRequest with an access token', () => {
  const verified = {
    sub: USER_ID,
    clientId: 'ios',
    scope: 'openid profile uploads:write series:read',
    issuedAt: 1_800_000_000,
    expiresAt: 1_800_003_600,
  };
  const user = { ...principal.appUser };

  it('resolves the token to its API scopes, with no channel limit', async () => {
    mocks.verifyAccessToken.mockResolvedValue(verified);
    mocks.findUser.mockResolvedValue(user);
    const auth = await authenticateApiRequest(
      request(`Bearer ${JWT}`),
      new Headers(),
    );
    expect(auth).toMatchObject({
      kind: 'oauth',
      credentialId: `oauth:ios:${USER_ID}`,
      channelIds: null,
      expiresAt: new Date(verified.expiresAt * 1000),
    });
    expect([...auth.scopes].sort()).toEqual(['series:read', 'uploads:write']);
  });

  it('rejects a sign-in-only token', async () => {
    mocks.verifyAccessToken.mockResolvedValue({
      ...verified,
      scope: 'openid profile email',
    });
    mocks.findUser.mockResolvedValue(user);
    const error = await rejection(
      authenticateApiRequest(request(`Bearer ${JWT}`), new Headers()),
    );
    expect(error.code).toBe('UNAUTHORIZED');
    expect(buckets()).toEqual(['api-auth-failure:ip']);
  });

  it.each([
    ['banned', { bannedAt: new Date() }],
    ['deleted', { deletedAt: new Date() }],
  ])('rejects a token whose owner is %s', async (_label, change) => {
    mocks.verifyAccessToken.mockResolvedValue(verified);
    mocks.findUser.mockResolvedValue({ ...user, ...change });
    const error = await rejection(
      authenticateApiRequest(request(`Bearer ${JWT}`), new Headers()),
    );
    expect(error.code).toBe('UNAUTHORIZED');
  });

  it('does not try to verify something that is not a JWT', async () => {
    await rejection(
      authenticateApiRequest(request('Bearer not-a-token'), new Headers()),
    );
    expect(mocks.verifyAccessToken).not.toHaveBeenCalled();
  });
});

describe('buildApiContext', () => {
  const auth: ApiAuth = {
    kind: 'api-key',
    credentialId: 'key:k',
    appUser: {
      id: USER_ID,
      statementOfTheologyAcceptedAt: agreedAt,
      termsAcceptedAt: agreedAt,
    },
    scopes: new Set(['uploads:read']),
    channelIds: null,
    createdAt: agreedAt,
    expiresAt: null,
  };

  it('acts as a plain user, never an admin, and keeps no credentials', () => {
    const resHeaders = new Headers();
    const ctx = buildApiContext(request(`Bearer ${KEY}`), resHeaders, auth);

    expect(ctx.isSiteAdmin).toBe(false);
    expect(ctx.session?.appUser.role).toBe('USER');
    expect(ctx.session?.appUserId).toBe(USER_ID);
    expect(ctx.omitProcedureInputFromLogs).toBe(true);
    expect(ctx.apiAuth).toBe(auth);
    expect(ctx.resHeaders).toBe(resHeaders);
    expect(ctx.req.headers.get('authorization')).toBeNull();
    expect(ctx.req.headers.get('cookie')).toBeNull();
    expect(ctx.req.headers.get('x-real-ip')).toBe(IP);
  });
});

import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  launchWebAuthFlow: vi.fn(),
}));

vi.mock('wxt/browser', () => ({
  browser: {
    identity: {
      getRedirectURL: () => 'https://ext-id.chromiumapp.org/',
      launchWebAuthFlow: mocks.launchWebAuthFlow,
    },
    storage: {
      local: {
        get: async (key: string) =>
          mocks.store.has(key) ? { [key]: mocks.store.get(key) } : {},
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) {
            mocks.store.set(key, value);
          }
        },
        remove: async (key: string) => {
          mocks.store.delete(key);
        },
      },
    },
  },
}));

const {
  connect,
  createPkcePair,
  disconnect,
  getAccessToken,
  isConnected,
  NotSignedInError,
  OIDC_CLIENT_ID,
} = await import('./auth');

// A Web Lock stand-in: callbacks for one name run one at a time.
const lockTails = new Map<string, Promise<unknown>>();
function request<T>(name: string, callback: () => Promise<T>): Promise<T> {
  const previous = lockTails.get(name) ?? Promise.resolve();
  const run = previous.then(callback, callback);
  lockTails.set(
    name,
    run.catch(() => undefined),
  );
  return run;
}

function tokenResponse(n: number) {
  return new Response(
    JSON.stringify({
      access_token: `access-${n}`,
      refresh_token: `refresh-${n}`,
      expires_in: 600,
      token_type: 'Bearer',
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}

const fetchMock = vi.fn();

beforeEach(() => {
  mocks.store.clear();
  lockTails.clear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('navigator', { locks: { request } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function storeTokens(expiresInMs: number, n = 0) {
  mocks.store.set('lc:auth', {
    accessToken: `access-${n}`,
    refreshToken: `refresh-${n}`,
    accessTokenExpiresAt: Date.now() + expiresInMs,
  });
}

describe('createPkcePair', () => {
  test('the challenge is the base64url SHA-256 of the verifier', async () => {
    const { verifier, challenge } = await createPkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(
      createHash('sha256').update(verifier).digest('base64url'),
    );
  });
});

describe('connect', () => {
  test('runs the PKCE code flow and keeps the tokens', async () => {
    mocks.launchWebAuthFlow.mockImplementation(async ({ url }) => {
      const authorize = new URL(url);
      expect(authorize.pathname).toBe('/oidc/authorize');
      expect(authorize.searchParams.get('client_id')).toBe(OIDC_CLIENT_ID);
      expect(authorize.searchParams.get('redirect_uri')).toBe(
        'https://ext-id.chromiumapp.org/',
      );
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorize.searchParams.get('scope')).toContain('offline_access');
      return `https://ext-id.chromiumapp.org/?code=the-code&state=${authorize.searchParams.get('state')}`;
    });
    fetchMock.mockResolvedValueOnce(tokenResponse(1));

    await connect();

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/oidc\/token$/);
    const form = new URLSearchParams(String(init.body));
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('the-code');
    expect(form.get('client_id')).toBe(OIDC_CLIENT_ID);
    expect(form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await isConnected()).toBe(true);
    expect(await getAccessToken()).toBe('access-1');
  });

  test('rejects a response for a different request', async () => {
    mocks.launchWebAuthFlow.mockResolvedValue(
      'https://ext-id.chromiumapp.org/?code=c&state=someone-else',
    );
    await expect(connect()).rejects.toThrow(/did not match/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await isConnected()).toBe(false);
  });

  test('reports an authorize error', async () => {
    mocks.launchWebAuthFlow.mockImplementation(async ({ url }) => {
      const state = new URL(url).searchParams.get('state');
      return `https://ext-id.chromiumapp.org/?error=login_required&state=${state}`;
    });
    await expect(connect({ interactive: false })).rejects.toBeInstanceOf(
      NotSignedInError,
    );
  });
});

describe('getAccessToken', () => {
  test('needs a connection', async () => {
    await expect(getAccessToken()).rejects.toBeInstanceOf(NotSignedInError);
  });

  test('uses a current token without a request', async () => {
    storeTokens(5 * 60_000);
    expect(await getAccessToken()).toBe('access-0');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('concurrent callers share one refresh (rotation-safe)', async () => {
    storeTokens(-1000);
    fetchMock.mockImplementation(async () => tokenResponse(1));

    const tokens = await Promise.all([
      getAccessToken(),
      getAccessToken(),
      getAccessToken(),
    ]);

    expect(tokens).toEqual(['access-1', 'access-1', 'access-1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const form = new URLSearchParams(String(fetchMock.mock.calls[0]![1].body));
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('refresh-0');
    expect(mocks.store.get('lc:auth')).toMatchObject({
      refreshToken: 'refresh-1',
    });
  });

  test('force refreshes a token that still looks current', async () => {
    storeTokens(5 * 60_000);
    fetchMock.mockResolvedValueOnce(tokenResponse(2));
    expect(await getAccessToken({ force: true })).toBe('access-2');
  });

  test('a rejected refresh ends the connection', async () => {
    storeTokens(-1000);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );
    await expect(getAccessToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect(await isConnected()).toBe(false);
  });

  test('a refresh failing during Connect keeps the new tokens', async () => {
    storeTokens(-1000);
    let failRefresh!: () => void;
    fetchMock.mockImplementation(async (_url, init) => {
      const form = new URLSearchParams(String(init.body));
      if (form.get('grant_type') === 'refresh_token') {
        await new Promise<void>((resolve) => {
          failRefresh = resolve;
        });
        return new Response('{"error":"invalid_grant"}', { status: 400 });
      }
      return tokenResponse(1);
    });
    mocks.launchWebAuthFlow.mockImplementation(async ({ url }) => {
      const state = new URL(url).searchParams.get('state');
      return `https://ext-id.chromiumapp.org/?code=c&state=${state}`;
    });

    const refresh = getAccessToken().catch((err: unknown) => err);
    await vi.waitFor(() => expect(failRefresh).toBeTypeOf('function'));
    const connecting = connect();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    failRefresh();

    expect(await refresh).toBeInstanceOf(NotSignedInError);
    await connecting;
    expect(mocks.store.get('lc:auth')).toMatchObject({
      refreshToken: 'refresh-1',
    });
  });

  test('a refresh finishing after Disconnect does not reconnect', async () => {
    storeTokens(-1000);
    let finishRefresh!: () => void;
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/oidc/revoke')) {
        return new Response(null, { status: 200 });
      }
      await new Promise<void>((resolve) => {
        finishRefresh = resolve;
      });
      return tokenResponse(1);
    });

    const refresh = getAccessToken();
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    const disconnecting = disconnect();
    finishRefresh();

    expect(await refresh).toBe('access-1');
    await disconnecting;
    expect(await isConnected()).toBe(false);
  });

  test('a server error keeps the connection for a later retry', async () => {
    storeTokens(-1000);
    fetchMock.mockResolvedValueOnce(new Response('down', { status: 503 }));
    await expect(getAccessToken()).rejects.toThrow(/503/);
    expect(await isConnected()).toBe(true);
  });
});

describe('disconnect', () => {
  test('forgets the tokens and revokes the refresh token', async () => {
    storeTokens(5 * 60_000, 3);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    await disconnect();

    expect(await isConnected()).toBe(false);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/oidc\/revoke$/);
    const form = new URLSearchParams(String(init.body));
    expect(form.get('token')).toBe('refresh-3');
    expect(form.get('token_type_hint')).toBe('refresh_token');
    expect(form.get('client_id')).toBe(OIDC_CLIENT_ID);
  });

  test('still disconnects when the revoke request fails', async () => {
    storeTokens(5 * 60_000);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await disconnect();

    expect(await isConnected()).toBe(false);
  });

  test('sends nothing when not connected', async () => {
    await disconnect();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

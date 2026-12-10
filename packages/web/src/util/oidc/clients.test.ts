import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  filterScope,
  isRegisteredPostLogoutRedirectUri,
  isRegisteredRedirectUri,
  type OidcClient,
} from './clients';

const client: OidcClient = {
  clientId: 'example-app',
  redirectUris: ['https://app.example.com/auth/callback'],
  postLogoutRedirectUris: ['https://app.example.com/'],
  allowedScopes: ['openid', 'profile', 'email', 'offline_access'],
  backchannelLogoutUri: null,
};

describe('isRegisteredRedirectUri', () => {
  test('accepts an exact match', () => {
    expect(
      isRegisteredRedirectUri(client, 'https://app.example.com/auth/callback'),
    ).toBe(true);
  });

  test('rejects a different path', () => {
    expect(
      isRegisteredRedirectUri(client, 'https://app.example.com/auth/callback2'),
    ).toBe(false);
  });

  test('rejects a trailing-slash variant (no normalization)', () => {
    expect(
      isRegisteredRedirectUri(client, 'https://app.example.com/auth/callback/'),
    ).toBe(false);
  });

  test('rejects an attacker-controlled host that prefixes the registered one', () => {
    expect(
      isRegisteredRedirectUri(
        client,
        'https://app.example.com.evil.test/auth/callback',
      ),
    ).toBe(false);
  });

  test('rejects an extra query string', () => {
    expect(
      isRegisteredRedirectUri(
        client,
        'https://app.example.com/auth/callback?x=1',
      ),
    ).toBe(false);
  });
});

describe('isRegisteredPostLogoutRedirectUri', () => {
  test('accepts an exact match', () => {
    expect(
      isRegisteredPostLogoutRedirectUri(client, 'https://app.example.com/'),
    ).toBe(true);
  });

  test('rejects an unregistered uri', () => {
    expect(
      isRegisteredPostLogoutRedirectUri(client, 'https://evil.test/'),
    ).toBe(false);
  });
});

describe('filterScope', () => {
  test('drops scopes the client is not allowed', () => {
    expect(filterScope(client, 'openid profile admin billing')).toBe(
      'openid profile',
    );
  });

  test('always includes openid even if not requested', () => {
    expect(filterScope(client, 'email')).toBe('openid email');
  });

  test('collapses to just openid when nothing else is allowed', () => {
    expect(filterScope(client, 'admin')).toBe('openid');
  });
});

describe('lets.church-mirror redirect URIs', () => {
  const ENV = 'OIDC_CLIENT_LETS_CHURCH_MIRROR_REDIRECT_URIS';
  const DEV_REDIRECT =
    'https://hnamoncpeecambbfkndpejjhlkbgooei.chromiumapp.org/';

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function mirrorRedirects(webUrl: string | undefined) {
    vi.stubEnv('WEB_URL', webUrl);
    vi.stubEnv(ENV, undefined);
    vi.resetModules();
    const { getClient } = await import('./clients');
    return getClient('lets.church-mirror')?.redirectUris;
  }

  test('uses the dev extension redirect on a local origin', async () => {
    expect(await mirrorRedirects('https://api-bridge.lc.localhost')).toEqual([
      DEV_REDIRECT,
    ]);
  });

  test('has no redirect URI elsewhere without the env override', async () => {
    expect(await mirrorRedirects('https://lets.church')).toEqual([]);
    expect(await mirrorRedirects(undefined)).toEqual([]);
  });

  test('takes the env override anywhere', async () => {
    vi.stubEnv(ENV, 'https://abc.chromiumapp.org/');
    vi.stubEnv('WEB_URL', 'https://lets.church');
    vi.resetModules();
    const { getClient } = await import('./clients');
    expect(getClient('lets.church-mirror')?.redirectUris).toEqual([
      'https://abc.chromiumapp.org/',
    ]);
  });
});

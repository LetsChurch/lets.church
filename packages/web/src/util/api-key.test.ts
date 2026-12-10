import { AppApiKey } from '@letschurch/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  findApiKeyPrincipal,
  generateApiKey,
  hashApiKey,
  isApiKeyShaped,
  revokeApiKeysForUser,
  touchApiKey,
  usableApiKeyFilter,
} from './api-key';

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  selectWhere: vi.fn(),
  selectLimit: vi.fn(),
  update: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
}));

vi.mock('@letschurch/db', async () => {
  // The real schema objects, without the connection-bearing package entry.
  const schema = await import('@letschurch/db/schema');
  return {
    ...schema,
    db: { select: mocks.select, update: mocks.update },
  };
});

const NOW = new Date('2026-06-01T12:00:00.000Z');
const KEY_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

function render(condition: SQL | undefined) {
  if (!condition) throw new Error('expected a condition');
  return new PgDialect().sqlToQuery(condition);
}

function row(appUser: Record<string, unknown> = {}) {
  return {
    keyId: KEY_ID,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: null,
    lastUsedAt: null,
    appUser: {
      id: USER_ID,
      bannedAt: null,
      deletedAt: null,
      statementOfTheologyAcceptedAt: NOW,
      termsAcceptedAt: NOW,
      ...appUser,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectLimit.mockResolvedValue([]);
  mocks.selectWhere.mockReturnValue({ limit: mocks.selectLimit });
  mocks.select.mockReturnValue({
    from: () => ({ innerJoin: () => ({ where: mocks.selectWhere }) }),
  });
  mocks.updateWhere.mockResolvedValue([]);
  mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });
  mocks.update.mockReturnValue({ set: mocks.updateSet });
});

describe('generateApiKey', () => {
  it('makes a prefixed random token and stores only its hash and prefix', () => {
    const key = generateApiKey();

    expect(key.token).toMatch(/^lc_[A-Za-z0-9_-]{43}$/);
    expect(isApiKeyShaped(key.token)).toBe(true);
    expect(key.tokenHash).toBe(hashApiKey(key.token));
    expect(key.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(key.tokenHash).not.toContain(key.token);
    expect(key.tokenPrefix).toBe(key.token.slice(0, 8));
    // The prefix reveals 5 of the 43 random characters.
    expect(key.tokenPrefix).toHaveLength(8);
  });

  it('never repeats', () => {
    const tokens = new Set(
      Array.from({ length: 50 }, () => generateApiKey().token),
    );
    expect(tokens.size).toBe(50);
  });
});

describe('isApiKeyShaped', () => {
  it.each([
    '',
    'lc_',
    'lc_short',
    `xx_${'a'.repeat(43)}`,
    `lc_${'a'.repeat(42)}`,
    `lc_${'a'.repeat(44)}`,
    `lc_${'a'.repeat(42)}+`,
    `lc_${'a'.repeat(43)}\n`,
  ])('rejects %j', (token) => {
    expect(isApiKeyShaped(token)).toBe(false);
  });
});

describe('usableApiKeyFilter', () => {
  it('excludes revoked keys and keys at or past their expiry', () => {
    const query = render(usableApiKeyFilter(NOW));

    expect(query.sql).toBe(
      '("app_api_key"."revoked_at" is null and ("app_api_key"."expires_at" is null or "app_api_key"."expires_at" > $1))',
    );
    expect(query.params).toEqual([NOW.toISOString()]);
  });
});

describe('findApiKeyPrincipal', () => {
  it('never queries for a string that is not shaped like a key', async () => {
    await expect(findApiKeyPrincipal('not-a-key', NOW)).resolves.toBeNull();
    await expect(findApiKeyPrincipal('', NOW)).resolves.toBeNull();
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('looks the key up by hash, among usable keys only', async () => {
    const { token, tokenHash } = generateApiKey();
    mocks.selectLimit.mockResolvedValue([row()]);

    await expect(findApiKeyPrincipal(token, NOW)).resolves.toEqual(row());

    const query = render(mocks.selectWhere.mock.calls[0]?.[0] as SQL);
    expect(query.sql).toContain('"app_api_key"."token_hash" = $1');
    expect(query.sql).toContain('"app_api_key"."revoked_at" is null');
    expect(query.sql).toContain('"app_api_key"."expires_at" > $2');
    expect(query.params).toEqual([tokenHash, NOW.toISOString()]);
    // The token itself never reaches the database.
    expect(JSON.stringify(query)).not.toContain(token);
  });

  it('returns null for a key that matches nothing usable', async () => {
    // A revoked, expired or unknown key: the query returns no row.
    await expect(
      findApiKeyPrincipal(generateApiKey().token, NOW),
    ).resolves.toBeNull();
    expect(mocks.select).toHaveBeenCalledOnce();
  });

  it.each([
    ['banned', { bannedAt: NOW }],
    ['deleted', { deletedAt: NOW }],
  ])('rejects the key of a %s owner', async (_name, appUser) => {
    mocks.selectLimit.mockResolvedValue([row(appUser)]);

    await expect(
      findApiKeyPrincipal(generateApiKey().token, NOW),
    ).resolves.toBeNull();
  });
});

describe('touchApiKey', () => {
  it('records the first use', async () => {
    await touchApiKey({ keyId: KEY_ID, lastUsedAt: null }, NOW);

    expect(mocks.update).toHaveBeenCalledWith(AppApiKey);
    expect(mocks.updateSet).toHaveBeenCalledWith({ lastUsedAt: NOW });
  });

  it('skips the write when the key was used in the last few minutes', async () => {
    await touchApiKey(
      { keyId: KEY_ID, lastUsedAt: new Date(NOW.getTime() - 60_000) },
      NOW,
    );

    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('records a use after the interval has passed', async () => {
    await touchApiKey(
      { keyId: KEY_ID, lastUsedAt: new Date(NOW.getTime() - 6 * 60_000) },
      NOW,
    );

    expect(mocks.updateSet).toHaveBeenCalledWith({ lastUsedAt: NOW });
  });
});

describe('revokeApiKeysForUser', () => {
  it("locks the account's keys, then revokes those not already revoked", async () => {
    const execute = vi.fn();
    const tx = { update: mocks.update, execute };

    await revokeApiKeysForUser(tx as never, USER_ID, NOW);

    expect(execute).toHaveBeenCalledOnce();
    const lock = render(execute.mock.calls[0]?.[0] as SQL);
    expect(lock.sql).toContain('pg_advisory_xact_lock');
    expect(lock.sql).toContain('hashtextextended');
    expect(lock.params).toEqual([`api-key:${USER_ID}`]);

    expect(mocks.update).toHaveBeenCalledWith(AppApiKey);
    expect(mocks.updateSet).toHaveBeenCalledWith({ revokedAt: NOW });
    const query = render(mocks.updateWhere.mock.calls[0]?.[0] as SQL);
    expect(query.sql).toBe(
      '("app_api_key"."app_user_id" = $1 and "app_api_key"."revoked_at" is null)',
    );
    expect(query.params).toEqual([USER_ID]);
  });
});

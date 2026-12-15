import { TRPCError } from '@trpc/server';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { API_KEY_MAX_ACTIVE, createApiKeySchema } from '@/schemas/api-keys';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

const access = { scopes: ['uploads:write'], channelIds: null };

describe('createApiKeySchema', () => {
  test('trims the name and accepts the listed lifetimes', () => {
    expect(
      createApiKeySchema.parse({
        name: '  Upload script ',
        expiresInDays: 90,
        ...access,
      }),
    ).toEqual({ name: 'Upload script', expiresInDays: 90, ...access });
    expect(
      createApiKeySchema.parse({ name: 'x', expiresInDays: null, ...access }),
    ).toEqual({ name: 'x', expiresInDays: null, ...access });
  });

  test('accepts a channel list and normalizes short ids', () => {
    const channelId = '00000000-0000-4000-8000-000000000001';
    expect(
      createApiKeySchema.parse({
        name: 'x',
        expiresInDays: null,
        scopes: ['uploads:read', 'series:read'],
        channelIds: [channelId.toUpperCase()],
      }),
    ).toMatchObject({ channelIds: [channelId] });
  });

  test.each([
    [{ name: '   ', expiresInDays: null, ...access }],
    [{ name: 'x'.repeat(101), expiresInDays: null, ...access }],
    [{ name: 'x', expiresInDays: 7, ...access }],
    [{ name: 'x', expiresInDays: 100_000, ...access }],
    [{ name: 'x', ...access }],
    // At least one known scope, and a non-empty channel list or null.
    [{ name: 'x', expiresInDays: null, scopes: [], channelIds: null }],
    [{ name: 'x', expiresInDays: null, scopes: ['admin'], channelIds: null }],
    [{ name: 'x', expiresInDays: null, scopes: ['uploads:write'] }],
    [{ name: 'x', expiresInDays: null, ...access, channelIds: [] }],
  ])('rejects %j', (input) => {
    expect(createApiKeySchema.safeParse(input).success).toBe(false);
  });
});

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('API key lifecycle', () => {
  // Imported here so the suite loads without a database when it is skipped.
  type Db = typeof import('@letschurch/db');
  type ApiKeyUtil = typeof import('@/util/api-key');
  let dbModule: Db;
  let apiKey: ApiKeyUtil;
  let callerFor: (
    appUserId: string,
    authenticatedAt?: Date,
  ) => {
    list: () => Promise<Array<Record<string, unknown>>>;
    create: (input: {
      name: string;
      expiresInDays: 30 | 90 | 365 | null;
    }) => Promise<{ id: string; token: string; tokenPrefix: string }>;
    revoke: (input: { keyId: string }) => Promise<{ id: string }>;
  };
  let ownerId: string;
  let otherId: string;

  let ownerSessionId: string;
  let otherSessionId: string;

  beforeAll(async () => {
    dbModule = await import('@letschurch/db');
    apiKey = await import('@/util/api-key');
    const { router } = await import('../trpc');
    const { apiKeyProcedures } = await import('./api-keys');
    const apiKeys = router(apiKeyProcedures);

    const { AppSession, AppUser, db } = dbModule;
    const suffix = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60_000);
    const users = await db
      .insert(AppUser)
      .values([
        { username: `api-key-owner-${suffix}`, updatedAt: now },
        { username: `api-key-other-${suffix}`, updatedAt: now },
      ])
      .returning({ id: AppUser.id });
    ownerId = users[0]!.id;
    otherId = users[1]!.id;

    // create revalidates the initiating session under the per-user lock, so
    // callers need real, unrevoked session rows.
    const sessions = await db
      .insert(AppSession)
      .values([
        { appUserId: ownerId, expiresAt },
        { appUserId: otherId, expiresAt },
      ])
      .returning({ id: AppSession.id, appUserId: AppSession.appUserId });
    ownerSessionId = sessions.find((s) => s.appUserId === ownerId)!.id;
    otherSessionId = sessions.find((s) => s.appUserId === otherId)!.id;

    callerFor = (appUserId, authenticatedAt = now) => {
      const caller = apiKeys.createCaller({
        session: {
          id: appUserId === ownerId ? ownerSessionId : otherSessionId,
          appUserId,
          createdAt: now,
          authenticatedAt,
          updatedAt: now,
          expiresAt,
          deletedAt: null,
          appUser: {
            id: appUserId,
            role: 'USER',
            bannedAt: null,
            deletedAt: null,
            statementOfTheologyAcceptedAt: null,
            termsAcceptedAt: null,
          },
        },
        req: new Request('https://lets.church/trpc'),
        resHeaders: new Headers(),
        isSiteAdmin: false,
        rateLimitSubject: null,
        omitProcedureInputFromLogs: false,
      });
      return {
        list: caller.list,
        revoke: caller.revoke,
        create: async (input) => {
          const created = await caller.create({
            scopes: ['uploads:write'],
            channelIds: null,
            ...input,
          });
          if ('reauthRequired' in created) throw new Error(created.error);
          return created;
        },
      };
    };
  });

  afterAll(async () => {
    const { AppUser, db } = dbModule;
    // Keys cascade with their owner.
    await db.delete(AppUser).where(inArray(AppUser.id, [ownerId, otherId]));
  });

  async function clearKeys() {
    const { AppApiKey, db } = dbModule;
    await db
      .delete(AppApiKey)
      .where(inArray(AppApiKey.appUserId, [ownerId, otherId]));
  }

  test('a session that has not signed in recently cannot create a key', async () => {
    await clearKeys();
    await expect(
      callerFor(ownerId, new Date(0)).create({
        name: 'Stolen session',
        expiresInDays: null,
      }),
    ).rejects.toThrow('Confirm it’s you to continue.');
    expect(await callerFor(ownerId).list()).toEqual([]);
  });

  test('a created key authenticates its owner and is stored only as a hash', async () => {
    await clearKeys();
    const { AppApiKey, db } = dbModule;
    const created = await callerFor(ownerId).create({
      name: 'Upload script',
      expiresInDays: null,
    });

    expect(created.token).toMatch(/^lc_[A-Za-z0-9_-]{43}$/);
    expect(created.tokenPrefix).toBe(created.token.slice(0, 8));

    const [stored] = await db
      .select()
      .from(AppApiKey)
      .where(eq(AppApiKey.id, created.id));
    expect(stored?.tokenHash).toBe(apiKey.hashApiKey(created.token));
    expect(JSON.stringify(stored)).not.toContain(created.token);

    const principal = await apiKey.findApiKeyPrincipal(created.token);
    expect(principal).toMatchObject({
      keyId: created.id,
      appUser: { id: ownerId },
    });
  });

  test('listing never returns the token or its hash, and only your own keys', async () => {
    await clearKeys();
    const mine = await callerFor(ownerId).create({
      name: 'Mine',
      expiresInDays: 30,
    });
    await callerFor(otherId).create({ name: 'Theirs', expiresInDays: null });

    const listed = await callerFor(ownerId).list();

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: mine.id,
      name: 'Mine',
      tokenPrefix: mine.tokenPrefix,
      lastUsedAt: null,
      expired: false,
    });
    expect(listed[0]?.expiresAt).toBeInstanceOf(Date);
    expect(Object.keys(listed[0]!)).not.toContain('tokenHash');
    expect(JSON.stringify(listed)).not.toContain(mine.token);
  });

  test("deleting a key stops it working; another user can't delete it", async () => {
    await clearKeys();
    const created = await callerFor(ownerId).create({
      name: 'To delete',
      expiresInDays: null,
    });

    await expect(
      callerFor(otherId).revoke({ keyId: created.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      apiKey.findApiKeyPrincipal(created.token),
    ).resolves.not.toBeNull();

    await callerFor(ownerId).revoke({ keyId: created.id });

    await expect(apiKey.findApiKeyPrincipal(created.token)).resolves.toBeNull();
    await expect(callerFor(ownerId).list()).resolves.toEqual([]);
    // Deleting twice reads as not found rather than succeeding again.
    await expect(
      callerFor(ownerId).revoke({ keyId: created.id }),
    ).rejects.toBeInstanceOf(TRPCError);
  });

  test('an expired key stops working but stays listed as expired', async () => {
    await clearKeys();
    const created = await callerFor(ownerId).create({
      name: 'Short lived',
      expiresInDays: 30,
    });
    const in29Days = new Date(Date.now() + 29 * 86_400_000);
    const in31Days = new Date(Date.now() + 31 * 86_400_000);

    await expect(
      apiKey.findApiKeyPrincipal(created.token, in29Days),
    ).resolves.not.toBeNull();
    await expect(
      apiKey.findApiKeyPrincipal(created.token, in31Days),
    ).resolves.toBeNull();

    const { AppApiKey, db } = dbModule;
    await db
      .update(AppApiKey)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(AppApiKey.id, created.id));
    await expect(callerFor(ownerId).list()).resolves.toEqual([
      expect.objectContaining({ id: created.id, expired: true }),
    ]);
  });

  test.each([['bannedAt'], ['deletedAt']] as const)(
    'a key stops working once its owner has %s set',
    async (column) => {
      await clearKeys();
      const { AppUser, db } = dbModule;
      const created = await callerFor(otherId).create({
        name: 'Owner state',
        expiresInDays: null,
      });

      try {
        await db
          .update(AppUser)
          .set({ [column]: new Date() })
          .where(eq(AppUser.id, otherId));
        await expect(
          apiKey.findApiKeyPrincipal(created.token),
        ).resolves.toBeNull();
      } finally {
        await db
          .update(AppUser)
          .set({ [column]: null })
          .where(eq(AppUser.id, otherId));
      }
      await expect(
        apiKey.findApiKeyPrincipal(created.token),
      ).resolves.not.toBeNull();
    },
  );

  test('revoking account credentials revokes every key', async () => {
    await clearKeys();
    const { db } = dbModule;
    const first = await callerFor(ownerId).create({
      name: 'One',
      expiresInDays: null,
    });
    const second = await callerFor(ownerId).create({
      name: 'Two',
      expiresInDays: 365,
    });
    const untouched = await callerFor(otherId).create({
      name: 'Other user',
      expiresInDays: null,
    });

    await db.transaction((tx) => apiKey.revokeApiKeysForUser(tx, ownerId));

    await expect(apiKey.findApiKeyPrincipal(first.token)).resolves.toBeNull();
    await expect(apiKey.findApiKeyPrincipal(second.token)).resolves.toBeNull();
    await expect(
      apiKey.findApiKeyPrincipal(untouched.token),
    ).resolves.not.toBeNull();
  });

  test('create refuses once the initiating session has been revoked', async () => {
    await clearKeys();
    const { AppSession, db } = dbModule;
    await db
      .update(AppSession)
      .set({ deletedAt: new Date() })
      .where(eq(AppSession.id, ownerSessionId));

    try {
      await expect(
        callerFor(ownerId).create({
          name: 'After revoke',
          expiresInDays: null,
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    } finally {
      await db
        .update(AppSession)
        .set({ deletedAt: null })
        .where(eq(AppSession.id, ownerSessionId));
    }
  });

  test('recording use is throttled', async () => {
    await clearKeys();
    const { AppApiKey, db } = dbModule;
    const created = await callerFor(ownerId).create({
      name: 'Used',
      expiresInDays: null,
    });
    const readLastUsed = async () =>
      (
        await db
          .select({ lastUsedAt: AppApiKey.lastUsedAt })
          .from(AppApiKey)
          .where(eq(AppApiKey.id, created.id))
      )[0]?.lastUsedAt;

    const first = new Date('2026-06-01T12:00:00.000Z');
    await apiKey.touchApiKey({ keyId: created.id, lastUsedAt: null }, first);
    expect(await readLastUsed()).toEqual(first);

    // A second request that still holds the stale "never used" principal must
    // not move the timestamp inside the interval.
    await apiKey.touchApiKey(
      { keyId: created.id, lastUsedAt: null },
      new Date(first.getTime() + 60_000),
    );
    expect(await readLastUsed()).toEqual(first);

    const later = new Date(first.getTime() + 10 * 60_000);
    await apiKey.touchApiKey({ keyId: created.id, lastUsedAt: first }, later);
    expect(await readLastUsed()).toEqual(later);
  });

  test(`at most ${API_KEY_MAX_ACTIVE} working keys per user`, async () => {
    await clearKeys();
    const { AppApiKey, db } = dbModule;
    const now = new Date();
    // Seeded directly: creating through the procedure is rate limited.
    const seeded = await db
      .insert(AppApiKey)
      .values(
        Array.from({ length: API_KEY_MAX_ACTIVE }, (_, index) => {
          const key = apiKey.generateApiKey();
          return {
            appUserId: ownerId,
            name: `Seeded ${index}`,
            tokenHash: key.tokenHash,
            tokenPrefix: key.tokenPrefix,
            scopes: ['uploads:write'],
            createdAt: now,
          };
        }),
      )
      .returning({ id: AppApiKey.id });

    await expect(
      callerFor(ownerId).create({ name: 'One too many', expiresInDays: null }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // Another user's limit is their own.
    await expect(
      callerFor(otherId).create({ name: 'Unaffected', expiresInDays: null }),
    ).resolves.toMatchObject({ name: 'Unaffected' });

    // An expired key no longer counts against the limit.
    await db
      .update(AppApiKey)
      .set({ expiresAt: new Date(now.getTime() - 1000) })
      .where(eq(AppApiKey.id, seeded[0]!.id));
    await expect(
      callerFor(ownerId).create({ name: 'Fits again', expiresInDays: null }),
    ).resolves.toMatchObject({ name: 'Fits again' });
  });
});

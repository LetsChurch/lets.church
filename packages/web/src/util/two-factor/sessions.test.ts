import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

const backchannel = vi.hoisted(() => ({ sendBackchannelLogout: vi.fn() }));
vi.mock('@/util/oidc/backchannel-logout', () => backchannel);

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe('re-authentication window', () => {
  test('a session counts as fresh for ten minutes after proving who it is', async () => {
    const { isRecentlyAuthenticated, REAUTH_WINDOW_MS } =
      await import('./reauth-window');
    const now = Date.now();
    const at = (ago: number) => ({ authenticatedAt: new Date(now - ago) });
    expect(REAUTH_WINDOW_MS).toBe(10 * 60 * 1000);
    expect(isRecentlyAuthenticated(at(0), now)).toBe(true);
    expect(isRecentlyAuthenticated(at(REAUTH_WINDOW_MS - 1), now)).toBe(true);
    expect(isRecentlyAuthenticated(at(REAUTH_WINDOW_MS), now)).toBe(false);
    // API credentials carry the epoch, so they are never fresh.
    expect(isRecentlyAuthenticated({ authenticatedAt: new Date(0) }, now)).toBe(
      false,
    );
  });
});

describe.skipIf(!runDatabaseTests)('two-factor sessions', () => {
  type Db = typeof import('@letschurch/db');
  let dbModule: Db;
  let sessions: typeof import('./sessions');
  let tf: typeof import('./index');
  let userId: string;

  const newSession = async () => {
    const { AppSession, db } = dbModule;
    const [row] = await db
      .insert(AppSession)
      .values({ appUserId: userId, updatedAt: new Date() })
      .returning({ id: AppSession.id });
    return row!.id;
  };
  const liveSessions = async () => {
    const { db } = dbModule;
    const rows = await db.query.AppSession.findMany({
      where: (t, { and, eq, isNull }) =>
        and(eq(t.appUserId, userId), isNull(t.deletedAt)),
      columns: { id: true },
    });
    return rows.map((r) => r.id).sort();
  };

  beforeAll(async () => {
    dbModule = await import('@letschurch/db');
    sessions = await import('./sessions');
    tf = await import('./index');
    const { AppUser, db } = dbModule;
    const [user] = await db
      .insert(AppUser)
      .values({
        username: `two-factor-sessions-${crypto.randomUUID()}`,
        updatedAt: new Date(),
      })
      .returning({ id: AppUser.id });
    userId = user!.id;
  });

  afterAll(async () => {
    const { AppApiKey, AppSession, AppUser, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    await db.delete(AppApiKey).where(eq(AppApiKey.appUserId, userId));
    await db.delete(AppSession).where(eq(AppSession.appUserId, userId));
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  test('re-authenticating refreshes the session', async () => {
    const { AppSession, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    const id = await newSession();
    await db
      .update(AppSession)
      .set({ authenticatedAt: new Date(0) })
      .where(eq(AppSession.id, id));
    await sessions.markReauthenticated(id);
    const row = await db.query.AppSession.findFirst({
      where: (t, { eq }) => eq(t.id, id),
    });
    const { isRecentlyAuthenticated } = await import('./reauth-window');
    expect(isRecentlyAuthenticated(row!)).toBe(true);
  });

  test('turning two-factor on signs out every other session', async () => {
    const keep = await newSession();
    await newSession();
    await newSession();
    backchannel.sendBackchannelLogout.mockClear();
    await sessions.signOutOtherSessions(userId, keep);
    expect(await liveSessions()).toEqual([keep]);
    expect(backchannel.sendBackchannelLogout).toHaveBeenCalledWith(userId);
  });

  test('an admin reset removes every factor and signs out everywhere', async () => {
    await newSession();
    const { AppApiKey, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    const [key] = await db
      .insert(AppApiKey)
      .values({
        appUserId: userId,
        name: 'Reset test',
        tokenHash: `reset-test-${userId}`,
        tokenPrefix: 'lc_test',
        scopes: ['uploads:write'],
      })
      .returning({ id: AppApiKey.id });
    await tf.replaceRecoveryCodes(userId);
    expect((await tf.getTwoFactorStatus(userId)).recoveryCodesRemaining).toBe(
      10,
    );
    await sessions.resetTwoFactor(userId);
    expect(await liveSessions()).toEqual([]);
    const [revoked] = await db
      .select({ revokedAt: AppApiKey.revokedAt })
      .from(AppApiKey)
      .where(eq(AppApiKey.id, key!.id));
    expect(revoked?.revokedAt).not.toBeNull();
    expect(await tf.getTwoFactorStatus(userId)).toMatchObject({
      enabled: false,
      recoveryCodesRemaining: 0,
    });
  });
});

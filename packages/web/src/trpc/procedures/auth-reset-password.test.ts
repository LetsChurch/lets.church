import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => new Request('https://lets.church/trpc'),
  setCookie: vi.fn(),
}));
vi.mock('@/temporal', () => ({
  postUserRegistration: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock('@/util/hcaptcha', () => ({ validateHCaptcha: async () => true }));
const passwordReset = vi.hoisted(() => ({ sendPasswordResetEmail: vi.fn() }));
vi.mock('@/util/listmonk-sync', () => ({ syncListmonkUser: vi.fn() }));
vi.mock('@/util/password-reset', () => passwordReset);
vi.mock('@/util/oidc/backchannel-logout', () => ({
  sendBackchannelLogout: vi.fn(),
}));

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)(
  'password reset on a two-factor account',
  () => {
    type Db = typeof import('@letschurch/db');
    let dbModule: Db;
    let forgot: (input: {
      identifier: string;
      hcaptchaToken: string;
    }) => Promise<{ error: string | boolean }>;
    let reset: (input: {
      token: string;
      password: string;
    }) => Promise<{ error: string | boolean }>;
    const userIds: string[] = [];
    const newPassword = 'a much longer passphrase 4 testing';

    /** An account with a passkey, a session and the given addresses. */
    const account = async (emails: Array<{ verified: boolean }>) => {
      const { AppSession, AppUser, AppUserEmail, AppUserPasskey, db } =
        dbModule;
      const suffix = crypto.randomUUID();
      const [user] = await db
        .insert(AppUser)
        .values({
          username: `reset-2fa-${suffix}`,
          password: 'unchanged-hash',
          updatedAt: new Date(),
        })
        .returning({ id: AppUser.id });
      const appUserId = user!.id;
      userIds.push(appUserId);
      const addresses = emails.map(
        (e, i) => `reset-2fa-${i}-${suffix}@example.com`,
      );
      await db.insert(AppUserEmail).values(
        emails.map((e, i) => ({
          appUserId,
          email: addresses[i]!,
          verifiedAt: e.verified ? new Date() : null,
        })),
      );
      await db.insert(AppUserPasskey).values({
        appUserId,
        credentialId: `cred-${suffix}`,
        publicKey: 'pk',
        deviceType: 'multiDevice',
        backedUp: true,
        name: 'Laptop',
      });
      const [session] = await db
        .insert(AppSession)
        .values({ appUserId, updatedAt: new Date() })
        .returning({ id: AppSession.id });
      return {
        appUserId,
        username: `reset-2fa-${suffix}`,
        addresses,
        sessionId: session!.id,
      };
    };

    const tokenFor = async (appUserId: string, email: string) => {
      const { issueAuthToken, PASSWORD_RESET_TTL_MINUTES } =
        await import('@/util/auth-token');
      const { token } = await issueAuthToken({
        type: 'PASSWORD_RESET',
        email,
        appUserId,
        ttlMinutes: PASSWORD_RESET_TTL_MINUTES,
      });
      return token;
    };

    const state = async (appUserId: string, sessionId: string) => {
      const { db } = dbModule;
      const { getTwoFactorStatus } = await import('@/util/two-factor');
      const user = await db.query.AppUser.findFirst({
        where: (t, { eq }) => eq(t.id, appUserId),
        columns: { password: true },
      });
      const emails = await db.query.AppUserEmail.findMany({
        where: (t, { eq }) => eq(t.appUserId, appUserId),
        columns: { email: true, verifiedAt: true },
      });
      const session = await db.query.AppSession.findFirst({
        where: (t, { eq }) => eq(t.id, sessionId),
        columns: { deletedAt: true },
      });
      return {
        passwordUnchanged: user?.password === 'unchanged-hash',
        verified: emails.filter((e) => e.verifiedAt).map((e) => e.email),
        sessionLive: session?.deletedAt === null,
        twoFactor: (await getTwoFactorStatus(appUserId)).enabled,
      };
    };

    beforeAll(async () => {
      dbModule = await import('@letschurch/db');
      const { router } = await import('../trpc');
      const { authProcedures } = await import('./auth');
      const caller = router(authProcedures).createCaller({
        session: null,
        req: new Request('https://lets.church/trpc'),
        resHeaders: new Headers(),
        isSiteAdmin: false,
        rateLimitSubject: null,
        omitProcedureInputFromLogs: false,
      });
      reset = caller.completeResetPassword;
      forgot = caller.forgotPassword;
    });

    afterAll(async () => {
      const { AppUser, db } = dbModule;
      const { inArray } = await import('drizzle-orm');
      if (userIds.length) {
        await db.delete(AppUser).where(inArray(AppUser.id, userIds));
      }
    });

    test('an unverified address cannot reset an account whose verified address holds the factors', async () => {
      const { appUserId, addresses, sessionId } = await account([
        { verified: true },
        { verified: false },
      ]);
      const result = await reset({
        token: await tokenFor(appUserId, addresses[1]!),
        password: newPassword,
      });
      expect(result.error).toMatch(/verified address/);
      expect(await state(appUserId, sessionId)).toEqual({
        passwordUnchanged: true,
        verified: [addresses[0]],
        sessionLive: true,
        twoFactor: true,
      });
    });

    test('a reset requested by username goes to the verified address', async () => {
      // The unverified address is inserted first, so it would come back first
      // without an order.
      const { appUserId, username, addresses } = await account([
        { verified: false },
        { verified: true },
      ]);
      passwordReset.sendPasswordResetEmail.mockClear();
      expect(
        (await forgot({ identifier: username, hcaptchaToken: 'x' })).error,
      ).toBe(false);
      expect(passwordReset.sendPasswordResetEmail).toHaveBeenCalledWith(
        expect.objectContaining({ userId: appUserId, email: addresses[1] }),
      );
    });

    test('the verified address can reset the password and keeps the factors', async () => {
      const { appUserId, addresses, sessionId } = await account([
        { verified: true },
        { verified: false },
      ]);
      const result = await reset({
        token: await tokenFor(appUserId, addresses[0]!),
        password: newPassword,
      });
      expect(result.error).toBe(false);
      expect(await state(appUserId, sessionId)).toEqual({
        passwordUnchanged: false,
        verified: [addresses[0]],
        sessionLive: false,
        twoFactor: true,
      });
    });

    test('with no verified address, a reset is a takeover and clears the factors', async () => {
      const { appUserId, addresses, sessionId } = await account([
        { verified: false },
      ]);
      const result = await reset({
        token: await tokenFor(appUserId, addresses[0]!),
        password: newPassword,
      });
      expect(result.error).toBe(false);
      expect(await state(appUserId, sessionId)).toEqual({
        passwordUnchanged: false,
        verified: [addresses[0]],
        sessionLive: false,
        twoFactor: false,
      });
    });
  },
);

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  process.env.WEB_URL ??= 'http://localhost:3000';
});

// Registration is checked by the library; here any response verifies, as a
// new credential each time, so the test is about what is saved.
vi.mock('@simplewebauthn/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@simplewebauthn/server')>()),
  verifyRegistrationResponse: async () => ({
    verified: true,
    registrationInfo: {
      credential: {
        id: crypto.randomUUID(),
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 0,
        transports: ['internal'],
      },
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: true,
    },
  }),
}));

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('passkey registration', () => {
  type Db = typeof import('@letschurch/db');
  type Passkeys = typeof import('./passkeys');
  let dbModule: Db;
  let passkeys: Passkeys;
  let user: { id: string; username: string; fullName: null };

  beforeAll(async () => {
    dbModule = await import('@letschurch/db');
    passkeys = await import('./passkeys');
    const { AppUser, AppUserPasskey, db } = dbModule;
    const username = `passkeys-${crypto.randomUUID()}`;
    const [row] = await db
      .insert(AppUser)
      .values({ username, updatedAt: new Date() })
      .returning({ id: AppUser.id });
    user = { id: row!.id, username, fullName: null };
    await db.insert(AppUserPasskey).values(
      Array.from({ length: 19 }, (_, i) => ({
        appUserId: user.id,
        credentialId: crypto.randomUUID(),
        publicKey: 'AQID',
        counter: 0,
        deviceType: 'multiDevice',
        backedUp: true,
        name: `Key ${i}`,
      })),
    );
  });

  afterAll(async () => {
    const { AppUser, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    await db.delete(AppUser).where(eq(AppUser.id, user.id));
  });

  test('registrations started under the limit stop at the limit', async () => {
    const { AppUserPasskey, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    // Both are started with 19 passkeys, so both get options.
    const first = await passkeys.passkeyRegistrationOptions(user);
    const second = await passkeys.passkeyRegistrationOptions(user);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const register = (challengeId: string) =>
      passkeys.registerPasskey({
        appUserId: user.id,
        challengeId,
        response: {} as never,
        name: 'Another',
      });
    const results = await Promise.all([
      register(first!.challengeId),
      register(second!.challengeId),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const held = await db
      .select({ id: AppUserPasskey.id })
      .from(AppUserPasskey)
      .where(eq(AppUserPasskey.appUserId, user.id));
    expect(held).toHaveLength(20);
    expect(await passkeys.passkeyRegistrationOptions(user)).toBeNull();
  });
});

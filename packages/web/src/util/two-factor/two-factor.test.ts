import * as OTPAuth from 'otpauth';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('two-factor storage', () => {
  // Imported here so the suite loads without a database when it is skipped.
  type Db = typeof import('@letschurch/db');
  type TwoFactor = typeof import('./index');
  let dbModule: Db;
  let tf: TwoFactor;
  let userId: string;

  const codeAt = (secret: string, timestamp: number) =>
    new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({
      timestamp,
    });

  beforeAll(async () => {
    dbModule = await import('@letschurch/db');
    tf = await import('./index');
    const { AppUser, db } = dbModule;
    const [user] = await db
      .insert(AppUser)
      .values({
        username: `two-factor-${crypto.randomUUID()}`,
        updatedAt: new Date(),
      })
      .returning({ id: AppUser.id });
    userId = user!.id;
  });

  afterAll(async () => {
    const { AppUser, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  test('an unconfirmed authenticator does not turn two-factor on', async () => {
    const setup = await tf.startTotpSetup(userId, 'someone');
    expect(setup?.uri).toMatch(/^otpauth:\/\/totp\//);
    expect((await tf.getTwoFactorStatus(userId)).enabled).toBe(false);
    // Its code is not accepted as a second factor until confirmed.
    expect(await tf.verifyTotp(userId, codeAt(setup!.secret, Date.now()))).toBe(
      false,
    );
  });

  test('confirming turns it on, and a code works only once', async () => {
    const setup = await tf.startTotpSetup(userId, 'someone');
    const now = Date.now();
    expect(await tf.confirmTotp(userId, '000000')).toBe(false);
    expect(await tf.confirmTotp(userId, codeAt(setup!.secret, now))).toBe(true);
    expect(await tf.getTwoFactorStatus(userId)).toMatchObject({
      enabled: true,
      totp: true,
    });

    // The same code (its time step is spent) is refused.
    expect(await tf.verifyTotp(userId, codeAt(setup!.secret, now))).toBe(false);
    // The next step's code is accepted once (within the ±1 window).
    const next = codeAt(setup!.secret, now + 30_000);
    expect(await tf.verifyTotp(userId, next)).toBe(true);
    expect(await tf.verifyTotp(userId, next)).toBe(false);

    // Setup can't be restarted over a confirmed authenticator.
    expect(await tf.startTotpSetup(userId, 'someone')).toBeNull();
  });

  test('a secret under an older key is re-encrypted on its next use', async () => {
    const { AppUserTotp, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    const { randomBytes } = await import('node:crypto');
    const original = process.env.TWO_FACTOR_ENCRYPTION_KEYS;
    const key = (id: string) =>
      `${id}:${randomBytes(32).toString('base64url')}`;
    const oldKey = key('rotation-old');
    const stored = () =>
      db.query.AppUserTotp.findFirst({
        where: (t, { eq }) => eq(t.appUserId, userId),
      });
    try {
      await db.delete(AppUserTotp).where(eq(AppUserTotp.appUserId, userId));
      process.env.TWO_FACTOR_ENCRYPTION_KEYS = oldKey;
      const setup = await tf.startTotpSetup(userId, 'someone');
      const now = Date.now();
      expect(await tf.confirmTotp(userId, codeAt(setup!.secret, now))).toBe(
        true,
      );
      expect(((await stored())!.secret as { keyId: string }).keyId).toBe(
        'rotation-old',
      );

      // Rotate: a new active key, the old one kept for decryption.
      process.env.TWO_FACTOR_ENCRYPTION_KEYS = `${key('rotation-new')},${oldKey}`;
      expect(
        await tf.verifyTotp(userId, codeAt(setup!.secret, now + 30_000)),
      ).toBe(true);
      expect(((await stored())!.secret as { keyId: string }).keyId).toBe(
        'rotation-new',
      );
      // Still readable once the old key is gone from the ring.
      process.env.TWO_FACTOR_ENCRYPTION_KEYS =
        process.env.TWO_FACTOR_ENCRYPTION_KEYS.split(',')[0];
      const { decryptTotpSecret } = await import('./secret-box');
      const row = await stored();
      expect(decryptTotpSecret(userId, row!.secret as never).secret).toBe(
        setup!.secret,
      );
      // And bound to its owner: another account can't read it.
      expect(() =>
        decryptTotpSecret(crypto.randomUUID(), row!.secret as never),
      ).toThrow();
    } finally {
      process.env.TWO_FACTOR_ENCRYPTION_KEYS = original;
      await db.delete(AppUserTotp).where(eq(AppUserTotp.appUserId, userId));
    }
  });

  test('recovery codes are single-use and forgiving of formatting', async () => {
    const codes = (await tf.replaceRecoveryCodes(userId))!;
    expect(codes).toHaveLength(10);
    expect((await tf.getTwoFactorStatus(userId)).recoveryCodesRemaining).toBe(
      10,
    );

    const typed = ` ${codes[0]!.toUpperCase().replace('-', ' ')} `;
    expect(await tf.consumeRecoveryCode(userId, typed)).toBe(true);
    expect(await tf.consumeRecoveryCode(userId, codes[0]!)).toBe(false);
    expect(await tf.consumeRecoveryCode(userId, 'zzzzz-zzzzz')).toBe(false);
    expect((await tf.getTwoFactorStatus(userId)).recoveryCodesRemaining).toBe(
      9,
    );

    // onlyIfNone leaves a set with unused codes alone.
    expect(await tf.replaceRecoveryCodes(userId, { onlyIfNone: true })).toBe(
      null,
    );
    expect(await tf.consumeRecoveryCode(userId, codes[1]!)).toBe(true);

    // Replacing them retires the old set.
    await tf.replaceRecoveryCodes(userId);
    expect(await tf.consumeRecoveryCode(userId, codes[2]!)).toBe(false);
  });

  test('removing the last factor drops the recovery codes', async () => {
    await tf.removeTotp(userId);
    await tf.dropRecoveryCodesIfUnused(userId);
    expect(await tf.getTwoFactorStatus(userId)).toEqual({
      enabled: false,
      totp: false,
      passkeys: 0,
      recoveryCodesRemaining: 0,
    });
  });

  test('clearTwoFactor removes every factor (inbox takeover)', async () => {
    const setup = await tf.startTotpSetup(userId, 'someone');
    await tf.confirmTotp(userId, codeAt(setup!.secret, Date.now()));
    await tf.replaceRecoveryCodes(userId);
    const { db } = dbModule;
    await db.transaction((tx) => tf.clearTwoFactor(tx, userId));
    expect((await tf.getTwoFactorStatus(userId)).enabled).toBe(false);
    expect((await tf.getTwoFactorStatus(userId)).recoveryCodesRemaining).toBe(
      0,
    );
  });
});

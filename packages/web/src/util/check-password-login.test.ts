import argon2 from 'argon2';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  process.env.JWT_SECRET ??= '00'.repeat(32);
});

vi.mock('@tanstack/react-start/server', () => ({ getCookie: () => undefined }));

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('checkPasswordLogin', () => {
  type Db = typeof import('@letschurch/db');
  type Auth = typeof import('./auth');
  let dbModule: Db;
  let auth: Auth;
  let username: string;
  let userId: string;

  beforeAll(async () => {
    dbModule = await import('@letschurch/db');
    auth = await import('./auth');
    const { AppUser, db } = dbModule;
    username = `password-login-${crypto.randomUUID()}`;
    const [row] = await db
      .insert(AppUser)
      .values({
        username,
        password: await argon2.hash('right', { type: argon2.argon2id }),
        updatedAt: new Date(),
      })
      .returning({ id: AppUser.id });
    userId = row!.id;
  });

  afterAll(async () => {
    const { AppUser, db } = dbModule;
    const { eq } = await import('drizzle-orm');
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  test('signs in with the right password', async () => {
    await expect(auth.checkPasswordLogin(username, 'right')).resolves.toEqual({
      appUserId: userId,
    });
  });

  test('a miss on an unknown account still checks a password hash', async () => {
    const verify = vi.spyOn(argon2, 'verify');
    try {
      await expect(
        auth.checkPasswordLogin(`nobody-${crypto.randomUUID()}`, 'guess'),
      ).rejects.toThrow('Error logging in');
      await expect(auth.checkPasswordLogin(username, 'wrong')).rejects.toThrow(
        'Error logging in',
      );
      // One check each, so both misses take about as long.
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      verify.mockRestore();
    }
  });
});

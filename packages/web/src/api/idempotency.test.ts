import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

const { hashIdempotentRequest } = await import('./idempotency');

describe('hashIdempotentRequest', () => {
  test('ignores object key order', () => {
    expect(hashIdempotentRequest({ a: 1, b: { c: 2, d: 3 } })).toBe(
      hashIdempotentRequest({ b: { d: 3, c: 2 }, a: 1 }),
    );
  });

  test('keeps array order and values', () => {
    expect(hashIdempotentRequest({ a: [1, 2] })).not.toBe(
      hashIdempotentRequest({ a: [2, 1] }),
    );
    expect(hashIdempotentRequest({ a: 'x' })).not.toBe(
      hashIdempotentRequest({ a: 'y' }),
    );
  });
});

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('withIdempotency', () => {
  type Db = typeof import('@letschurch/db');
  type Idempotency = typeof import('./idempotency');
  let dbModule: Db;
  let idempotency: Idempotency;
  let appUserId: string;

  beforeAll(async () => {
    dbModule = await import('@letschurch/db');
    idempotency = await import('./idempotency');
    const [user] = await dbModule.db
      .insert(dbModule.AppUser)
      .values({
        username: `idempotency-${crypto.randomUUID()}`,
        updatedAt: new Date(),
      })
      .returning({ id: dbModule.AppUser.id });
    appUserId = user!.id;
  });

  afterAll(async () => {
    const { db, AppUser, ApiIdempotencyRecord } = dbModule;
    const { eq } = await import('drizzle-orm');
    await db
      .delete(ApiIdempotencyRecord)
      .where(eq(ApiIdempotencyRecord.principal, `user:${appUserId}`));
    await db.delete(AppUser).where(eq(AppUser.id, appUserId));
  });

  function scope(idempotencyKey: string | undefined, request: unknown = {}) {
    return { appUserId, procedure: 'test.create', idempotencyKey, request };
  }

  async function code(promise: Promise<unknown>) {
    const error = await promise.catch((e: unknown) => e);
    return error instanceof TRPCError ? error.code : 'OK';
  }

  test('without a key, runs every time', async () => {
    const run = vi.fn(async () => ({ id: 1 }));
    await idempotency.withIdempotency(scope(undefined), run, (s) => s);
    await idempotency.withIdempotency(scope(undefined), run, (s) => s);
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('a retry replays the stored result through present', async () => {
    const key = crypto.randomUUID();
    const run = vi.fn(async () => ({ id: 'created' }));
    const present = vi.fn((stored: { id: string }) => ({
      ...stored,
      fresh: present.mock.calls.length,
    }));

    const first = await idempotency.withIdempotency(
      scope(key, { title: 'a' }),
      run,
      present,
    );
    const second = await idempotency.withIdempotency(
      scope(key, { title: 'a' }),
      run,
      present,
    );

    expect(run).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ id: 'created', fresh: 1 });
    // Rebuilt on replay, so short-lived parts (presigned URLs) are fresh.
    expect(second).toEqual({ id: 'created', fresh: 2 });
  });

  test('the same key with a different body is refused', async () => {
    const key = crypto.randomUUID();
    await idempotency.withIdempotency(
      scope(key, { title: 'a' }),
      async () => 1,
      (s) => s,
    );
    expect(
      await code(
        idempotency.withIdempotency(
          scope(key, { title: 'b' }),
          async () => 2,
          (s) => s,
        ),
      ),
    ).toBe('UNPROCESSABLE_CONTENT');
  });

  test('a request still running answers CONFLICT', async () => {
    const key = crypto.randomUUID();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = idempotency.withIdempotency(
      scope(key),
      async () => {
        await blocked;
        return 1;
      },
      (s) => s,
    );
    // Let the first request claim the key.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      await code(
        idempotency.withIdempotency(
          scope(key),
          async () => 2,
          (s) => s,
        ),
      ),
    ).toBe('CONFLICT');
    release();
    await expect(first).resolves.toBe(1);
  });

  test('a failed result write still returns the result', async () => {
    const run = vi.fn(async () => ({ id: 'created' }));
    const update = vi
      .spyOn(dbModule.db, 'update')
      .mockImplementationOnce(() => {
        throw new Error('database unavailable');
      });
    try {
      await expect(
        idempotency.withIdempotency(
          scope(crypto.randomUUID()),
          run,
          (stored) => stored.id,
        ),
      ).resolves.toBe('created');
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      update.mockRestore();
    }
  });

  test('a failed request frees its key for the retry', async () => {
    const key = crypto.randomUUID();
    await expect(
      idempotency.withIdempotency(
        scope(key),
        async () => {
          throw new Error('boom');
        },
        (s) => s,
      ),
    ).rejects.toThrow('boom');
    await expect(
      idempotency.withIdempotency(
        scope(key),
        async () => 'ok',
        (s) => s,
      ),
    ).resolves.toBe('ok');
  });

  test('a stale unfinished claim and an expired record are reclaimed', async () => {
    const { db, ApiIdempotencyRecord } = dbModule;
    const { eq } = await import('drizzle-orm');
    const now = Date.now();

    const staleKey = crypto.randomUUID();
    await db.insert(ApiIdempotencyRecord).values({
      principal: `user:${appUserId}`,
      procedure: 'test.create',
      idempotencyKey: staleKey,
      requestHash: idempotency.hashIdempotentRequest({}),
      createdAt: new Date(now - idempotency.IDEMPOTENCY_STALE_CLAIM_MS - 1000),
      expiresAt: new Date(now + 60_000),
    });
    await expect(
      idempotency.withIdempotency(
        scope(staleKey),
        async () => 'ran',
        (s) => s,
      ),
    ).resolves.toBe('ran');

    const expiredKey = crypto.randomUUID();
    await db.insert(ApiIdempotencyRecord).values({
      principal: `user:${appUserId}`,
      procedure: 'test.create',
      idempotencyKey: expiredKey,
      requestHash: idempotency.hashIdempotentRequest({ other: true }),
      response: 'old',
      completedAt: new Date(now - 60_000),
      expiresAt: new Date(now - 1000),
    });
    await expect(
      idempotency.withIdempotency(
        scope(expiredKey),
        async () => 'new',
        (s) => s,
      ),
    ).resolves.toBe('new');

    const rows = await db
      .select()
      .from(ApiIdempotencyRecord)
      .where(eq(ApiIdempotencyRecord.idempotencyKey, expiredKey));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.response).toBe('new');
  });
});

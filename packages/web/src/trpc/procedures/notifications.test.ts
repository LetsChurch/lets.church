import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ where: vi.fn(), log: vi.fn() }));

vi.mock('@letschurch/db', () => ({
  db: { delete: () => ({ where: mocks.where }) },
  Notification: {},
  PushSubscription: {},
}));
vi.mock('drizzle-orm', async (original) => ({
  ...(await original<typeof import('drizzle-orm')>()),
  and: vi.fn(),
  eq: vi.fn(),
}));
vi.mock('@letschurch/temporal/util/notification-store', () => ({}));
vi.mock('@letschurch/temporal/util/notification-unsubscribe', () => ({}));
vi.mock('@/util/server-env', () => ({ imageUrl: vi.fn() }));
vi.mock('@/util/logger', () => ({
  default: { child: () => ({ error: mocks.log }) },
}));
vi.mock('../trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.context<{ session: { appUserId: string } }>().create();
  return { authProcedure: t.procedure, publicProcedure: t.procedure };
});

import { initTRPC, type TRPCError } from '@trpc/server';

import { notificationProcedures } from './notifications';

beforeEach(() => vi.clearAllMocks());

test('a failed query does not reveal the push endpoint', async () => {
  const endpoint = 'https://push.example.test/secret';
  mocks.where.mockRejectedValue(
    new Error(`Failed query: delete … params: ${endpoint}`, {
      cause: Object.assign(new Error('gone'), { code: '57P01' }),
    }),
  );
  const { unregisterPush } = notificationProcedures;
  const router = initTRPC.create().router as unknown as (
    procedures: object,
  ) => {
    createCaller: (ctx: object) => {
      unregisterPush: (input: { endpoint: string }) => Promise<never>;
    };
  };
  const caller = router({ unregisterPush }).createCaller({
    session: { appUserId: 'u' },
  });
  const error = await caller
    .unregisterPush({ endpoint })
    .catch((err: TRPCError) => err);
  expect(error.code).toBe('INTERNAL_SERVER_ERROR');
  expect(`${error.stack} ${error.cause}`).not.toContain('secret');
  expect(mocks.log).toHaveBeenCalledWith(
    { context: { code: '57P01' } },
    expect.any(String),
  );
});

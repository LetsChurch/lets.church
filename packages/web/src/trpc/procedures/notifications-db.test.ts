import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});
vi.mock('@/util/server-env', () => ({ imageUrl: () => null }));
vi.mock('../trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.context<{ session: { appUserId: string } }>().create();
  return { authProcedure: t.procedure, publicProcedure: t.procedure };
});

import { AppUser, Channel, db, Notification } from '@letschurch/db';
import { initTRPC } from '@trpc/server';
import { eq } from 'drizzle-orm';

import { notificationProcedures } from './notifications';

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== '1')(
  'marking notifications read',
  () => {
    const appUserId = randomUUID();
    const channelId = randomUUID();
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    const { markRead, markAllRead } = notificationProcedures;
    const router = initTRPC.create().router as unknown as (
      procedures: object,
    ) => {
      createCaller: (ctx: object) => {
        markRead: (input: { id: string; seenAt: Date }) => Promise<unknown>;
        markAllRead: (input: { upTo: Date }) => Promise<unknown>;
      };
    };
    const caller = router({ markRead, markAllRead }).createCaller({
      session: { appUserId },
    });
    const add = async (minute: number, inApp = true) => {
      const id = randomUUID();
      await db.insert(Notification).values({
        id,
        appUserId,
        kind: 'NEW_UPLOAD',
        channelId,
        inApp,
        dedupeKey: id,
        createdAt: at(minute),
      });
      return async () => {
        const [row] = await db
          .select({ readAt: Notification.readAt })
          .from(Notification)
          .where(eq(Notification.id, id));
        return { id, read: row!.readAt !== null };
      };
    };

    beforeAll(async () => {
      const updatedAt = new Date();
      await db.insert(AppUser).values({
        id: appUserId,
        username: `r-${appUserId}`.slice(0, 20),
        updatedAt,
      });
      await db.insert(Channel).values({
        id: channelId,
        name: 'x',
        slug: `r-${channelId}`,
        updatedAt,
      });
    });
    afterAll(async () => {
      await db.delete(Channel).where(eq(Channel.id, channelId));
      await db.delete(AppUser).where(eq(AppUser.id, appUserId));
    });

    test('not one that has grown since it was shown', async () => {
      const row = await add(5);
      const { id } = await row();
      await caller.markRead({ id, seenAt: at(4) });
      expect((await row()).read).toBe(false);
      await caller.markRead({ id, seenAt: at(5) });
      expect((await row()).read).toBe(true);
    });

    test('all that were shown, and nothing else', async () => {
      const shown = await add(10);
      const later = await add(11);
      const emailOnly = await add(9, false);
      await caller.markAllRead({ upTo: at(10) });
      expect((await shown()).read).toBe(true);
      expect((await later()).read).toBe(false);
      expect((await emailOnly()).read).toBe(false);
    });
  },
);

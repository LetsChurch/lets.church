import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import type { Context } from '@/trpc/context';

// CI's test job runs a migrated Postgres here. Without one these are skipped.
const databaseUrl = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? process.env.HOST_DATABASE_URL;
  process.env.DATABASE_URL = url ?? 'postgres://unused:unused@127.0.0.1:1/x';
  return url;
});

const temporal = vi.hoisted(() => ({
  startRetranscribe: vi.fn(),
  cancelRetranscribe: vi.fn(),
  getRetranscribeStatus: vi.fn(async () => null),
  getRetranscribeProgress: vi.fn(async () => null),
  startRestoreTranscript: vi.fn(),
}));
vi.mock('@/temporal', () => temporal);
vi.mock('../../trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.context<Context>().create();
  return { authProcedure: t.procedure, router: t.router };
});

import {
  AppUser,
  Channel,
  db,
  Retranscription,
  UploadRecord,
} from '@letschurch/db';
import { eq, inArray } from 'drizzle-orm';

import { adminRetranscribeRouter } from './admin-retranscribe';

const callerWith = (role: string) =>
  adminRetranscribeRouter.createCaller({
    session: { appUserId: 'u', appUser: { role } },
  } as unknown as Context);
const caller = callerWith('ADMIN');

const start = {
  mode: 'reconcile' as const,
  scope: { kind: 'all' as const },
  dryRun: true,
};

describe('starting a run', () => {
  test('only for site admins', async () => {
    for (const call of [
      callerWith('USER').start(start),
      callerWith('USER').cancel(),
      callerWith('USER').restore({ uploadRecordId: randomUUID() }),
      callerWith('USER').getStatus(),
      callerWith('USER').getSpeakerLoss({ scope: { kind: 'all' } }),
    ]) {
      await expect(call).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(temporal.startRetranscribe).not.toHaveBeenCalled();
  });

  test('passes on what was chosen, in English by default', async () => {
    await caller.start({ ...start, limit: 5 });
    expect(temporal.startRetranscribe).toHaveBeenLastCalledWith({
      ...start,
      limit: 5,
      languages: ['en'],
    });
  });

  test('says so when one is already running', async () => {
    temporal.startRetranscribe.mockRejectedValueOnce(
      Object.assign(new Error('x'), {
        name: 'WorkflowExecutionAlreadyStartedError',
      }),
    );
    await expect(caller.start(start)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
});

describe.skipIf(!databaseUrl)('results', () => {
  const userId = randomUUID();
  const channelId = randomUUID();
  const runId = randomUUID();
  const [kept, lost, busy] = [randomUUID(), randomUUID(), randomUUID()];

  beforeAll(async () => {
    const updatedAt = new Date();
    await db.insert(AppUser).values({
      id: userId,
      username: `admin-${userId}`,
      password: 'x',
      updatedAt,
    });
    await db
      .insert(Channel)
      .values({ id: channelId, name: 'C', slug: channelId, updatedAt });
    await db.insert(UploadRecord).values(
      [kept, lost, busy].map((id) => ({
        id,
        title: id,
        appUserId: userId,
        channelId,
        license: 'STANDARD' as const,
        visibility: 'PUBLIC' as const,
        storageLocation: 'idrive',
        variants: [],
        updatedAt,
      })),
    );
    const row = {
      runId,
      mode: 'reconcile' as const,
      dryRun: false,
      // Newest, whatever other tests add.
      startedAt: new Date('2099-01-01T00:00:00Z'),
    };
    await db.insert(Retranscription).values([
      { ...row, uploadRecordId: kept, status: 'done', stats: { matched: 1 } },
      {
        ...row,
        uploadRecordId: lost,
        status: 'held_back',
        reason: 'would lose an annotation',
      },
      { ...row, uploadRecordId: busy, status: 'running' },
    ]);
  });
  afterAll(async () => {
    await db
      .delete(UploadRecord)
      .where(inArray(UploadRecord.id, [kept, lost, busy]));
    await db.delete(Channel).where(eq(Channel.id, channelId));
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  test('counts each outcome and lists its uploads', async () => {
    const { runs } = await caller.getStatus();
    expect(runs[0]).toEqual({
      runId,
      mode: 'reconcile',
      dryRun: false,
      startedAt: new Date('2099-01-01T00:00:00Z'),
      counts: {
        running: 1,
        done: 1,
        checked: 0,
        held_back: 1,
        failed: 0,
        restored: 0,
      },
    });
    await expect(
      caller.getUploads({ runId, status: 'held_back' }),
    ).resolves.toEqual({
      pages: 1,
      uploads: [
        {
          id: lost,
          title: lost,
          channelId,
          channelName: 'C',
          reason: 'would lose an annotation',
          stats: null,
          restorable: false,
        },
      ],
    });
  });

  test("a touched-up upload can go back to Whisper's transcript", async () => {
    const touchUp = randomUUID();
    const startedAt = new Date('2098-01-01T00:00:00Z');
    await db.insert(Retranscription).values({
      runId: touchUp,
      uploadRecordId: kept,
      mode: 'touch-up',
      dryRun: false,
      status: 'done',
      stats: { restorable: true },
      startedAt,
    });
    const restorable = async (transcribingFinishedAt: Date | null) => {
      await db
        .update(UploadRecord)
        .set({ transcriptEngine: 'whisper', transcribingFinishedAt })
        .where(eq(UploadRecord.id, kept));
      const { uploads } = await caller.getUploads({
        runId: touchUp,
        status: 'done',
      });
      return uploads[0]?.restorable;
    };
    await expect(restorable(new Date('2026-01-01'))).resolves.toBe(true);
    // A failed reprocess hid it.
    await expect(restorable(null)).resolves.toBe(true);
    // Transcribed again since: the backup is no longer what it replaced.
    await expect(restorable(new Date('2098-01-02'))).resolves.toBe(false);
  });

  test('restores an upload unless it is being retranscribed', async () => {
    await caller.restore({ uploadRecordId: kept });
    expect(temporal.startRestoreTranscript).toHaveBeenCalledWith(kept);
    await expect(
      caller.restore({ uploadRecordId: busy }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(temporal.startRestoreTranscript).toHaveBeenCalledOnce();
  });

  test('changes only a channel that exists', async () => {
    await caller.setAlwaysWhisper({ channelId, alwaysWhisper: true });
    const channel = await db.query.Channel.findFirst({
      where: (t, { eq }) => eq(t.id, channelId),
    });
    expect(channel?.alwaysWhisper).toBe(true);
    await expect(
      caller.setAlwaysWhisper({ channelId: randomUUID(), alwaysWhisper: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller.start({
        ...start,
        scope: { kind: 'channel', channelSlug: 'no-such-channel' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

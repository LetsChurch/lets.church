import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const { headers } = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  return { headers: new Headers() };
});
vi.mock('@tanstack/react-start/server', () => ({
  getRequest: () => ({ headers }),
}));
// Only membership matters here, not the rest of the channel router.
vi.mock('./channels', async () => {
  const { z } = await import('zod');
  const { authProcedure } = await import('../../trpc');
  return {
    channelAdminProcedure: authProcedure.input(
      z.object({ channelId: z.string() }),
    ),
  };
});
vi.mock('../../trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.context<{ isSiteAdmin: boolean }>().create();
  return { authProcedure: t.procedure, router: t.router };
});

import {
  AppUser,
  Channel,
  db,
  SearchImpression,
  SearchLogEntry,
  TranscriptParagraph,
  UploadDownload,
  UploadRecord,
  UploadView,
  UploadViewSecond,
} from '@letschurch/db';
import { eq, inArray } from 'drizzle-orm';

import { analyticsRouter } from './analytics';

const integration = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!integration)('analytics queries', () => {
  const appUserId = randomUUID();
  const channelId = randomUUID();
  const otherChannelId = randomUUID();
  const uploadId = randomUUID();
  const logIds: string[] = [];
  // Called without tRPC's context types, which the mocks above leave out.
  const caller = analyticsRouter.createCaller({ isSiteAdmin: false } as never);

  const addView = async (
    hash: number,
    seconds: [number, number],
    view: Partial<typeof UploadView.$inferInsert> = {},
  ) => {
    const played = Array.from(
      { length: seconds[1] - seconds[0] },
      (_, i) => seconds[0] + i,
    );
    await db.insert(UploadView).values({
      uploadRecordId: uploadId,
      viewHash: BigInt(hash),
      playedSeconds: played.length,
      isPlay: played.length >= 10,
      ...view,
    });
    if (played.length > 0) {
      await db.insert(UploadViewSecond).values(
        played.map((second) => ({
          uploadRecordId: uploadId,
          viewHash: BigInt(hash),
          second,
        })),
      );
    }
  };
  const addSearch = async (
    query: string,
    searcher: number,
    userId?: string,
  ) => {
    const id = randomUUID();
    logIds.push(id);
    await db.insert(SearchLogEntry).values({ id, query, appUserId: userId });
    await db.insert(SearchImpression).values({
      uploadRecordId: uploadId,
      searchLogEntryId: id,
      surface: 'RESULTS',
      searcherHash: BigInt(searcher),
      segmentStarts: [100],
      // Runs past the end of the video.
      segmentEnds: [400],
    });
  };

  beforeAll(async () => {
    const updatedAt = new Date();
    await db.insert(AppUser).values({
      id: appUserId,
      username: `a-${appUserId}`.slice(0, 20),
      updatedAt,
    });
    await db.insert(Channel).values(
      [channelId, otherChannelId].map((id) => ({
        id,
        name: 'x',
        slug: `a-${id}`,
        updatedAt,
      })),
    );
    await db.insert(UploadRecord).values({
      id: uploadId,
      appUserId,
      channelId,
      title: 'Sermon',
      lengthSeconds: 200,
      visibility: 'PUBLIC',
      license: 'STANDARD',
      variants: [],
      storageLocation: 'default',
      updatedAt,
    });

    await db.insert(TranscriptParagraph).values([
      {
        uploadRecordId: uploadId,
        order: 0,
        start: 0,
        end: 100.5,
        text: 'The paragraph before.',
        words: [],
      },
      {
        uploadRecordId: uploadId,
        order: 1,
        start: 100.5,
        end: 200,
        text: 'Благодать вам и мир. '.repeat(20),
        words: [],
      },
    ]);

    // Six plays, one of them embedded and one from a search result.
    await addView(1, [0, 100]);
    await addView(2, [0, 10], { source: 'EMBED', trafficSource: 'EMBED' });
    await addView(3, [100, 120], { trafficSource: 'SEARCH', startSecond: 100 });
    await addView(4, [100, 120]);
    await addView(5, [100, 120]);
    await addView(6, [100, 120]);
    // Not plays: a page open, and someone who left within ten seconds.
    await addView(7, [0, 0]);
    await addView(8, [0, 9]);
    // Watched live, so there's no telling which part.
    await addView(10, [0, 0], { liveSeconds: 60, isPlay: true });
    // Too long ago for anything but all time.
    await addView(9, [0, 50], { createdAt: new Date('2020-01-01T00:00:00Z') });

    await db.insert(UploadDownload).values([
      { uploadRecordId: uploadId, kind: 'PODCAST', viewHash: 1n },
      { uploadRecordId: uploadId, kind: 'AUDIO', viewHash: 1n },
    ]);
    await addSearch('Amazing  Grace', 1);
    await addSearch('amazing grace ', 2);
    await addSearch('amazing grace', 3);
    // One person, however often, isn't enough to show a term.
    for (let i = 0; i < 4; i++) await addSearch('something private', 4);
    // Nor on different days, when their daily hash differs.
    for (let i = 5; i < 8; i++) await addSearch('my own name', i, appUserId);
  });

  afterAll(async () => {
    await db.delete(SearchLogEntry).where(inArray(SearchLogEntry.id, logIds));
    await db.delete(UploadRecord).where(eq(UploadRecord.id, uploadId));
    await db
      .delete(Channel)
      .where(inArray(Channel.id, [channelId, otherChannelId]));
    await db.delete(AppUser).where(eq(AppUser.id, appUserId));
  });

  test('site growth counts a processed public upload once', async () => {
    const admin = analyticsRouter.createCaller({ isSiteAdmin: true } as never);
    await expect(caller.getSiteGrowth({ range: '28d' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const before = await admin.getSiteGrowth({ range: '28d' });

    const id = randomUUID();
    const now = new Date();
    await db.insert(UploadRecord).values({
      id,
      appUserId,
      channelId,
      title: 'Processed',
      lengthSeconds: 3600,
      visibility: 'PUBLIC',
      license: 'STANDARD',
      variants: [],
      storageLocation: 'default',
      uploadFinalized: true,
      uploadFinalizedAt: now,
      transcodingFinishedAt: now,
      transcribingFinishedAt: now,
      uploadSizeBytes: 2_000_000_000n,
      updatedAt: now,
    });
    try {
      const after = await admin.getSiteGrowth({ range: '28d' });
      expect(after.growth.current).toEqual({
        ...before.growth.current,
        uploadsFinalized: before.growth.current.uploadsFinalized + 1,
        transcoded: before.growth.current.transcoded + 1,
        transcribed: before.growth.current.transcribed + 1,
      });
      expect(after.series.at(-1)?.transcoded).toBe(
        (before.series.at(-1)?.transcoded ?? 0) + 1,
      );
      expect(after.library).toMatchObject({
        processedUploads: before.library.processedUploads + 1,
        publicUploads: before.library.publicUploads + 1,
        originalBytes: before.library.originalBytes + 2e9,
        unmeasuredUploads: before.library.unmeasuredUploads + 1,
      });
      expect(after.library.publicSeconds).toBeCloseTo(
        before.library.publicSeconds + 3600,
      );
    } finally {
      await db.delete(UploadRecord).where(eq(UploadRecord.id, id));
    }
  });

  test('a channel counts plays, not page opens', async () => {
    const data = await caller.getChannel({ channelId, range: '90d' });
    expect(data.totals.current).toEqual({
      plays: 7,
      watchSeconds: 250,
      embedPlays: 1,
      timestampPlays: 1,
      recordingPlays: 6,
    });
    expect(data.series.at(-1)).toMatchObject({ plays: 7, watchSeconds: 250 });
    expect(data.downloads).toEqual({ podcast: 1, audio: 1, video: 0 });
    expect(data.search).toEqual({ results: 10, answers: 0, plays: 1 });
    expect(data.topUploads).toMatchObject([{ id: uploadId, plays: 7 }]);
    const all = await caller.getChannel({ channelId, range: 'all' });
    expect(all.totals.current.plays).toBe(8);
    expect(all.totals.previous).toBeNull();
  });

  test('a channel sees only search terms several people used', async () => {
    const { terms } = await caller.getChannel({ channelId, range: '90d' });
    expect(terms).toEqual({
      shown: [{ term: 'amazing grace', searches: 3 }],
      hidden: 2,
    });
  });

  test('one search is one searcher, however many ids it has', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const searchId = randomUUID();
    logIds.push(searchId);
    await db.insert(UploadRecord).values(
      ids.map((id) => ({
        id,
        appUserId,
        channelId: otherChannelId,
        visibility: 'PUBLIC' as const,
        license: 'STANDARD' as const,
        variants: [],
        storageLocation: 'default',
        updatedAt: new Date(),
      })),
    );
    try {
      await db
        .insert(SearchLogEntry)
        .values({ id: searchId, query: 'on the move' });
      await db.insert(SearchImpression).values(
        ids.map((id, i) => ({
          uploadRecordId: id,
          searchLogEntryId: searchId,
          surface: 'RESULTS' as const,
          searcherHash: BigInt(i),
          segmentStarts: [],
          segmentEnds: [],
        })),
      );
      const { terms } = await caller.getChannel({
        channelId: otherChannelId,
        range: '90d',
      });
      expect(terms).toEqual({ shown: [], hidden: 1 });
    } finally {
      await db.delete(UploadRecord).where(inArray(UploadRecord.id, ids));
    }
  });

  test('an upload has its plays and searches along its timeline', async () => {
    const data = await caller.getUpload({ channelId, uploadId, range: '90d' });
    // Parts of two seconds each.
    expect(data.played).toHaveLength(100);
    expect(data.played![0]!.value).toBe(2);
    expect(data.played![49]!.value).toBe(1);
    expect(data.played![50]!.value).toBe(4);
    expect(data.playedMoments[0]!.startSeconds).toBe(100);
    for (const [moment] of [data.playedMoments, data.searchedMoments]) {
      expect(moment!.text).toMatch(/^Благодать вам и мир\. .*…$/);
    }
    expect(data.retention).toBeNull();
    expect(data.searched).toHaveLength(100);
    expect(data.searched![49]!.value).toBe(0);
    expect(data.searched![99]!.value).toBe(10);
  });

  test("an upload isn't shown through another channel", async () => {
    await expect(
      caller.getUpload({ channelId: otherChannelId, uploadId, range: 'all' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('the whole site is for site admins', async () => {
    await expect(caller.getSite({ range: '90d' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const admin = analyticsRouter.createCaller({ isSiteAdmin: true } as never);
    const data = await admin.getSite({ range: '90d' });
    expect(data.totals.current.plays).toBeGreaterThanOrEqual(6);
    expect(data.audience.pageOpens).toBeGreaterThanOrEqual(8);
  });
});

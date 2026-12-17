import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  process.env.JWT_SECRET ??= '00'.repeat(64);
});
vi.mock('@/util/viewer-hash', () => ({ getViewerHash: async () => 1n }));

import {
  AppUser,
  Channel,
  db,
  SearchImpression,
  SearchLogEntry,
  UploadRecord,
} from '@letschurch/db';
import { eq } from 'drizzle-orm';

import {
  recordAnswerCitations,
  recordShownResults,
  signSearchReceipt,
} from './search-impressions';

const integration = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!integration)('search impressions', () => {
  const appUserId = randomUUID();
  const channelId = randomUUID();
  const uploadId = randomUUID();
  const deletedId = randomUUID();
  const searchLogId = randomUUID();
  const headers = new Headers({
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  });
  const recorded = async () =>
    (
      await db
        .select({ surface: SearchImpression.surface })
        .from(SearchImpression)
        .where(eq(SearchImpression.uploadRecordId, uploadId))
    ).map(({ surface }) => surface);

  beforeAll(async () => {
    const updatedAt = new Date();
    await db.insert(AppUser).values({
      id: appUserId,
      username: `i-${appUserId}`,
      password: 'x',
      updatedAt,
    });
    await db
      .insert(Channel)
      .values({ id: channelId, name: 'x', slug: `i-${channelId}`, updatedAt });
    await db.insert(UploadRecord).values({
      id: uploadId,
      appUserId,
      channelId,
      visibility: 'PUBLIC',
      license: 'STANDARD',
      variants: [],
      storageLocation: 'default',
      updatedAt,
    });
    await db.insert(SearchLogEntry).values({ id: searchLogId, query: 'grace' });
  });

  afterAll(async () => {
    await db.delete(SearchLogEntry).where(eq(SearchLogEntry.id, searchLogId));
    await db.delete(UploadRecord).where(eq(UploadRecord.id, uploadId));
    await db.delete(Channel).where(eq(Channel.id, channelId));
    await db.delete(AppUser).where(eq(AppUser.id, appUserId));
  });

  test('counts shown results once, without a video deleted since', async () => {
    const list = [uploadId, deletedId].map((id) => ({
      uploadId: id,
      segments: [],
    }));
    const show = async (query: string, receipt?: string) =>
      recordShownResults({
        receipt: receipt ?? (await signSearchReceipt(query, list)),
        searchLogId,
        headers,
        appUserId: null,
      });
    await show('another search');
    await show('grace', 'a.b.c');
    expect(await recorded()).toEqual([]);
    await show('grace');
    await show('grace');
    expect(await recorded()).toEqual(['RESULTS']);
  });

  test('keeps the passages of a later list of the same search', async () => {
    const show = async (
      segments: Array<{ startSeconds: number; endSeconds: number }>,
    ) => {
      await recordShownResults({
        receipt: await signSearchReceipt('grace', [{ uploadId, segments }]),
        searchLogId,
        headers,
        appUserId: null,
      });
      return db
        .select({
          starts: SearchImpression.segmentStarts,
          ends: SearchImpression.segmentEnds,
        })
        .from(SearchImpression)
        .where(eq(SearchImpression.uploadRecordId, uploadId));
    };
    const passage = { startSeconds: 60.5, endSeconds: 90 };
    expect(await show([passage])).toEqual([{ starts: [60], ends: [90] }]);
    expect(await show([])).toEqual([{ starts: [60], ends: [90] }]);
  });

  test("counts an answer's citations once, for its own search", async () => {
    const cite = (id: string, query: string) =>
      recordAnswerCitations(
        [uploadId, deletedId].map((u) => ({ id: u, startSeconds: 5 })),
        headers,
        null,
        { searchLogId: id, query },
      );
    await cite('x', 'grace');
    await cite(randomUUID(), 'grace');
    await cite(searchLogId, 'another search');
    expect(await recorded()).toEqual(['RESULTS']);
    await cite(searchLogId, 'grace ');
    await cite(searchLogId, 'grace');
    expect((await recorded()).toSorted()).toEqual(['ANSWER', 'RESULTS']);
  });

  test('never throws', async () => {
    const find = vi
      .spyOn(db.query.SearchLogEntry, 'findFirst')
      .mockImplementation((() => {
        throw new Error('connection lost');
      }) as never);
    await recordAnswerCitations(
      [{ id: uploadId, startSeconds: 5 }],
      headers,
      null,
      { searchLogId, query: 'grace' },
    );
    expect(find).toHaveBeenCalled();
    find.mockRestore();
  });
});

import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

// The db module parses DATABASE_URL on import, so load it after the test default.

const { AppUser, Channel, db, UploadList, UploadListEntry, UploadRecord } =
  await import('@letschurch/db');
const { findPlaylistUploadCandidates, findUploadSeries } =
  await import('./playlist-upload-candidates');

const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!runDatabaseTests)('playlist upload candidates', () => {
  const suffix = crypto.randomUUID();
  const now = Date.now();
  let userId: string;
  let channelId: string;
  let otherChannelId: string;
  // A plain playlist and another one, plus two series.
  const lists: Record<
    'playlist' | 'otherPlaylist' | 'series' | 'otherSeries',
    string
  > = { playlist: '', otherPlaylist: '', series: '', otherSeries: '' };
  const ids: Record<string, string> = {};

  // Each upload is one minute newer than the one before it.
  async function insertUpload(
    key: string,
    values: { title: string | null; channelId?: string; deletedAt?: Date },
  ) {
    const [{ id }] = await db
      .insert(UploadRecord)
      .values({
        appUserId: userId,
        channelId: values.channelId ?? channelId,
        title: values.title,
        deletedAt: values.deletedAt,
        license: 'STANDARD' as const,
        visibility: 'PUBLIC' as const,
        variants: [],
        storageLocation: 'idrive',
        createdAt: new Date(now + Object.keys(ids).length * 60_000),
        updatedAt: new Date(now),
      })
      .returning({ id: UploadRecord.id });
    ids[key] = id;
  }

  async function insertList(
    key: keyof typeof lists,
    type: 'PLAYLIST' | 'SERIES',
    title: string,
  ) {
    const [{ id }] = await db
      .insert(UploadList)
      .values({
        title,
        authorId: userId,
        channelId,
        type,
        updatedAt: new Date(),
      })
      .returning({ id: UploadList.id });
    lists[key] = id;
  }

  beforeAll(async () => {
    [{ userId }] = await db
      .insert(AppUser)
      .values({ username: `playlist-picker-${suffix}`, updatedAt: new Date() })
      .returning({ userId: AppUser.id });
    [{ channelId }, { channelId: otherChannelId }] = await db
      .insert(Channel)
      .values(
        ['a', 'b'].map((c) => ({
          name: `Playlist picker ${c}`,
          slug: `playlist-picker-${c}-${suffix}`,
          updatedAt: new Date(),
        })),
      )
      .returning({ channelId: Channel.id });
    await insertList('playlist', 'PLAYLIST', 'Favourites');
    await insertList('otherPlaylist', 'PLAYLIST', 'Also good');
    await insertList('series', 'SERIES', 'Ruth');
    await insertList('otherSeries', 'SERIES', 'Jonah');

    await insertUpload('jonah', { title: 'Jonah - BSB Audio' });
    await insertUpload('ruth', { title: 'Ruth 1' });
    await insertUpload('untitled', { title: null });
    await insertUpload('inPlaylist', { title: 'Jonah 2' });
    await insertUpload('inOtherPlaylist', { title: 'Jonah 3' });
    await insertUpload('deleted', {
      title: 'Jonah deleted',
      deletedAt: new Date(),
    });
    await insertUpload('otherChannel', {
      title: 'Jonah elsewhere',
      channelId: otherChannelId,
    });
    await insertUpload('percent', { title: '100% Grace' });

    await db.insert(UploadListEntry).values([
      {
        uploadListId: lists.playlist,
        uploadRecordId: ids.inPlaylist!,
        rank: 0,
      },
      // In a plain playlist and in the other series: the playlist entry must
      // not hide the series membership.
      {
        uploadListId: lists.otherPlaylist,
        uploadRecordId: ids.inOtherPlaylist!,
        rank: 0,
      },
      {
        uploadListId: lists.otherSeries,
        uploadRecordId: ids.inOtherPlaylist!,
        rank: 0,
      },
    ]);
  });

  afterAll(async () => {
    if (!userId) return;
    const listIds = Object.values(lists).filter(Boolean);
    await db
      .delete(UploadListEntry)
      .where(inArray(UploadListEntry.uploadListId, listIds));
    await db.delete(UploadList).where(inArray(UploadList.id, listIds));
    await db
      .delete(UploadRecord)
      .where(inArray(UploadRecord.channelId, [channelId, otherChannelId]));
    await db
      .delete(Channel)
      .where(inArray(Channel.id, [channelId, otherChannelId]));
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  async function find(
    args: Partial<Parameters<typeof findPlaylistUploadCandidates>[0]> = {},
  ) {
    const result = await findPlaylistUploadCandidates({
      channelId,
      playlistId: lists.playlist,
      ...args,
    });
    expect(result).not.toBeNull();
    return result!;
  }
  const idsOf = (result: { uploads: Array<{ id: string }> }) =>
    result.uploads.map((upload) => upload.id);

  describe('findPlaylistUploadCandidates', () => {
    test('returns null for a playlist outside the channel or that does not exist', async () => {
      const [{ id: foreignPlaylistId }] = await db
        .insert(UploadList)
        .values({
          title: 'Foreign',
          authorId: userId,
          channelId: otherChannelId,
          type: 'PLAYLIST' as const,
          updatedAt: new Date(),
        })
        .returning({ id: UploadList.id });
      try {
        expect(
          await findPlaylistUploadCandidates({
            channelId,
            playlistId: foreignPlaylistId,
          }),
        ).toBeNull();
        expect(
          await findPlaylistUploadCandidates({
            channelId,
            playlistId: crypto.randomUUID(),
          }),
        ).toBeNull();
      } finally {
        await db.delete(UploadList).where(eq(UploadList.id, foreignPlaylistId));
      }
    });

    test('lists the newest uploads first, without searching', async () => {
      const result = await find();

      expect(idsOf(result)).toEqual([
        ids.percent,
        ids.inOtherPlaylist,
        ids.untitled,
        ids.ruth,
        ids.jonah,
      ]);
      expect(result.hasMore).toBe(false);
      const untitled = result.uploads.find((u) => u.id === ids.untitled);
      expect(untitled?.title).toBeNull();
      expect(untitled?.createdAt).toBeInstanceOf(Date);
    });

    test("leaves out deleted uploads, other channels' uploads, and ones already in the playlist", async () => {
      const returned = idsOf(await find());

      expect(returned).not.toContain(ids.deleted);
      expect(returned).not.toContain(ids.otherChannel);
      expect(returned).not.toContain(ids.inPlaylist);
      // Membership of a different playlist doesn't hide an upload.
      expect(returned).toContain(ids.inOtherPlaylist);
    });

    test('narrows by a case-insensitive title search, ignoring surrounding spaces', async () => {
      expect(idsOf(await find({ search: '  jONAH ' }))).toEqual([
        ids.inOtherPlaylist,
        ids.jonah,
      ]);
    });

    test('finds untitled uploads with a search for "untitled"', async () => {
      expect(idsOf(await find({ search: 'Untit' }))).toEqual([ids.untitled]);
    });

    test('treats LIKE wildcards in the search literally', async () => {
      expect(idsOf(await find({ search: '%' }))).toEqual([ids.percent]);
      expect(idsOf(await find({ search: '_' }))).toEqual([]);
    });

    test('a blank search lists everything', async () => {
      expect((await find({ search: '   ' })).uploads).toHaveLength(5);
    });

    test('caps the rows and says when there are more', async () => {
      const capped = await find({ limit: 2 });
      expect(idsOf(capped)).toEqual([ids.percent, ids.inOtherPlaylist]);
      expect(capped.hasMore).toBe(true);

      const exact = await find({ limit: 5 });
      expect(exact.uploads).toHaveLength(5);
      expect(exact.hasMore).toBe(false);
    });

    test('for a series, names the other series an upload is already in', async () => {
      const result = await find({ playlistId: lists.series });
      const inOther = result.uploads.find((u) => u.id === ids.inOtherPlaylist);

      expect(inOther?.otherSeries).toEqual({
        id: lists.otherSeries,
        title: 'Jonah',
      });
      expect(
        result.uploads
          .filter((u) => u.id !== ids.inOtherPlaylist)
          .every((u) => u.otherSeries === null),
      ).toBe(true);
    });

    test("for a plain playlist, doesn't flag uploads in a series", async () => {
      const result = await find();
      expect(result.uploads.every((u) => u.otherSeries === null)).toBe(true);
    });
  });

  describe('findUploadSeries', () => {
    test('finds the series even when the upload is also in a plain playlist', async () => {
      expect(
        await findUploadSeries(ids.inOtherPlaylist!, lists.series),
      ).toEqual({ id: lists.otherSeries, title: 'Jonah' });
    });

    test('ignores the series being added to, and uploads in no series', async () => {
      expect(
        await findUploadSeries(ids.inOtherPlaylist!, lists.otherSeries),
      ).toBeNull();
      expect(await findUploadSeries(ids.inPlaylist!, lists.series)).toBeNull();
    });
  });
});

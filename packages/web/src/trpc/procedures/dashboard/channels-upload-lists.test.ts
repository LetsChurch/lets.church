import { eq, inArray } from 'drizzle-orm';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

import type { Context } from '@/trpc/context';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  process.env.ADMIN_EMAIL ??= 'admin@example.test';
  process.env.WEB_URL ??= 'http://localhost:3000';
});

const mocks = vi.hoisted(() => ({ deleteUpload: vi.fn() }));

// Starting the delete workflow is the only outside call these procedures make.
vi.mock('@/temporal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/temporal')>()),
  deleteUpload: mocks.deleteUpload,
}));

// The db module parses DATABASE_URL on import, so load it after the test default.

const {
  AppUser,
  Channel,
  ChannelMembership,
  db,
  UploadList,
  UploadListEntry,
  UploadRecord,
} = await import('@letschurch/db');
const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

// The router module reads Temporal and app settings on import, which a plain
// unit run doesn't have; load it only when these tests run.
const channelsRouter = runDatabaseTests
  ? (await import('./channels')).channelRouter
  : (undefined as never);

describe.skipIf(!runDatabaseTests)('channel upload lists and deletes', () => {
  const suffix = crypto.randomUUID();
  let adminId: string;
  let viewerId: string;
  let channelId: string;
  const lists: Record<'playlist' | 'series' | 'otherSeries', string> = {
    playlist: '',
    series: '',
    otherSeries: '',
  };
  const ids: Record<string, string> = {};

  const caller = (appUserId: string) =>
    channelsRouter.createCaller({
      isSiteAdmin: false,
      req: new Request('http://localhost/trpc'),
      resHeaders: new Headers(),
      session: { appUserId, appUser: { id: appUserId } },
    } as unknown as Context);

  async function insertUpload(key: string, title: string) {
    const [{ id }] = await db
      .insert(UploadRecord)
      .values({
        appUserId: adminId,
        channelId,
        title,
        license: 'STANDARD' as const,
        visibility: 'PUBLIC' as const,
        variants: [],
        storageLocation: 'idrive',
        updatedAt: new Date(),
      })
      .returning({ id: UploadRecord.id });
    ids[key] = id;
  }

  beforeAll(async () => {
    [{ id: adminId }, { id: viewerId }] = await db
      .insert(AppUser)
      .values(
        ['admin', 'viewer'].map((role) => ({
          username: `lists-${role}-${suffix}`,
          updatedAt: new Date(),
        })),
      )
      .returning({ id: AppUser.id });
    [{ channelId }] = await db
      .insert(Channel)
      .values({
        name: 'Upload lists',
        slug: `upload-lists-${suffix}`,
        updatedAt: new Date(),
      })
      .returning({ channelId: Channel.id });
    await db.insert(ChannelMembership).values([
      { appUserId: adminId, channelId, isAdmin: true, updatedAt: new Date() },
      // A member who can view the channel dashboard but not edit.
      { appUserId: viewerId, channelId, updatedAt: new Date() },
    ]);
    for (const [key, type, title] of [
      ['playlist', 'PLAYLIST', 'Favourites'],
      ['series', 'SERIES', 'Ruth'],
      ['otherSeries', 'SERIES', 'Jonah'],
    ] as const) {
      const [{ id }] = await db
        .insert(UploadList)
        .values({
          title,
          authorId: adminId,
          channelId,
          type,
          updatedAt: new Date(),
        })
        .returning({ id: UploadList.id });
      lists[key] = id;
    }

    await insertUpload('doomed', 'Doomed');
    await insertUpload('kept', 'Kept');
    await insertUpload('jonah', 'Jonah 1');

    await db.insert(UploadListEntry).values([
      { uploadListId: lists.playlist, uploadRecordId: ids.doomed!, rank: 0 },
      { uploadListId: lists.playlist, uploadRecordId: ids.kept!, rank: 1 },
      // In a plain playlist and a series.
      { uploadListId: lists.playlist, uploadRecordId: ids.jonah!, rank: 2 },
      { uploadListId: lists.otherSeries, uploadRecordId: ids.jonah!, rank: 0 },
    ]);
  });

  afterAll(async () => {
    if (!adminId) return;
    const listIds = Object.values(lists).filter(Boolean);
    await db
      .delete(UploadListEntry)
      .where(inArray(UploadListEntry.uploadListId, listIds));
    await db.delete(UploadList).where(inArray(UploadList.id, listIds));
    await db.delete(UploadRecord).where(eq(UploadRecord.channelId, channelId));
    await db
      .delete(ChannelMembership)
      .where(eq(ChannelMembership.channelId, channelId));
    await db.delete(Channel).where(eq(Channel.id, channelId));
    await db.delete(AppUser).where(inArray(AppUser.id, [adminId, viewerId]));
  });

  beforeEach(() => {
    mocks.deleteUpload.mockReset();
    mocks.deleteUpload.mockResolvedValue(undefined);
  });

  describe('deleteUploadRecord', () => {
    test('leaves the upload untouched when the delete workflow fails to start', async () => {
      mocks.deleteUpload.mockRejectedValueOnce(new Error('Temporal down'));

      await expect(
        caller(adminId).deleteUploadRecord({ channelId, uploadId: ids.kept! }),
      ).rejects.toThrow('Temporal down');

      const [row] = await db
        .select({ deletedAt: UploadRecord.deletedAt })
        .from(UploadRecord)
        .where(eq(UploadRecord.id, ids.kept!));
      expect(row?.deletedAt).toBeNull();
    });

    test('tombstones the upload as soon as the delete workflow starts', async () => {
      await caller(adminId).deleteUploadRecord({
        channelId,
        uploadId: ids.doomed!,
      });

      expect(mocks.deleteUpload).toHaveBeenCalledWith(ids.doomed);
      const [row] = await db
        .select({
          deletedAt: UploadRecord.deletedAt,
          visibility: UploadRecord.visibility,
        })
        .from(UploadRecord)
        .where(eq(UploadRecord.id, ids.doomed!));
      expect(row?.deletedAt).toBeInstanceOf(Date);
      expect(row?.visibility).toBe('PRIVATE');
    });
  });

  // These run after the tombstone above: "doomed" is deleted but its rows
  // remain until the (mocked) workflow would remove them.
  describe('lists and counts leave out a tombstoned upload', () => {
    test('uploads list and its total', async () => {
      const { uploads, pagination } = await caller(adminId).getChannelUploads({
        channelId,
        page: 1,
        limit: 20,
      });
      expect(uploads.map((u) => u.id).sort()).toEqual(
        [ids.kept, ids.jonah].sort(),
      );
      expect(pagination.totalCount).toBe(2);
    });

    test('channel dashboard upload count', async () => {
      const details = await caller(adminId).getChannelDetails({ channelId });
      expect(details._count.uploadRecords).toBe(2);
    });

    test('playlist upload counts', async () => {
      const playlists = await caller(adminId).getChannelPlaylists({
        channelId,
      });
      const counts = Object.fromEntries(
        playlists.map((p) => [p.id, p._count.uploads]),
      );
      expect(counts[lists.playlist]).toBe(2);
    });

    test('playlist details', async () => {
      const playlist = await caller(adminId).getPlaylistDetails({
        channelId,
        playlistId: lists.playlist,
      });
      expect(playlist.uploads.map((entry) => entry.upload.id)).toEqual([
        ids.kept,
        ids.jonah,
      ]);
      expect(playlist.uploads[0]!.upload).not.toHaveProperty('deletedAt');
    });
  });

  describe('addToPlaylist', () => {
    test('refuses a deleted upload', async () => {
      await expect(
        caller(adminId).addToPlaylist({
          channelId,
          playlistId: lists.series,
          uploadId: ids.doomed!,
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    test('refuses an upload in another series, naming it, even when it is also in a playlist', async () => {
      await expect(
        caller(adminId).addToPlaylist({
          channelId,
          playlistId: lists.series,
          uploadId: ids.jonah!,
        }),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Upload already belongs to the series "Jonah"',
      });
    });
  });

  describe('getPlaylistUploadCandidates', () => {
    test('lists candidates, flagging uploads in another series', async () => {
      const { uploads } = await caller(adminId).getPlaylistUploadCandidates({
        channelId,
        playlistId: lists.series,
      });
      expect(
        Object.fromEntries(uploads.map((u) => [u.id, u.otherSeries?.title])),
      ).toEqual({ [ids.kept!]: undefined, [ids.jonah!]: 'Jonah' });
    });

    test("is NOT_FOUND for a playlist that isn't the channel's", async () => {
      await expect(
        caller(adminId).getPlaylistUploadCandidates({
          channelId,
          playlistId: crypto.randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    test("is FORBIDDEN for a member who can't edit", async () => {
      await expect(
        caller(viewerId).getPlaylistUploadCandidates({
          channelId,
          playlistId: lists.playlist,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });
});

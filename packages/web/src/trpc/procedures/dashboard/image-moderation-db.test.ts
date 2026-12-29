import { randomUUID } from 'node:crypto';

import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
});

const { Channel, db, ImageModeration, UploadRecord, AppUser } =
  await import('@letschurch/db');
const {
  countImages,
  imageModerationFilters,
  selectImageChannels,
  selectImages,
  takeDownImage,
} = await import('./image-moderation');

const integration = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

describe.skipIf(!integration)('image moderation queries', () => {
  const channelId = randomUUID();
  const appUserId = randomUUID();
  const uploadId = randomUUID();
  const thumbnail = `${uploadId}/thumbnail-x.png`;
  const cover = `${channelId}/channelCover-x.png`;
  const avatar = `${appUserId}/profileAvatar-x.png`;
  const paths = [thumbnail, cover, avatar];
  const now = new Date();
  const input = { status: 'PENDING', page: 1, q: channelId } as const;

  const queue = async (q: string) =>
    (await selectImages(db, { ...input, q }, { limit: 25, offset: 0 })).map(
      (r) => ({ path: r.path, location: r.location }),
    );

  const clean = async () => {
    await db
      .delete(ImageModeration)
      .where(inArray(ImageModeration.path, paths));
    await db.delete(UploadRecord).where(eq(UploadRecord.id, uploadId));
    await db.delete(Channel).where(eq(Channel.id, channelId));
    await db.delete(AppUser).where(eq(AppUser.id, appUserId));
  };

  beforeEach(async () => {
    await clean();
    await db.insert(AppUser).values({
      id: appUserId,
      username: `u${appUserId.slice(0, 8)}`,
      password: 'x',
      avatarPath: avatar,
      avatarLocation: 'user-loc',
      updatedAt: now,
    });
    await db.insert(Channel).values({
      id: channelId,
      name: `Channel ${channelId}`,
      slug: channelId,
      coverPath: cover,
      coverLocation: 'cover-loc',
      updatedAt: now,
    });
    await db.insert(UploadRecord).values({
      id: uploadId,
      title: 'Romans 8',
      license: 'STANDARD',
      visibility: 'PUBLIC',
      variants: [],
      channelId,
      appUserId,
      storageLocation: 'upload-loc',
      defaultThumbnailPath: 'frame.jpg',
      overrideThumbnailPath: thumbnail,
      overrideThumbnailBlurhash: 'b',
      customThumbnailPath: thumbnail,
      customThumbnailBlurhash: 'b',
      updatedAt: now,
    });
    const screen = {
      status: 'PENDING' as const,
      policyVersion: 'p',
      screenModel: 'm',
      screenDecision: 'reject',
      screenDecisionProbabilities: { allow: 0.1 },
      screenAreas: { obscene: 0.9 },
      screenedAt: now,
      updatedAt: now,
    };
    await db.insert(ImageModeration).values([
      {
        ...screen,
        path: thumbnail,
        imageType: 'THUMBNAIL',
        uploadRecordId: uploadId,
      },
      { ...screen, path: cover, imageType: 'CHANNEL_COVER', channelId },
      { ...screen, path: avatar, imageType: 'PROFILE_AVATAR', appUserId },
    ]);
  });
  afterAll(clean);

  test('finds each image with where it is stored', async () => {
    // A channel's images include its uploads' thumbnails.
    expect(await queue(channelId)).toEqual(
      expect.arrayContaining([
        { path: cover, location: 'cover-loc' },
        { path: thumbnail, location: 'upload-loc' },
      ]),
    );
    expect(await queue(`@u${appUserId.slice(0, 8)}`)).toEqual([
      { path: avatar, location: 'user-loc' },
    ]);
  });

  test('a replaced image leaves the queue and its counts', async () => {
    await db
      .update(Channel)
      .set({ coverPath: 'other.png' })
      .where(eq(Channel.id, channelId));
    expect(await queue(channelId)).toEqual([
      { path: thumbnail, location: 'upload-loc' },
    ]);
    expect(await countImages(db, imageModerationFilters(input))).toEqual([
      { status: 'PENDING', count: 1 },
    ]);
  });

  test('a replaced thumbnail stays listed until it is removed', async () => {
    const replacement = {
      overrideThumbnailPath: 'new.png',
      overrideThumbnailBlurhash: 'n',
      customThumbnailPath: 'new.png',
      customThumbnailBlurhash: 'n',
    };
    await db
      .update(UploadRecord)
      .set(replacement)
      .where(eq(UploadRecord.id, uploadId));
    const page = { limit: 25, offset: 0 };
    const q = { ...input, q: 'Romans 8' };
    expect(await selectImages(db, q, page)).toMatchObject([
      { path: thumbnail, location: 'upload-loc', replaced: true },
    ]);

    // As resolveImage does: confirmed first, then taken down.
    await db
      .update(ImageModeration)
      .set({ status: 'ACTIONED' })
      .where(eq(ImageModeration.path, thumbnail));
    expect(await takeDownImage(db, thumbnail)).toEqual({
      path: thumbnail,
      location: 'upload-loc',
    });
    const [row] = await db
      .select()
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadId));
    expect(row).toMatchObject(replacement);
    expect(
      await selectImages(db, { ...q, status: 'ACTIONED' }, page),
    ).toMatchObject([{ path: thumbnail, location: null }]);
  });

  test('a deleted upload’s thumbnail is neither listed nor removed', async () => {
    await db
      .update(UploadRecord)
      .set({ deletedAt: now, overrideThumbnailPath: 'new.png' })
      .where(eq(UploadRecord.id, uploadId));
    expect(await queue('Romans 8')).toEqual([]);
    expect(await takeDownImage(db, thumbnail)).toBeNull();
  });

  test('a deleted user’s avatar stays listed, and can be removed', async () => {
    // It still shows beside their comments.
    await db
      .update(AppUser)
      .set({ deletedAt: now })
      .where(eq(AppUser.id, appUserId));
    expect(await queue(`@u${appUserId.slice(0, 8)}`)).toEqual([
      { path: avatar, location: 'user-loc' },
    ]);
    expect(await takeDownImage(db, avatar)).toEqual({
      path: avatar,
      location: 'user-loc',
    });
  });

  test('the channel filter counts what the list shows', async () => {
    const count = async (status: 'PENDING' | 'ACTIONED') =>
      (await selectImageChannels(db, status)).find((c) => c.id === channelId)
        ?.count;
    expect(await count('PENDING')).toBe(2);
    await takeDownImage(db, cover);
    await db
      .update(ImageModeration)
      .set({ status: 'ACTIONED' })
      .where(eq(ImageModeration.path, cover));
    expect(await count('PENDING')).toBe(1);
    expect(await count('ACTIONED')).toBe(1);
  });

  test('a custom image still kept behind another choice stays listed', async () => {
    await db
      .update(UploadRecord)
      .set({ overrideThumbnailPath: 'frame-2.jpg' })
      .where(eq(UploadRecord.id, uploadId));
    expect((await queue('Romans 8')).map((r) => r.path)).toContain(thumbnail);
    // Taking it down leaves the current choice alone.
    await takeDownImage(db, thumbnail);
    const [row] = await db
      .select()
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadId));
    expect(row).toMatchObject({
      overrideThumbnailPath: 'frame-2.jpg',
      overrideThumbnailBlurhash: 'b',
      customThumbnailPath: null,
      customThumbnailBlurhash: null,
    });
  });

  test('taking a thumbnail down falls back to the automatic one', async () => {
    expect(await takeDownImage(db, thumbnail)).toEqual({
      path: thumbnail,
      location: 'upload-loc',
    });
    const [row] = await db
      .select()
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadId));
    expect(row).toMatchObject({
      defaultThumbnailPath: 'frame.jpg',
      overrideThumbnailPath: null,
      overrideThumbnailBlurhash: null,
      customThumbnailPath: null,
    });
  });

  test('it does so even after the channel default was chosen before it', async () => {
    await db
      .update(UploadRecord)
      .set({
        defaultThumbnailPath: null,
        autoThumbnailPath: 'frame.jpg',
        autoThumbnailBlurhash: 'f',
      })
      .where(eq(UploadRecord.id, uploadId));
    await takeDownImage(db, thumbnail);
    const [row] = await db
      .select()
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadId));
    expect(row).toMatchObject({
      overrideThumbnailPath: null,
      defaultThumbnailPath: 'frame.jpg',
      defaultThumbnailBlurhash: 'f',
    });
  });

  test('taking a cover or avatar down clears only that image', async () => {
    await takeDownImage(db, cover);
    await takeDownImage(db, avatar);
    const [channel] = await db
      .select()
      .from(Channel)
      .where(eq(Channel.id, channelId));
    const [user] = await db
      .select()
      .from(AppUser)
      .where(eq(AppUser.id, appUserId));
    expect([channel?.coverPath, channel?.coverLocation]).toEqual([null, null]);
    expect([user?.avatarPath, user?.avatarLocation]).toEqual([null, null]);
    expect(channel?.name).toBe(`Channel ${channelId}`);
  });
});

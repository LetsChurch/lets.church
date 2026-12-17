import { createECDH, randomBytes, randomUUID } from 'node:crypto';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  process.env.PASSWORDLESS_EMAIL_ENCRYPTION_KEY = `test:${Buffer.alloc(32, 1).toString('base64url')}`;
  process.env.WEB_URL = 'https://example.test';
});

const sendEmail = vi.hoisted(() => vi.fn());
const safeFetch = vi.hoisted(() => vi.fn());
const wake = vi.hoisted(() => ({
  wakeAnnouncer: vi.fn(),
  wakeDelivery: vi.fn(),
}));
const jev = vi.hoisted(() => ({ configured: vi.fn(() => false) }));
vi.mock('../../util/jev', () => ({ isJevConfigured: jev.configured }));
vi.mock('./send-email', () => ({ default: sendEmail }));
const client = vi.hoisted(() => ({ signalAnnounceUpload: vi.fn() }));
vi.mock('../../client', () => client);
vi.mock('../../util/notification-wake', () => wake);
vi.mock('../../util/import/safe-url', () => ({ safeFetch }));

import {
  AppSession,
  AppUser,
  AppUserEmail,
  Channel,
  ChannelMembership,
  ChannelSubscription,
  CommentModeration,
  db,
  Notification,
  PushSubscription,
  UploadModeration,
  UploadRecord,
  UploadUserComment,
} from '@letschurch/db';
import { decryptPayload } from '@letschurch/util/server/encrypted-payload';
import { and, eq, inArray } from 'drizzle-orm';
import { generateVAPIDKeys } from 'web-push';

import {
  notificationSubjects,
  notifyAboutComment,
  notifyAboutFailure,
  setNotificationChannels,
  visibleNotification,
  withNotificationQueue,
} from '../../util/notification-store';
import { nextDigestAt } from '../../util/notifications';
import {
  announceChannel,
  announceNewUploads,
  announceUpload,
} from './announce-new-uploads';
import createUploadRecord from './create-upload-record';
import {
  deliverNotificationEmails,
  getNextNotificationDue,
} from './deliver-notification-emails';
import { deliverNotificationPushes } from './deliver-notification-pushes';
import { publishScheduledUpload } from './scheduled-publish';
import updateUploadRecord from './update-upload-record';

const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== '1')(
  'notifications',
  () => {
    const uploader = randomUUID();
    const follower = randomUUID();
    const other = randomUUID();
    const users = [uploader, follower, other];
    const channelId = randomUUID();

    const addUpload = async (
      values: Partial<typeof UploadRecord.$inferInsert> = {},
    ) => {
      const id = randomUUID();
      await db.insert(UploadRecord).values({
        id,
        title: `Upload ${id}`,
        appUserId: uploader,
        channelId,
        license: 'STANDARD',
        visibility: 'PUBLIC',
        storageLocation: 'idrive',
        variants: [],
        transcodingFinishedAt: new Date(),
        updatedAt: new Date(),
        ...values,
      });
      return id;
    };
    const addComment = async (
      uploadRecordId: string,
      authorId: string,
      replyingToId?: string,
    ) => {
      const id = randomUUID();
      await db.insert(UploadUserComment).values({
        id,
        uploadRecordId,
        authorId,
        replyingToId,
        text: 'Amen',
        updatedAt: new Date(),
      });
      await notifyAboutComment(id);
      return id;
    };
    const sweep = async () => {
      while ((await announceNewUploads({ channelId })) > 0);
    };
    const inboxOf = (appUserId: string) =>
      db
        .select()
        .from(Notification)
        .where(eq(Notification.appUserId, appUserId));
    const visibleTo = (appUserId: string) =>
      notificationSubjects().where(
        and(eq(Notification.appUserId, appUserId), visibleNotification),
      );
    const makeDue = () =>
      db
        .update(Notification)
        .set({ emailDueAt: new Date(Date.now() - 1000) })
        .where(inArray(Notification.appUserId, users));
    const sentTo = (appUserId: string) =>
      sendEmail.mock.calls
        .map(([input]) => JSON.parse(decryptPayload(input.payload)))
        .filter((email) => email.to === `${appUserId}@example.test`);

    beforeAll(async () => {
      const now = new Date();
      await db.insert(AppUser).values(
        users.map((id) => ({
          id,
          username: `n-${id}`.slice(0, 20),
          updatedAt: now,
        })),
      );
      await db.insert(AppUserEmail).values(
        users.map((id) => ({
          appUserId: id,
          email: `${id}@example.test`,
          verifiedAt: now,
        })),
      );
      await db.insert(Channel).values({
        id: channelId,
        name: 'Test channel',
        slug: `n-${channelId}`,
        approvedAt: now,
        updatedAt: now,
      });
      await db.insert(ChannelMembership).values({
        channelId,
        appUserId: uploader,
        isAdmin: true,
        updatedAt: now,
      });
      await db
        .insert(ChannelSubscription)
        .values(
          [uploader, follower].map((appUserId) => ({ appUserId, channelId })),
        );
    });

    beforeEach(async () => {
      sendEmail.mockReset().mockResolvedValue(undefined);
      await db
        .delete(UploadRecord)
        .where(eq(UploadRecord.channelId, channelId));
      await db
        .delete(Notification)
        .where(inArray(Notification.appUserId, users));
    });

    afterAll(async () => {
      await db
        .delete(UploadRecord)
        .where(eq(UploadRecord.channelId, channelId));
      await db.delete(Channel).where(eq(Channel.id, channelId));
      await db.delete(AppUser).where(inArray(AppUser.id, users));
    });

    test('announces an upload once, to followers but not its uploader', async () => {
      const id = await addUpload();
      await sweep();
      await sweep();
      expect(await inboxOf(follower)).toMatchObject([
        {
          kind: 'NEW_UPLOAD',
          uploadRecordIds: [id],
          inApp: true,
          emailDueAt: null,
          pushDueAt: null,
        },
      ]);
      expect(await inboxOf(uploader)).toEqual([]);
    });

    test('announces one upload, and says how long to wait for another', async () => {
      const ready = await addUpload();
      const since = new Date(Date.now() - 0.5 * DAY);
      const draft = await addUpload({
        awaitingDetails: true,
        announceableSince: since,
      });
      expect(await announceUpload(draft)).toEqual({
        waitUntil: new Date(since.getTime() + DAY).toISOString(),
        announced: false,
      });
      expect(await inboxOf(follower)).toEqual([]);
      expect(await announceUpload(ready)).toEqual({
        waitUntil: null,
        announced: true,
      });
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [ready] },
      ]);
      // As a retry would find it.
      expect(await announceUpload(ready)).toMatchObject({ announced: true });
      // Settled, deleted, gone.
      for (const id of [
        await addUpload({ announcement: 'SUPPRESSED' }),
        await addUpload({ deletedAt: new Date() }),
        randomUUID(),
      ]) {
        expect(await announceUpload(id)).toEqual({
          waitUntil: null,
          announced: false,
        });
      }
    });

    test('gives up on an upload that is not public in time', async () => {
      const stateOf = async (id: string) =>
        (
          await db
            .select({ state: UploadRecord.announcement })
            .from(UploadRecord)
            .where(eq(UploadRecord.id, id))
        )[0]!.state;
      const ago = (days: number) => new Date(Date.now() - days * DAY);

      const draft = await addUpload({
        visibility: 'PRIVATE',
        createdAt: ago(29),
        publishedAt: ago(29),
      });
      expect(await announceUpload(draft)).toEqual({
        waitUntil: expect.any(String),
        announced: false,
      });
      // Made public too late, whichever path finds it.
      const old = { createdAt: ago(31), publishedAt: ago(31) };
      const late = await addUpload(old);
      const alsoLate = await addUpload(old);
      expect(await announceUpload(late)).toEqual({
        waitUntil: null,
        announced: false,
      });
      await sweep();
      expect(await stateOf(late)).toBe('SUPPRESSED');
      expect(await stateOf(alsoLate)).toBe('SUPPRESSED');
      expect(await inboxOf(follower)).toEqual([]);

      // Scheduled for later, and published on that schedule.
      const scheduledPublishAt = new Date(Date.now() + 5 * DAY);
      const scheduled = await addUpload({
        ...old,
        visibility: 'PRIVATE',
        scheduledPublishAt,
      });
      expect(await announceUpload(scheduled)).toEqual({
        waitUntil: new Date(
          scheduledPublishAt.getTime() + 30 * DAY,
        ).toISOString(),
        announced: false,
      });
      const published = await addUpload({ ...old, publishedAt: new Date() });
      // Public in time, and only waiting for its details.
      const waiting = await addUpload({
        ...old,
        awaitingDetails: true,
        announceableSince: new Date(Date.now() - 1.5 * DAY),
      });
      expect((await announceUpload(published)).announced).toBe(true);
      expect((await announceUpload(waiting)).announced).toBe(true);
    });

    test("announces a channel's ready uploads and wakes the rest", async () => {
      const ready = await addUpload();
      const draft = await addUpload({ visibility: 'PRIVATE' });
      await addUpload({ announcement: 'SUPPRESSED' });
      client.signalAnnounceUpload.mockClear();
      await announceChannel(channelId);
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [ready] },
      ]);
      expect(
        client.signalAnnounceUpload.mock.calls.map(([id]) => id).sort(),
      ).toEqual([ready, draft].sort());
    });

    test('announces uploads published together in one notification', async () => {
      const ids = await Promise.all([1, 2, 3, 4, 5].map(() => addUpload()));
      await Promise.all(ids.map((id) => announceUpload(id)));
      const [notification, ...rest] = await inboxOf(follower);
      expect(rest).toEqual([]);
      expect([...notification!.uploadRecordIds!].sort()).toEqual(ids.sort());
      // Later than before, so marking the earlier state read leaves it unread.
      await announceUpload(await addUpload());
      const [later] = await inboxOf(follower);
      expect(later!.createdAt.getTime()).toBeGreaterThan(
        notification!.createdAt.getTime(),
      );
    });

    test('retries an upload that was being edited', async () => {
      const id = await addUpload();
      await db.transaction(async (tx) => {
        await tx
          .select({ id: UploadRecord.id })
          .from(UploadRecord)
          .where(eq(UploadRecord.id, id))
          .for('update');
        await expect(announceNewUploads({ channelId })).rejects.toThrow(
          'being edited',
        );
      });
      await sweep();
      expect(await inboxOf(follower)).toHaveLength(1);
    });

    test('a new transcode starts its wait over', async () => {
      const id = await addUpload({ announceableSince: new Date() });
      await updateUploadRecord(id, { transcodingFinishedAt: null });
      const [row] = await db
        .select({ since: UploadRecord.announceableSince })
        .from(UploadRecord)
        .where(eq(UploadRecord.id, id));
      expect(row!.since).toBeNull();
    });

    test('a retried scheduled publish says it was done', async () => {
      const at = new Date(Date.now() - 1000);
      const id = await addUpload({
        visibility: 'PRIVATE',
        scheduledPublishAt: at,
        scheduledVisibility: 'PUBLIC',
      });
      const publish = () => publishScheduledUpload(id, at.toISOString());
      expect(await publish()).toBe(true);
      expect(await publish()).toBe(true);
      await db.delete(UploadRecord).where(eq(UploadRecord.id, id));
      expect(await publish()).toBe(false);
    });

    test('announcing and delivering take turns', async () => {
      const id = await addUpload();
      const finished: string[] = [];
      let work: Promise<unknown>[] = [];
      await withNotificationQueue(async () => {
        work = [
          announceUpload(id).then(() => finished.push('announce')),
          deliverNotificationPushes().then(() => finished.push('push')),
        ];
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(finished).toEqual([]);
      });
      await Promise.all(work);
      expect(finished.sort()).toEqual(['announce', 'push']);
    });

    test('wakes the announcer when an upload becomes playable or public', async () => {
      const id = await addUpload({
        visibility: 'PRIVATE',
        transcodingFinishedAt: null,
      });
      wake.wakeAnnouncer.mockClear();
      await updateUploadRecord(id, { transcodingProgress: 0.5 });
      expect(wake.wakeAnnouncer).not.toHaveBeenCalled();
      await updateUploadRecord(id, { transcodingFinishedAt: new Date() });
      expect(wake.wakeAnnouncer).toHaveBeenCalledWith(id);
      await updateUploadRecord(id, { transcribingFinishedAt: new Date() });
      await updateUploadRecord(id, {
        transcribingStartedAt: null,
        transcribingFinishedAt: null,
      });
      await updateUploadRecord(id, { visibility: 'PUBLIC' });
      expect(wake.wakeAnnouncer).toHaveBeenCalledTimes(4);
    });

    test('says when the next push or email is due', async () => {
      await setNotificationChannels(follower, 'COMMENT_REPLY', { email: true });
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      await addComment(upload, follower);
      const [row] = await inboxOf(uploader);
      const at = (ms: number) => new Date(Date.now() - 9 * DAY + ms);
      const setDue = (emailDueAt: Date | null, pushDueAt: Date | null) =>
        db
          .update(Notification)
          .set({ emailDueAt, pushDueAt })
          .where(eq(Notification.id, row!.id));
      const [first, second] = [at(0), at(1000)];
      await setDue(second, first);
      expect(await getNextNotificationDue()).toBe(first.toISOString());
      await setDue(first, null);
      expect(await getNextNotificationDue()).toBe(first.toISOString());
    });

    test('waits until the upload is public and playable', async () => {
      const id = await addUpload({
        visibility: 'PRIVATE',
        transcodingFinishedAt: null,
      });
      await sweep();
      await db
        .update(UploadRecord)
        .set({ visibility: 'PUBLIC' })
        .where(eq(UploadRecord.id, id));
      await sweep();
      expect(await inboxOf(follower)).toEqual([]);
      await db
        .update(UploadRecord)
        .set({ transcodingFinishedAt: new Date() })
        .where(eq(UploadRecord.id, id));
      await sweep();
      expect(await inboxOf(follower)).toHaveLength(1);
    });

    test('waits for the details to be saved, up to a day', async () => {
      const id = await addUpload({ awaitingDetails: true });
      await sweep();
      expect(await inboxOf(follower)).toEqual([]);
      const late = await addUpload({
        awaitingDetails: true,
        announceableSince: new Date(Date.now() - 1.1 * DAY),
      });
      await sweep();
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [late] },
      ]);
      await db
        .update(UploadRecord)
        .set({ awaitingDetails: false })
        .where(eq(UploadRecord.id, id));
      await sweep();
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [late, id] },
      ]);
    });

    describe('with screening on', () => {
      const ago = (minutes: number) =>
        new Date(Date.now() - minutes * 60 * 1000);
      const screen = (
        uploadRecordId: string,
        values: Partial<typeof UploadModeration.$inferInsert> = {},
      ) => {
        const row = {
          status: 'CLEAR' as const,
          policyVersion: 'x',
          screenModel: 'x',
          screenDecision: 'allow',
          screenDecisionProbabilities: {},
          screenAreas: {},
          screenChunks: 1,
          screenedAt: new Date(),
          transcriptScreenedAt: ago(9),
          updatedAt: new Date(),
          ...values,
        };
        return db
          .insert(UploadModeration)
          .values({ uploadRecordId, ...row })
          .onConflictDoUpdate({
            target: UploadModeration.uploadRecordId,
            set: row,
          });
      };
      const announced = async () =>
        (await inboxOf(follower)).flatMap((n) => n.uploadRecordIds ?? []);
      beforeEach(() => jev.configured.mockReturnValue(true));
      afterEach(() => jev.configured.mockReturnValue(false));

      test('waits for the screen, and again after an edit', async () => {
        const id = await addUpload({ transcribingFinishedAt: ago(10) });
        await sweep();
        expect(await announced()).toEqual([]);
        await screen(id, { screenedAt: ago(9) });
        await db
          .update(UploadRecord)
          .set({ metadataEditedAt: ago(5) })
          .where(eq(UploadRecord.id, id));
        await sweep();
        expect(await announced()).toEqual([]);
        await screen(id, { screenedAt: ago(4) });
        await sweep();
        expect(await announced()).toEqual([id]);
      });

      test("waits for the transcript's screen, not just an edit's", async () => {
        const id = await addUpload({
          transcribingFinishedAt: ago(10),
          metadataEditedAt: ago(9),
        });
        await screen(id, { screenedAt: ago(8), transcriptScreenedAt: null });
        await sweep();
        expect(await announced()).toEqual([]);
        await screen(id, { screenedAt: ago(5), transcriptScreenedAt: ago(5) });
        await sweep();
        expect(await announced()).toEqual([id]);
      });

      test("takes an admin's dismissal as a screen", async () => {
        const id = await addUpload({
          transcribingFinishedAt: ago(10),
          metadataEditedAt: ago(5),
        });
        await screen(id, { status: 'PENDING', screenedAt: ago(9) });
        await sweep();
        expect(await announced()).toEqual([]);
        await screen(id, {
          status: 'DISMISSED',
          screenedAt: ago(9),
          reviewedAt: ago(1),
        });
        await sweep();
        expect(await announced()).toEqual([id]);
      });

      test('gives up waiting after a day, but never on a flagged one', async () => {
        const old = {
          announceableSince: ago(26 * 60),
          transcribingFinishedAt: ago(25 * 60),
        };
        const unscreened = await addUpload(old);
        await addUpload({ ...old, metadataEditedAt: ago(5) });
        await screen(await addUpload(old), {
          status: 'PENDING',
          screenedAt: ago(24 * 60 + 30),
        });
        await sweep();
        expect(await announced()).toEqual([unscreened]);
      });

      test('waits for a new transcription of an old upload', async () => {
        const id = await addUpload({
          transcodingFinishedAt: ago(3 * 24 * 60),
          transcribingFinishedAt: ago(3 * 24 * 60),
          transcribingStartedAt: ago(5),
        });
        await screen(id, { transcriptScreenedAt: ago(3 * 24 * 60 - 1) });
        await sweep();
        expect(await announced()).toEqual([]);
        await db
          .update(UploadRecord)
          .set({ transcribingFinishedAt: ago(2) })
          .where(eq(UploadRecord.id, id));
        await sweep();
        expect(await announced()).toEqual([]);
        await screen(id, { transcriptScreenedAt: ago(1) });
        await sweep();
        expect(await announced()).toEqual([id]);
      });

      test('gives an old draft a full wait once it is public', async () => {
        // A failed attempt to transcribe it again cleared those timestamps.
        const id = await addUpload({
          visibility: 'PRIVATE',
          createdAt: ago(3 * 24 * 60),
          transcodingFinishedAt: ago(3 * 24 * 60),
          announceableSince: ago(2 * 24 * 60),
        });
        const since = async () =>
          (
            await db
              .select({ since: UploadRecord.announceableSince })
              .from(UploadRecord)
              .where(eq(UploadRecord.id, id))
          )[0]!.since;
        await sweep();
        expect(await since()).toBeNull();
        await db
          .update(UploadRecord)
          .set({ visibility: 'PUBLIC' })
          .where(eq(UploadRecord.id, id));
        await sweep();
        const first = await since();
        expect(Date.now() - first!.getTime()).toBeLessThan(60_000);
        await sweep();
        expect(await since()).toEqual(first);
        expect(await announced()).toEqual([]);
      });

      test('does not wait in a channel that is not screened', async () => {
        const exclude = (excludeFromModeration: boolean) =>
          db
            .update(Channel)
            .set({ excludeFromModeration })
            .where(eq(Channel.id, channelId));
        await exclude(true);
        const id = await addUpload();
        await sweep();
        await exclude(false);
        expect(await announced()).toEqual([id]);
      });
    });

    test('never announces a back catalog', async () => {
      const id = await addUpload({
        publishedAt: new Date(Date.now() - 400 * DAY),
      });
      await sweep();
      expect(await inboxOf(follower)).toEqual([]);
      const [row] = await db
        .select({ announcement: UploadRecord.announcement })
        .from(UploadRecord)
        .where(eq(UploadRecord.id, id));
      expect(row?.announcement).toBe('SUPPRESSED');
    });

    test('never announces an import without a date', async () => {
      const ids = [];
      for (const dateUnknown of [true, false]) {
        const { id } = await createUploadRecord({
          data: {
            title: 'Import',
            appUserId: uploader,
            channelId,
            visibility: 'PUBLIC',
            dateUnknown,
          },
          creationOperationId: randomUUID(),
          creationRequestFingerprint: 'x',
        });
        ids.push(id);
      }
      await db
        .update(UploadRecord)
        .set({ transcodingFinishedAt: new Date() })
        .where(inArray(UploadRecord.id, ids));
      await sweep();
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [ids[1]] },
      ]);
    });

    test("groups a channel's uploads, starting over once read", async () => {
      await addUpload();
      await addUpload();
      await sweep();
      await addUpload();
      await sweep();
      expect(await visibleTo(follower)).toMatchObject([{ uploadCount: 3 }]);
      await db
        .update(Notification)
        .set({ readAt: new Date() })
        .where(eq(Notification.appUserId, follower));
      const latest = await addUpload();
      await sweep();
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [latest], readAt: null },
      ]);
    });

    test('shows what is left of a group when some uploads go away', async () => {
      const first = await addUpload();
      await sweep();
      const second = await addUpload();
      const third = await addUpload();
      await sweep();
      await db
        .update(UploadRecord)
        .set({ visibility: 'UNLISTED' })
        .where(eq(UploadRecord.id, third));
      expect(await visibleTo(follower)).toMatchObject([
        { uploadCount: 2, uploadId: second },
      ]);
      await db.insert(UploadModeration).values({
        uploadRecordId: second,
        status: 'PENDING',
        policyVersion: 'x',
        screenModel: 'x',
        screenDecision: 'review',
        screenDecisionProbabilities: {},
        screenAreas: {},
        screenChunks: 1,
        screenedAt: new Date(),
        updatedAt: new Date(),
      });
      expect(await visibleTo(follower)).toMatchObject([
        { uploadCount: 1, uploadId: first },
      ]);
      await db.delete(UploadRecord).where(eq(UploadRecord.id, first));
      expect(await visibleTo(follower)).toEqual([]);
    });

    test("tells uploaders about each other's uploads, not their own", async () => {
      const mine = await addUpload();
      const theirs = await addUpload({ appUserId: follower });
      await sweep();
      expect(await inboxOf(uploader)).toMatchObject([
        { uploadRecordIds: [theirs] },
      ]);
      expect(await inboxOf(follower)).toMatchObject([
        { uploadRecordIds: [mine] },
      ]);
    });

    test('does not email news from a channel unfollowed since', async () => {
      await setNotificationChannels(follower, 'NEW_UPLOAD', { email: true });
      await addUpload();
      await sweep();
      await makeDue();
      const followed = and(
        eq(ChannelSubscription.channelId, channelId),
        eq(ChannelSubscription.appUserId, follower),
      );
      await db.delete(ChannelSubscription).where(followed);
      await deliverNotificationEmails();
      expect(sentTo(follower)).toEqual([]);

      await db
        .insert(ChannelSubscription)
        .values({ channelId, appUserId: follower });
      await makeDue();
      await deliverNotificationEmails();
      expect(sentTo(follower)).toHaveLength(1);
      await setNotificationChannels(follower, 'NEW_UPLOAD', { email: false });
    });

    test('falls back to the upload kind when replies are off', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, uploader);
      const off = { inApp: false, email: false, push: false };
      await setNotificationChannels(uploader, 'COMMENT_REPLY', off);
      await addComment(upload, other, parent);
      expect(await inboxOf(uploader)).toMatchObject([
        { kind: 'UPLOAD_COMMENT' },
      ]);
      await setNotificationChannels(uploader, 'COMMENT_REPLY', {
        inApp: true,
        email: true,
        push: true,
      });
    });

    test('sends once when two attempts overlap', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      await addComment(upload, other, parent);
      await makeDue();
      sendEmail.mockImplementation(
        () => new Promise((resolve) => setTimeout(resolve, 50)),
      );
      await Promise.all([
        deliverNotificationEmails(),
        deliverNotificationEmails(),
      ]);
      expect(sentTo(follower)).toHaveLength(1);
      expect(sentTo(uploader)).toHaveLength(1);
    });

    test('brings a failure back only after it was read', async () => {
      const notify = () =>
        notifyAboutFailure({
          adminIds: [uploader],
          channelId,
          dedupeKey: 'again',
        });
      await notify();
      const [first] = await inboxOf(uploader);
      await notify();
      expect(await inboxOf(uploader)).toEqual([first]);
      await db
        .update(Notification)
        .set({ readAt: new Date(), pushDueAt: null })
        .where(eq(Notification.appUserId, uploader));
      await notify();
      const [again] = await inboxOf(uploader);
      expect(again).toMatchObject({ id: first!.id, readAt: null });
      expect(again!.pushDueAt).not.toBeNull();
    });

    test('pushes a repeat failure to someone who only gets push', async () => {
      const notify = () =>
        notifyAboutFailure({
          adminIds: [uploader],
          channelId,
          dedupeKey: 'push-only',
        });
      await setNotificationChannels(uploader, 'PROCESSING_FAILED', {
        inApp: false,
      });
      await notify();
      const [first] = await inboxOf(uploader);
      await notify();
      expect(await inboxOf(uploader)).toEqual([first]);
      await db
        .update(Notification)
        .set({ pushDueAt: null })
        .where(eq(Notification.appUserId, uploader));
      await notify();
      expect((await inboxOf(uploader))[0]!.pushDueAt).not.toBeNull();
      await setNotificationChannels(uploader, 'PROCESSING_FAILED', {
        inApp: true,
      });
    });

    test('retries a push only when no device got it', async () => {
      const sessionId = randomUUID();
      await db
        .insert(AppSession)
        .values({ id: sessionId, appUserId: follower, updatedAt: new Date() });
      const browser = createECDH('prime256v1');
      const keys = {
        p256dh: browser.generateKeys().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      };
      await db.insert(PushSubscription).values(
        ['good', 'bad'].map((name) => ({
          appUserId: follower,
          sessionId,
          platform: 'WEB' as const,
          endpoint: `https://${name}.example.test/${sessionId}`,
          ...keys,
        })),
      );
      const { publicKey, privateKey } = generateVAPIDKeys();
      process.env.VAPID_PUBLIC_KEY = publicKey;
      process.env.VAPID_PRIVATE_KEY = privateKey;
      let goodStatus = 503;
      safeFetch.mockImplementation(async (url: string) => {
        if (url.includes('bad.')) throw new Error('Could not resolve host');
        return new Response(null, { status: goodStatus });
      });
      await addUpload();
      await sweep();
      await deliverNotificationPushes();
      expect((await inboxOf(follower))[0]?.pushDueAt).not.toBeNull();

      goodStatus = 201;
      await db
        .update(Notification)
        .set({ pushDueAt: new Date(Date.now() - 1000) })
        .where(eq(Notification.appUserId, follower));
      await deliverNotificationPushes();
      expect((await inboxOf(follower))[0]?.pushDueAt).toBeNull();
      // A network failure is no reason to forget a device.
      expect(
        await db
          .select()
          .from(PushSubscription)
          .where(eq(PushSubscription.sessionId, sessionId)),
      ).toHaveLength(2);
      await db.delete(AppSession).where(eq(AppSession.id, sessionId));
    });

    test('asks a dead endpoint once per batch, and respects an opt-out', async () => {
      const sessionId = randomUUID();
      await db
        .insert(AppSession)
        .values({ id: sessionId, appUserId: follower, updatedAt: new Date() });
      await db.insert(PushSubscription).values({
        appUserId: follower,
        sessionId,
        platform: 'WEB',
        endpoint: `https://dead.example.test/${sessionId}`,
        p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      });
      const { publicKey, privateKey } = generateVAPIDKeys();
      process.env.VAPID_PUBLIC_KEY = publicKey;
      process.env.VAPID_PRIVATE_KEY = privateKey;
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      await db.insert(Notification).values(
        Array.from({ length: 60 }, (_, i) => ({
          appUserId: follower,
          kind: 'COMMENT_REPLY' as const,
          channelId,
          uploadRecordId: upload,
          dedupeKey: `dead-${i}`,
          pushDueAt: new Date(Date.now() - 1000),
        })),
      );
      safeFetch.mockReset().mockImplementation(async () => {
        // Turned off while the batch was running.
        await setNotificationChannels(follower, 'COMMENT_REPLY', {
          push: false,
        });
        throw new Error('timeout');
      });
      await deliverNotificationPushes();
      // At most the ones already under way (the concurrency limit).
      expect(safeFetch.mock.calls.length).toBeLessThanOrEqual(20);
      expect(
        (await inboxOf(follower)).filter((n) => n.pushDueAt !== null),
      ).toEqual([]);
      await setNotificationChannels(follower, 'COMMENT_REPLY', { push: true });
      await db.delete(AppSession).where(eq(AppSession.id, sessionId));
    });

    test('pushes only where a signed-in session registered', async () => {
      const sessionId = randomUUID();
      await db.insert(AppSession).values({
        id: sessionId,
        appUserId: follower,
        updatedAt: new Date(),
      });
      await db.insert(PushSubscription).values({
        appUserId: follower,
        sessionId,
        platform: 'WEB',
        endpoint: `https://push.example.test/${sessionId}`,
        p256dh: 'x',
        auth: 'x',
      });
      await addUpload();
      await sweep();
      expect((await inboxOf(follower))[0]?.pushDueAt).not.toBeNull();

      await db.delete(Notification).where(eq(Notification.appUserId, follower));
      await db
        .update(AppSession)
        .set({ deletedAt: new Date() })
        .where(eq(AppSession.id, sessionId));
      await addUpload();
      await sweep();
      expect((await inboxOf(follower))[0]?.pushDueAt).toBeNull();
    });

    test('tells the uploader and the parent author about comments', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      expect(await inboxOf(uploader)).toMatchObject([
        { kind: 'UPLOAD_COMMENT', actorId: follower },
      ]);
      await addComment(upload, other, parent);
      expect(await inboxOf(follower)).toMatchObject([
        { kind: 'COMMENT_REPLY', actorId: other },
      ]);
      // Replying to yourself tells only the uploader.
      await addComment(upload, follower, parent);
      expect(await inboxOf(follower)).toHaveLength(1);
      expect(await inboxOf(uploader)).toHaveLength(3);
    });

    test('hides notifications about things that went out of view', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      const reply = await addComment(upload, other, parent);
      expect(await visibleTo(follower)).toHaveLength(1);

      await db
        .update(UploadUserComment)
        .set({ hiddenAt: new Date() })
        .where(eq(UploadUserComment.id, reply));
      expect(await visibleTo(follower)).toHaveLength(0);

      await db
        .update(UploadUserComment)
        .set({ hiddenAt: null })
        .where(eq(UploadUserComment.id, reply));
      await db
        .update(UploadRecord)
        .set({ visibility: 'PRIVATE' })
        .where(eq(UploadRecord.id, upload));
      expect(await visibleTo(follower)).toHaveLength(0);
      // A channel member can still open private media.
      expect(await visibleTo(uploader)).toHaveLength(2);

      // Hiding the parent takes the reply with it.
      await db
        .update(UploadUserComment)
        .set({ hiddenAt: new Date() })
        .where(eq(UploadUserComment.id, parent));
      expect(await visibleTo(uploader)).toEqual([]);
    });

    test('emails a reply once, with an unsubscribe link', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      await addComment(upload, other, parent);
      await makeDue();
      await deliverNotificationEmails();
      await deliverNotificationEmails();
      expect(sentTo(follower)).toHaveLength(1);
      expect(sentTo(follower)[0].headers['List-Unsubscribe']).toContain(
        'https://example.test/notifications/unsubscribe?token=',
      );
    });

    test('does not email flagged or already read replies', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      const flagged = await addComment(upload, other, parent);
      await db.insert(CommentModeration).values({
        commentId: flagged,
        status: 'PENDING',
        policyVersion: 'x',
        screenModel: 'x',
        screenDecision: 'review',
        screenDecisionProbabilities: {},
        screenAreas: {},
        screenedAt: new Date(),
        updatedAt: new Date(),
      });
      const read = await addComment(upload, other, parent);
      await db
        .update(Notification)
        .set({ readAt: new Date() })
        .where(eq(Notification.commentId, read));
      await makeDue();
      await deliverNotificationEmails();
      expect(sentTo(follower)).toEqual([]);
    });

    test('retries a failed send later, and drops what was switched off', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      await addComment(upload, other, parent);
      await makeDue();
      sendEmail.mockRejectedValue(new Error('SMTP down'));
      await deliverNotificationEmails();
      const [waiting] = await inboxOf(follower);
      expect(waiting!.emailDueAt!.getTime()).toBeGreaterThan(Date.now());

      await setNotificationChannels(follower, 'COMMENT_REPLY', {
        email: false,
      });
      expect((await inboxOf(follower))[0]?.emailDueAt).toBeNull();
      await addComment(upload, other, parent);
      expect(
        (await inboxOf(follower)).every(
          (n) => n.emailDueAt === null && n.inApp,
        ),
      ).toBe(true);
      await setNotificationChannels(follower, 'COMMENT_REPLY', { email: true });
    });

    test('waits longer each time an email is refused', async () => {
      sendEmail.mockRejectedValue(new Error('refused'));
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      const reply = await addComment(upload, other, parent);
      const refusedAfter = async (hours: number) => {
        await db
          .update(Notification)
          .set({
            createdAt: new Date(Date.now() - hours * 60 * 60 * 1000),
            emailDueAt: new Date(0),
          })
          .where(
            and(
              eq(Notification.commentId, reply),
              eq(Notification.appUserId, follower),
            ),
          );
        await deliverNotificationEmails();
        const [row] = await inboxOf(follower);
        return row!.emailDueAt
          ? (row!.emailDueAt.getTime() - Date.now()) / (60 * 60 * 1000)
          : null;
      };
      expect(await refusedAfter(0)).toBeCloseTo(0.25, 1);
      expect(await refusedAfter(2)).toBeCloseTo(2, 1);
      expect(await refusedAfter(48)).toBeCloseTo(6, 1);
      expect(await refusedAfter(73)).toBeNull();
    });

    test('retries a late digest soon after it was first due', async () => {
      sendEmail.mockRejectedValue(new Error('refused'));
      await setNotificationChannels(follower, 'NEW_UPLOAD', { email: true });
      await addUpload();
      await sweep();
      // Created just after yesterday's digest, so due a minute ago.
      const lastDigest = nextDigestAt(new Date(Date.now() - DAY));
      vi.useFakeTimers({ toFake: ['Date'], now: +lastDigest + 60_000 });
      try {
        await db
          .update(Notification)
          .set({
            createdAt: new Date(+lastDigest - 23 * 60 * 60 * 1000),
            emailDueAt: lastDigest,
          })
          .where(eq(Notification.appUserId, follower));
        await deliverNotificationEmails();
        const [row] = await inboxOf(follower);
        expect((+row!.emailDueAt! - Date.now()) / 60_000).toBeCloseTo(15, 0);
      } finally {
        vi.useRealTimers();
        await setNotificationChannels(follower, 'NEW_UPLOAD', { email: false });
      }
    });

    test('checks the choice again when it is time to send', async () => {
      const upload = await addUpload({ announcement: 'SUPPRESSED' });
      const parent = await addComment(upload, follower);
      await setNotificationChannels(follower, 'COMMENT_REPLY', {
        email: false,
      });
      // As if written by a transaction that had read the old choice.
      const reply = await addComment(upload, other, parent);
      await makeDue();
      await deliverNotificationEmails();
      expect(sentTo(follower)).toEqual([]);
      await setNotificationChannels(follower, 'COMMENT_REPLY', { email: true });
      await db
        .update(Notification)
        .set({ emailDueAt: new Date(0) })
        .where(eq(Notification.commentId, reply));
      await deliverNotificationEmails();
      expect(sentTo(follower)).toHaveLength(1);
    });

    test('says nothing about a failure that will be retried', async () => {
      expect(
        await notifyAboutFailure({
          adminIds: [uploader],
          channelId,
          dedupeKey: 'retry',
          willRetry: true,
        }),
      ).toEqual({ emailAdminIds: [uploader] });
      expect(await inboxOf(uploader)).toEqual([]);
    });

    test('lets an admin turn failure emails off', async () => {
      const notify = (dedupeKey: string) =>
        notifyAboutFailure({ adminIds: [uploader], channelId, dedupeKey });
      expect(await notify('a')).toEqual({ emailAdminIds: [uploader] });
      await setNotificationChannels(uploader, 'PROCESSING_FAILED', {
        email: false,
      });
      expect(await notify('b')).toEqual({ emailAdminIds: [] });
      expect(await visibleTo(uploader)).toHaveLength(2);
    });
  },
);

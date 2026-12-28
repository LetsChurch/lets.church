import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import type { Context } from '@/trpc/context';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
  process.env.ADMIN_EMAIL ??= 'admin@example.test';
  process.env.WEB_URL ??= 'http://localhost:3000';
});

// The db module parses DATABASE_URL on import, so load it after the test default.
const {
  AppUser,
  Channel,
  ChannelMembership,
  db,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  TranscriptParagraph,
  UploadRecord,
} = await import('@letschurch/db');
const runDatabaseTests = process.env.RUN_DATABASE_INTEGRATION_TESTS === '1';

// The router module reads Temporal and app settings on import, which a plain
// unit run doesn't have; load it only when these tests run.
const channelsRouter = runDatabaseTests
  ? (await import('./channels')).channelRouter
  : (undefined as never);

describe.skipIf(!runDatabaseTests)('getUnlabeledVoiceCount', () => {
  const suffix = crypto.randomUUID();
  let adminId: string;
  let memberId: string;
  let channelId: string;

  const caller = (appUserId: string) =>
    channelsRouter.createCaller({
      isSiteAdmin: false,
      req: new Request('http://localhost/trpc'),
      resHeaders: new Headers(),
      session: { appUserId, appUser: { id: appUserId } },
    } as unknown as Context);

  async function insertUpload(
    speakers: Array<string | null>,
    { transcribed = true, transcoded = true, deleted = false } = {},
  ) {
    const [{ id }] = await db
      .insert(UploadRecord)
      .values({
        appUserId: adminId,
        channelId,
        title: 'Sermon',
        license: 'STANDARD' as const,
        visibility: 'PUBLIC' as const,
        variants: [],
        storageLocation: 'idrive',
        transcribingFinishedAt: transcribed ? new Date() : null,
        transcodingFinishedAt: transcoded ? new Date() : null,
        deletedAt: deleted ? new Date() : null,
        updatedAt: new Date(),
      })
      .returning({ id: UploadRecord.id });
    const paragraphs = await db
      .insert(TranscriptParagraph)
      .values(
        speakers.map((speaker, order) => ({
          uploadRecordId: id,
          order,
          start: order,
          end: order + 1,
          speaker,
          text: 'Words',
          words: [],
        })),
      )
      .returning({ id: TranscriptParagraph.id });
    return { id, paragraphIds: paragraphs.map((p) => p.id) };
  }

  beforeAll(async () => {
    [{ id: adminId }, { id: memberId }] = await db
      .insert(AppUser)
      .values(
        ['admin', 'member'].map((role) => ({
          username: `voices-${role}-${suffix}`,
          updatedAt: new Date(),
        })),
      )
      .returning({ id: AppUser.id });
    [{ channelId }] = await db
      .insert(Channel)
      .values({
        name: 'Voices',
        slug: `voices-${suffix}`,
        updatedAt: new Date(),
      })
      .returning({ channelId: Channel.id });
    await db.insert(ChannelMembership).values([
      { appUserId: adminId, channelId, isAdmin: true, updatedAt: new Date() },
      { appUserId: memberId, channelId, updatedAt: new Date() },
    ]);
    const [{ id: speakerId }] = await db
      .insert(Speaker)
      .values({
        channelId,
        name: 'Pastor',
        slug: `pastor-${suffix}`,
        updatedAt: new Date(),
      })
      .returning({ id: Speaker.id });

    // Two voices, one of them attributed: one left.
    const first = await insertUpload([
      'SPEAKER_00',
      'SPEAKER_01',
      'SPEAKER_00',
    ]);
    await db.insert(SpeakerAttribution).values({
      uploadRecordId: first.id,
      speakerLabel: 'SPEAKER_01',
      speakerId,
      updatedAt: new Date(),
    });
    // The same label in another upload is another voice; a paragraph with no
    // speaker isn't one. Relabeling the only SPEAKER_01 paragraph to
    // SPEAKER_00 merges it: one voice.
    const second = await insertUpload(['SPEAKER_00', 'SPEAKER_01', null]);
    await db.insert(SpeakerParagraphLabel).values({
      paragraphId: second.paragraphIds[1]!,
      label: 'SPEAKER_00',
      updatedAt: new Date(),
    });
    // A relabel to a new label adds a voice: SPEAKER_00 and GUEST.
    const third = await insertUpload(['SPEAKER_00', 'SPEAKER_00']);
    await db.insert(SpeakerParagraphLabel).values({
      paragraphId: third.paragraphIds[1]!,
      label: 'GUEST',
      updatedAt: new Date(),
    });
    // Not counted: not transcribed yet, or deleted.
    await insertUpload(['SPEAKER_00'], { transcribed: false });
    await insertUpload(['SPEAKER_00'], { transcoded: false });
    await insertUpload(['SPEAKER_00'], { deleted: true });
  });

  afterAll(async () => {
    if (!adminId) return;
    // Paragraphs, labels and attributions go with their uploads.
    await db.delete(UploadRecord).where(eq(UploadRecord.channelId, channelId));
    await db.delete(Speaker).where(eq(Speaker.channelId, channelId));
    await db
      .delete(ChannelMembership)
      .where(eq(ChannelMembership.channelId, channelId));
    await db.delete(Channel).where(eq(Channel.id, channelId));
    await db.delete(AppUser).where(inArray(AppUser.id, [adminId, memberId]));
  });

  test('counts each upload’s voices that have no speaker', async () => {
    await expect(
      caller(adminId).getUnlabeledVoiceCount({ channelId }),
    ).resolves.toBe(4);
  });

  test('is for channel admins only', async () => {
    await expect(
      caller(memberId).getUnlabeledVoiceCount({ channelId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

// CI's test job runs a migrated Postgres here. Without one these are skipped.
const databaseUrl = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? process.env.HOST_DATABASE_URL;
  process.env.DATABASE_URL = url ?? 'postgres://unused:unused@127.0.0.1:1/x';
  return url;
});

import {
  AppUser,
  Channel,
  db,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  TranscriptParagraph,
  UploadRecord,
} from '@letschurch/db';
import { eq, inArray } from 'drizzle-orm';

import { getSpeakerLoss } from './speaker-loss';

describe.skipIf(!databaseUrl)('speaker names a full run would remove', () => {
  const updatedAt = new Date();
  const userId = randomUUID();
  const channelId = randomUUID();
  const otherChannelId = randomUUID();
  const [paul, john, gone] = [randomUUID(), randomUUID(), randomUUID()];
  // Most popular first.
  const [two, one, relabeled, labelOnly, unnamed, done, elsewhere] = Array.from(
    { length: 7 },
    () => randomUUID(),
  ) as [string, string, string, string, string, string, string];
  const uploads = [two, one, relabeled, labelOnly, unnamed, done, elsewhere];

  const loss = (values: Partial<Parameters<typeof getSpeakerLoss>[0]> = {}) =>
    getSpeakerLoss({
      scope: { kind: 'channel', channelId },
      languages: ['en'],
      page: 1,
      pageSize: 25,
      ...values,
    });

  beforeAll(async () => {
    await db.insert(AppUser).values({
      id: userId,
      username: `loss-${userId}`,
      password: 'x',
      updatedAt,
    });
    await db.insert(Channel).values(
      [channelId, otherChannelId].map((id) => ({
        id,
        name: 'C',
        slug: id,
        updatedAt,
      })),
    );
    await db.insert(UploadRecord).values(
      uploads.map((id, i) => ({
        id,
        title: id,
        appUserId: userId,
        channelId: id === elsewhere ? otherChannelId : channelId,
        license: 'STANDARD' as const,
        visibility: 'PUBLIC' as const,
        storageLocation: 'idrive',
        variants: [],
        finalizedUploadKey: `${id}/source`,
        transcriptLanguage: 'en',
        transcriptEngine: id === done ? 'cohere-transcribe-2.0' : 'whisper',
        score: 100 - i,
        updatedAt,
      })),
    );
    const voices: Record<string, string[]> = {
      [two]: ['SPEAKER_00', 'SPEAKER_01', 'SPEAKER_00'],
      [labelOnly]: ['SPEAKER_00', 'SPEAKER_01'],
      [done]: ['SPEAKER_00', 'SPEAKER_01'],
    };
    const paragraphs = await db
      .insert(TranscriptParagraph)
      .values(
        uploads.flatMap((uploadRecordId) =>
          (voices[uploadRecordId] ?? ['SPEAKER_00']).map((speaker, order) => ({
            uploadRecordId,
            order,
            start: order,
            end: order + 1,
            speaker,
            text: 'Word.',
            words: [],
          })),
        ),
      )
      .returning();
    await db.insert(Speaker).values([
      { id: paul, channelId, name: 'Paul', slug: 'paul', updatedAt },
      { id: john, channelId, name: 'John', slug: 'john', updatedAt },
      {
        id: gone,
        channelId,
        name: 'Gone',
        slug: 'gone',
        updatedAt,
        deletedAt: updatedAt,
      },
    ]);
    const name = (
      uploadRecordId: string,
      speakerLabel: string,
      speakerId: string,
    ) => ({ uploadRecordId, speakerLabel, speakerId, updatedAt });
    await db.insert(SpeakerAttribution).values([
      // Twice in one upload, which counts once.
      name(two, 'SPEAKER_00', paul),
      name(two, 'SPEAKER_01', paul),
      name(one, 'SPEAKER_00', paul),
      name(relabeled, 'guest', john),
      name(unnamed, 'SPEAKER_00', gone),
      name(done, 'SPEAKER_00', paul),
      name(elsewhere, 'SPEAKER_00', john),
    ]);
    await db.insert(SpeakerParagraphLabel).values(
      [relabeled, labelOnly].map((id) => ({
        paragraphId: paragraphs.find((p) => p.uploadRecordId === id)
          ?.id as string,
        label: 'guest',
        updatedAt,
      })),
    );
  });
  afterAll(async () => {
    await db.delete(UploadRecord).where(inArray(UploadRecord.id, uploads));
    await db
      .delete(Channel)
      .where(inArray(Channel.id, [channelId, otherChannelId]));
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  test('lists each speaker with the uploads that would lose the name', async () => {
    const { summary, speakers, pages } = await loss();
    // two, relabeled and labelOnly lose something; one may.
    expect(summary).toEqual({ speakers: 2, labels: 2, losing: 3, atRisk: 1 });
    const channel = { channelId, channelName: 'C' };
    expect(speakers).toEqual([
      { id: paul, name: 'Paul', ...channel, losing: 1, atRisk: 1, total: 3 },
      { id: john, name: 'John', ...channel, losing: 1, atRisk: 0, total: 2 },
    ]);
    expect(pages).toBe(1);
  });

  test('counts only the uploads the run would pick', async () => {
    // Its most popular one.
    await expect(loss({ limit: 1 })).resolves.toMatchObject({
      summary: { speakers: 1, labels: 0, losing: 1, atRisk: 0 },
      speakers: [{ id: paul, losing: 1, atRisk: 0, total: 3 }],
    });
    await expect(loss({ languages: ['es'] })).resolves.toEqual({
      summary: { speakers: 0, labels: 0, losing: 0, atRisk: 0 },
      speakers: [],
      pages: 0,
    });
    // Named uploads are done again even when Transcribe 2 has done them.
    await expect(
      loss({ scope: { kind: 'uploads', uploadRecordIds: [done] } }),
    ).resolves.toMatchObject({ summary: { speakers: 1, losing: 1 } });
  });

  test('pages through the speakers', async () => {
    const second = await loss({ page: 2, pageSize: 1 });
    expect(second.speakers.map((s) => s.id)).toEqual([john]);
    expect(second).toMatchObject({ pages: 2, summary: { speakers: 2 } });
  });
});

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
  TranscriptionRun,
  UploadRecord,
} from '@letschurch/db';
import { eq, inArray } from 'drizzle-orm';

import { getEngineSpeeds, getUploadSpeeds } from './transcription-speed';

const WHISPER = 'whisper';
const T2 = 'cohere-transcribe-2.0';
// Long enough that runs other tests add meanwhile don't show in the averages.
const S = 1e9;

describe.skipIf(!databaseUrl)('transcription speeds', () => {
  const userId = randomUUID();
  const channelId = randomUUID();
  // Keeps these runs apart from any the database already holds.
  const gpu = `gpu-${randomUUID()}`;
  const [timed, old, whisperOnly] = [randomUUID(), randomUUID(), randomUUID()];
  let runs = 0;
  const run = (
    uploadRecordId: string,
    engine: string,
    values: Partial<typeof TranscriptionRun.$inferInsert>,
  ) => ({
    uploadRecordId,
    engine,
    runKey: `run-${runs++}`,
    kind: 'pipeline' as const,
    gpu,
    audioSeconds: 3600 * S,
    finishedAt: new Date(Date.UTC(2099, 0, 1, 0, runs)),
    ...values,
  });

  beforeAll(async () => {
    const updatedAt = new Date();
    await db.insert(AppUser).values({
      id: userId,
      username: `speed-${userId}`,
      password: 'x',
      updatedAt,
    });
    await db
      .insert(Channel)
      .values({ id: channelId, name: 'Speed', slug: channelId, updatedAt });
    await db.insert(UploadRecord).values(
      [timed, old, whisperOnly].map((id) => ({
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
    await db.insert(TranscriptionRun).values([
      // An earlier Whisper run the comparison must not use.
      run(timed, WHISPER, { recognizeSeconds: 999 * S, totalSeconds: 999 * S }),
      run(timed, WHISPER, {
        recognizeSeconds: 100 * S,
        alignSeconds: 20 * S,
        totalSeconds: 300 * S,
      }),
      run(timed, T2, {
        kind: 'reword',
        recognizeSeconds: 40 * S,
        totalSeconds: 60 * S,
      }),
      run(old, WHISPER, {
        kind: 'backfilled',
        gpu: null,
        totalSeconds: 600 * S,
      }),
      run(old, T2, {
        kind: 'reword',
        recognizeSeconds: 20 * S,
        totalSeconds: 40 * S,
      }),
      run(whisperOnly, WHISPER, {
        recognizeSeconds: 100 * S,
        totalSeconds: 100 * S,
      }),
    ]);
  });
  afterAll(async () => {
    await db
      .delete(UploadRecord)
      .where(inArray(UploadRecord.id, [timed, old, whisperOnly]));
    await db.delete(Channel).where(eq(Channel.id, channelId));
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  test('says how many times faster than the audio each model is', async () => {
    const mine = (await getEngineSpeeds()).filter((e) => e.gpu === gpu);
    expect(mine).toEqual([
      {
        engine: T2,
        model: null,
        kind: 'reword',
        gpu,
        runs: 2,
        audioSeconds: 7200 * S,
        wordsSpeed: 7200 / 60,
        jobSpeed: 7200 / 100,
      },
      {
        engine: WHISPER,
        model: null,
        kind: 'pipeline',
        gpu,
        runs: 3,
        audioSeconds: 10800 * S,
        wordsSpeed: 10800 / (999 + 120 + 100),
        jobSpeed: 10800 / (999 + 300 + 100),
      },
    ]);
  });

  test('sets the latest run of each model side by side', async () => {
    const { uploads } = await getUploadSpeeds({ limit: 2, offset: 0 });
    expect(uploads).toEqual([
      {
        id: old,
        title: old,
        channelId,
        audioSeconds: 3600 * S,
        afterKind: 'reword',
        // Nobody timed recognition back then.
        whisperWordsSeconds: null,
        cohereTranscribe2WordsSeconds: 20 * S,
        whisperJobSeconds: 600 * S,
        cohereTranscribe2JobSeconds: 40 * S,
      },
      {
        id: timed,
        title: timed,
        channelId,
        audioSeconds: 3600 * S,
        afterKind: 'reword',
        whisperWordsSeconds: 120 * S,
        cohereTranscribe2WordsSeconds: 40 * S,
        whisperJobSeconds: 300 * S,
        cohereTranscribe2JobSeconds: 60 * S,
      },
    ]);
  });

  test('sums each side over the same uploads', async () => {
    const { summary } = await getUploadSpeeds({ limit: 1, offset: 0 });
    expect(summary.uploads).toBeGreaterThanOrEqual(2);
    expect(summary.wordsSpeedup).toBeCloseTo(120 / 40);
    expect(summary.jobSpeedup).toBeCloseTo(900 / 100);
  });
});

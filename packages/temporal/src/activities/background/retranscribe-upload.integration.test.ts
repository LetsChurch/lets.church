import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

// CI's test job runs a migrated Postgres here. Without one these are skipped.
const databaseUrl = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? process.env.HOST_DATABASE_URL;
  process.env.DATABASE_URL = url ?? 'postgres://unused:unused@127.0.0.1:1/x';
  process.env.DB_LOG ??= '0';
  return url;
});

const files = vi.hoisted(() => new Map<string, Buffer>());
vi.mock('../../storage/locate', () => {
  const bucket = (name: string) => ({
    putFile: async ({ key, body }: { key: string; body: Buffer }) => {
      files.set(`${name}/${key}`, body);
    },
    getObject: async (key: string) => ({
      Body: {
        transformToByteArray: async () => files.get(`${name}/${key}`),
        transformToString: async () =>
          files.get(`${name}/${key}`)?.toString('utf-8'),
      },
    }),
    headObjectIfExists: async (key: string) =>
      files.has(`${name}/${key}`) ? {} : null,
  });
  return {
    uploadRecordLocation: async () => ({
      ingest: bucket('ingest'),
      public: bucket('public'),
    }),
  };
});
// Ids of the workflows that are running.
const running = vi.hoisted(() => new Set<string>());
const visibility = vi.hoisted(() => ({ down: false }));
vi.mock('../../client', () => ({
  client: Promise.resolve({
    workflow: {
      getHandle: (id: string) => ({
        describe: async () => ({
          status: { name: running.has(id) ? 'RUNNING' : 'COMPLETED' },
        }),
        cancel: async () => {
          if (running.delete(id)) return;
          throw Object.assign(new Error('gone'), {
            name: 'WorkflowNotFoundError',
          });
        },
      }),
      // Runs of the upload under other ids.
      count: async (query: string) => {
        if (visibility.down) throw new Error('visibility down');
        return {
          count: [...running].filter(
            (id) =>
              id.startsWith('processMedia:') &&
              query.includes(`'${id.split(':')[1]}'`) &&
              !query.includes(`!= '${id}'`),
          ).length,
        };
      },
    },
  }),
}));
vi.mock('../../util/llm', () => ({ ANNOTATE_STRATEGY: 'windows' }));

import {
  Annotation,
  AppUser,
  Channel,
  db,
  Retranscription,
  Speaker,
  SpeakerAttribution,
  SpeakerParagraphLabel,
  SpeakerTagRequest,
  StudyGuide,
  TranscriptionRun,
  TranscriptParagraph,
  TranscriptParagraphTranslation,
  UploadRecord,
} from '@letschurch/db';
import { Context } from '@temporalio/activity';
import { asc, eq, inArray } from 'drizzle-orm';

import { CURRENT_TRANSCRIPT_PIPELINE_VERSION } from '../../queues';
import {
  hasReplacedWords,
  type RetranscribeSelection,
} from '../../util/retranscribe-selection';
import { COHERE_TRANSCRIBE_2, WHISPER } from '../../util/transcript-engine';
import { transcriptFiles } from '../../util/transcript-files';
import { assertSameWords } from './annotation-lock';
import getTranscribeOptions from './get-transcribe-options';
import { keepSpeakers } from './keep-speakers';
import recordTranscriptPipelineVersion from './record-transcript-pipeline-version';
import {
  backUpTranscript,
  cancelUnfinishedRetranscriptions,
  claimMoreRetranscriptions,
  claimRetranscribeBatch,
  closeAbandonedRetranscriptions,
  compareTranscripts,
  countTranscriptWords,
  countRetranscribeUploads,
  publishStoredTranscript,
  finishRetranscription,
  isTranscriptReplaced,
  prepareRetranscription,
  restoreTranscript,
  rewordTranscript,
  writeTranscriptFiles,
} from './retranscribe-upload';
import storeTranscriptParagraphs from './store-transcript-paragraphs';
import {
  keepEarlierTranscriptionRun,
  recordTranscriptionRun,
} from './transcription-run';

const say = (text: string, from: number) =>
  text.split(' ').map((word, i) => ({
    word,
    start: from + i * 0.5,
    end: from + i * 0.5 + 0.4,
  }));

describe.skipIf(!databaseUrl)('retranscribing an upload', () => {
  const userId = randomUUID();
  const channelId = randomUUID();
  const whisperChannelId = randomUUID();
  const embedding = Array.from({ length: 192 }, (_, i) => i / 192);

  beforeAll(async () => {
    await db.insert(AppUser).values({
      id: userId,
      username: `retranscribe-${userId}`,
      password: 'x',
      updatedAt: new Date(),
    });
    await db.insert(Channel).values([
      { id: channelId, name: 'A', slug: channelId, updatedAt: new Date() },
      {
        id: whisperChannelId,
        name: 'B',
        slug: whisperChannelId,
        alwaysWhisper: true,
        updatedAt: new Date(),
      },
    ]);
  });

  const channels = [channelId, whisperChannelId];
  beforeEach(async () => {
    files.clear();
    running.clear();
    await db
      .delete(UploadRecord)
      .where(inArray(UploadRecord.channelId, channels));
  });
  afterAll(async () => {
    await db
      .delete(UploadRecord)
      .where(inArray(UploadRecord.channelId, channels));
    await db.delete(Channel).where(inArray(Channel.id, channels));
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  });

  const OLD = [
    'Turn with me to 2 Timothy 3 .16 this morning.',
    'Thanks for watching!',
    'All Scripture is breathed out by God and profitable.',
  ];

  async function addUpload(
    values: Partial<typeof UploadRecord.$inferInsert> = {},
  ) {
    const id = randomUUID();
    await db.insert(UploadRecord).values({
      id,
      title: 'Sermon',
      appUserId: userId,
      channelId,
      license: 'STANDARD',
      visibility: 'PUBLIC',
      storageLocation: 'idrive',
      variants: [],
      finalizedUploadKey: `${id}/source`,
      transcribingStartedAt: new Date('2026-01-01T00:00:00Z'),
      transcribingFinishedAt: new Date('2026-01-01T00:05:00Z'),
      transcriptLanguage: 'en',
      lengthSeconds: 1800,
      summary: 'A summary',
      searchSummary: 'A search summary',
      updatedAt: new Date(),
      ...values,
    });
    const paragraphs = await db
      .insert(TranscriptParagraph)
      .values(
        OLD.map((text, order) => {
          const words = say(text, order * 10);
          return {
            uploadRecordId: id,
            order,
            start: words[0]?.start ?? 0,
            end: words.at(-1)?.end ?? 0,
            speaker: 'SPEAKER_00',
            speakerEmbedding: embedding,
            text,
            words,
            embedding: Array.from({ length: 1536 }, () => 0.1),
          };
        }),
      )
      .returning();
    const at = (order: number) => paragraphs[order]?.id as string;
    const updatedAt = new Date('2026-02-02T00:00:00Z');
    const annotations = await db
      .insert(Annotation)
      .values([
        {
          paragraphId: at(0),
          kind: 'BIBLE',
          startWord: 4,
          endWord: 8,
          metadata: { book: '2Tim', chapter: 3, verse: 16 },
          updatedAt,
        },
        {
          paragraphId: at(1),
          kind: 'OUTLINE',
          metadata: { level: 1, title: 'Scripture' },
          updatedAt,
        },
        {
          paragraphId: at(2),
          kind: 'KEYWORD',
          startWord: 1,
          endWord: 2,
          metadata: {},
          updatedAt,
        },
      ])
      .returning();
    await db.insert(TranscriptParagraphTranslation).values({
      paragraphId: at(0),
      language: 'en',
      text: 'Turn',
      words: [],
      annotations: [
        {
          annotationId: annotations[0]?.id as string,
          startWord: 0,
          endWord: 1,
          sourceStartWord: 4,
          sourceEndWord: 8,
        },
      ],
      model: 'm',
      updatedAt,
    });
    await db
      .insert(SpeakerParagraphLabel)
      .values({ paragraphId: at(2), label: 'Paul', updatedAt });
    return { id, at, annotations };
  }

  const paragraphsOf = (id: string) =>
    db
      .select()
      .from(TranscriptParagraph)
      .where(eq(TranscriptParagraph.uploadRecordId, id))
      .orderBy(asc(TranscriptParagraph.order));
  const annotationsOf = async (id: string) =>
    db
      .select()
      .from(Annotation)
      .where(
        inArray(
          Annotation.paragraphId,
          (await paragraphsOf(id)).map((p) => p.id),
        ),
      )
      .orderBy(asc(Annotation.kind));

  const select = (
    values: Partial<RetranscribeSelection> = {},
  ): RetranscribeSelection => ({
    runId: randomUUID(),
    mode: 'reconcile',
    dryRun: false,
    scope: { kind: 'channel', channelId },
    languages: ['en'],
    ...values,
  });

  const NEW = [
    ...say('Turn with me to Second Timothy three sixteen this morning.', 0.1),
    ...say('All Scripture is breathed out by God, and profitable.', 20.1),
  ];

  async function start(
    id: string,
    words = NEW,
    selection = select({ scope: { kind: 'uploads', uploadRecordIds: [id] } }),
  ) {
    files.set('ingest/words', gzipSync(JSON.stringify({ words })));
    await claimRetranscribeBatch(selection, 1);
    const row = { runId: selection.runId, uploadRecordId: id };
    return (options: Partial<Parameters<typeof rewordTranscript>[1]> = {}) =>
      rewordTranscript(row, {
        s3UploadKey: `${id}/source`,
        wordsKey: 'words',
        language: 'en',
        mode: 'reconcile',
        dryRun: false,
        // Nothing more heard in the clips.
        rescued: { clips: [], heard: [] },
        ...options,
      });
  }

  const prepare = (
    uploadRecordId: string,
    mode: Parameters<typeof prepareRetranscription>[1],
    runId = 'none',
  ) => prepareRetranscription({ runId, uploadRecordId }, mode);

  const finishAll = (uploadRecordId: string) =>
    db
      .update(Retranscription)
      .set({ status: 'done' })
      .where(eq(Retranscription.uploadRecordId, uploadRecordId));

  test('puts the new words in the old paragraphs, annotations and all', async () => {
    const { id, at, annotations } = await addUpload();
    const reword = await start(id);

    // Whisper's "Thanks for watching!" is missing, so it asks to listen again.
    await expect(reword({ rescued: undefined })).resolves.toMatchObject({
      status: 'listen',
      clips: [{ start: expect.any(Number) }],
    });
    await expect(reword()).resolves.toMatchObject({
      status: 'done',
      stats: { lost: 0, removedParagraphs: 1 },
    });

    const paragraphs = await paragraphsOf(id);
    expect(paragraphs.map((p) => [p.id, p.order, p.text])).toEqual([
      [at(0), 0, 'Turn with me to Second Timothy three sixteen this morning.'],
      [at(2), 1, 'All Scripture is breathed out by God, and profitable.'],
    ]);
    expect(paragraphs.map((p) => p.embedding)).toEqual([null, null]);
    expect(
      (await annotationsOf(id)).map((a) => [
        a.id,
        a.paragraphId,
        a.startWord,
        a.endWord,
        a.updatedAt.getUTCFullYear(),
      ]),
    ).toEqual(
      expect.arrayContaining([
        [annotations[0]?.id, at(0), 4, 8, 2026],
        // The heading moved off the paragraph that's gone.
        [annotations[1]?.id, at(2), null, null, 2026],
        [annotations[2]?.id, at(2), 1, 2, 2026],
      ]),
    );
    // The label made by hand is still there.
    await expect(
      db
        .select()
        .from(SpeakerParagraphLabel)
        .where(eq(SpeakerParagraphLabel.paragraphId, at(2))),
    ).resolves.toHaveLength(1);
    const [upload] = await db
      .select()
      .from(UploadRecord)
      .where(eq(UploadRecord.id, id));
    expect(upload).toMatchObject({
      transcriptEngine: 'cohere-transcribe-2.0',
      summary: 'A summary',
    });
  });

  test('cuts a paragraph in two around speech Whisper skipped', async () => {
    const { id, at, annotations } = await addUpload();
    const [start0, end0] = ['Our first point is grace.', 'And then faith.'];
    await db
      .update(TranscriptParagraph)
      .set({
        text: `${start0} ${end0}`,
        words: [...say(start0, 40), ...say(end0, 80)],
        start: 40,
        end: 82,
      })
      .where(eq(TranscriptParagraph.id, at(2)));
    await db
      .update(Annotation)
      .set({ startWord: 7, endWord: 8 })
      .where(eq(Annotation.id, annotations[2]?.id as string));
    const [first] = await paragraphsOf(id);
    const skipped = 'Nobody wrote down any of what the caller said here. ';
    const outcome = await (
      await start(id, [
        ...(first?.words ?? []),
        ...say(start0, 40),
        ...say(skipped.repeat(3).trim(), 50),
        ...say(end0, 80),
      ])
    )({ mode: 'whole-sermon' });
    expect(outcome).toMatchObject({ status: 'done', stats: { lost: 0 } });
    const paragraphs = await paragraphsOf(id);
    expect(paragraphs.map((p) => p.order)).toEqual([0, 1, 2, 3]);
    expect(paragraphs.slice(1).map((p) => p.text)).toEqual([
      start0,
      skipped.repeat(3).trim(),
      end0,
    ]);
    const last = paragraphs[3];
    expect(paragraphs[1]?.id).toBe(at(2));
    expect(last).toMatchObject({ speaker: 'SPEAKER_00', embedding: null });
    expect(
      (await annotationsOf(id)).find((a) => a.kind === 'KEYWORD'),
    ).toMatchObject({ paragraphId: last?.id, startWord: 2, endWord: 3 });
    const labelled = await db
      .select({ id: SpeakerParagraphLabel.paragraphId })
      .from(SpeakerParagraphLabel)
      .where(eq(SpeakerParagraphLabel.label, 'Paul'));
    expect(labelled.map((l) => l.id)).toEqual(
      expect.arrayContaining([at(2), last?.id]),
    );
    await db
      .update(Retranscription)
      .set({ status: 'done' })
      .where(eq(Retranscription.uploadRecordId, id));
    await restoreTranscript(id);
    expect((await paragraphsOf(id)).map((p) => p.id)).toEqual([
      at(0),
      at(1),
      at(2),
    ]);
  });

  test('a moved heading takes its English title along', async () => {
    const { id, at, annotations } = await addUpload();
    const heading = {
      annotationId: annotations[1]?.id as string,
      startWord: null,
      endWord: null,
      title: 'Scripture in English',
    };
    const translation = (order: number, language: string) => ({
      paragraphId: at(order),
      language,
      text: 'x',
      words: [],
      annotations: order === 1 ? [heading] : [],
      model: 'm',
      updatedAt: new Date(),
    });
    await db
      .insert(TranscriptParagraphTranslation)
      .values([
        translation(1, 'en'),
        translation(2, 'en'),
        translation(2, 'es'),
      ]);
    await (
      await start(id)
    )();
    const rows = await db
      .select()
      .from(TranscriptParagraphTranslation)
      .where(eq(TranscriptParagraphTranslation.paragraphId, at(2)));
    const titles = rows.map((r) => [r.language, r.annotations[0]?.title]);
    expect(titles.sort()).toEqual([
      ['en', 'Scripture in English'],
      ['es', undefined],
    ]);
  });

  test('a retry after a lost reply reports the same outcome', async () => {
    const { id } = await addUpload();
    const reword = await start(id);
    const first = await reword();
    const before = await paragraphsOf(id);
    await expect(reword()).resolves.toEqual(first);
    expect(await paragraphsOf(id)).toEqual(before);
  });

  test('the files match the page, so rebuilding from them changes nothing', async () => {
    const { id } = await addUpload();
    await (
      await start(id)
    )();
    await writeTranscriptFiles(id, `${id}/source`);
    expect(files.get(`public/${id}/transcript.txt`)?.toString()).toBe(
      'Turn with me to Second Timothy three sixteen this morning.\n\nAll Scripture is breathed out by God, and profitable.',
    );
    await expect(
      storeTranscriptParagraphs(id, `${id}/transcript.json`),
    ).resolves.toMatchObject({ paragraphs: 2, changed: false });
  });

  test('a dry run reports the same and changes nothing', async () => {
    const { id } = await addUpload();
    const before = [await paragraphsOf(id), await annotationsOf(id)];
    await expect((await start(id))({ dryRun: true })).resolves.toMatchObject({
      status: 'checked',
      stats: { lost: 0 },
    });
    expect([await paragraphsOf(id), await annotationsOf(id)]).toEqual(before);
    expect([...files.keys()]).toEqual(['ingest/words']);
  });

  const WITHOUT_REFERENCE = [
    ...say('Turn with me to the passage for this morning.', 0.1),
    ...say('All Scripture is breathed out by God, and profitable.', 20.1),
  ];

  test('reconcile leaves the upload alone when an annotation is lost', async () => {
    const { id } = await addUpload();
    const before = [await paragraphsOf(id), await annotationsOf(id)];
    const outcome = await (await start(id, WITHOUT_REFERENCE))();
    expect(outcome).toEqual({
      status: 'held_back',
      reason: expect.stringContaining('“2 Timothy 3 .16”'),
    });
    expect([await paragraphsOf(id), await annotationsOf(id)]).toEqual(before);
  });

  test('whole-sermon drops the lost annotation and keeps the rest', async () => {
    const { id } = await addUpload();
    await expect(
      (await start(id, WITHOUT_REFERENCE))({ mode: 'whole-sermon' }),
    ).resolves.toMatchObject({ status: 'done', stats: { lost: 1 } });
    expect((await annotationsOf(id)).map((a) => a.kind).sort()).toEqual([
      'KEYWORD',
      'OUTLINE',
    ]);
    const [translation] = await db
      .select()
      .from(TranscriptParagraphTranslation)
      .where(
        eq(
          TranscriptParagraphTranslation.paragraphId,
          (await paragraphsOf(id))[0]?.id as string,
        ),
      );
    expect(translation?.annotations).toEqual([]);
  });

  test('restoring brings back what Whisper wrote', async () => {
    const { id } = await addUpload();
    const [paragraphs, annotations] = [
      await paragraphsOf(id),
      await annotationsOf(id),
    ];
    files.set(`public/${id}/transcript.vtt`, Buffer.from("Whisper's"));
    await (
      await start(id, WITHOUT_REFERENCE)
    )({ mode: 'whole-sermon' });
    await db
      .update(UploadRecord)
      .set({ summary: 'Another summary' })
      .where(eq(UploadRecord.id, id));
    // A second run must not replace the backup with its own transcript.
    await (
      await start(id)
    )({ mode: 'whole-sermon' });
    await expect(restoreTranscript(id)).rejects.toThrow(/right now/);
    await finishAll(id);

    files.set(`public/${id}/transcript.vtt`, Buffer.from("not Whisper's"));
    await publishStoredTranscript(id, await restoreTranscript(id));
    expect(files.get(`public/${id}/transcript.vtt`)?.toString()).toBe(
      "Whisper's",
    );

    const withoutEmbedding = (rows: typeof paragraphs) =>
      rows.map(({ embedding: _, ...p }) => p);
    expect(withoutEmbedding(await paragraphsOf(id))).toEqual(
      withoutEmbedding(paragraphs),
    );
    expect(await annotationsOf(id)).toEqual(annotations);
    const [upload] = await db
      .select()
      .from(UploadRecord)
      .where(eq(UploadRecord.id, id));
    expect(upload).toMatchObject({
      transcriptEngine: 'whisper',
      summary: 'A summary',
    });
    await expect(restoreTranscript((await addUpload()).id)).rejects.toThrow(
      /no Whisper transcript/,
    );
  });

  test("one Whisper did again isn't picked again, and keeps its first backup", async () => {
    const { id } = await addUpload();
    const row = { runId: randomUUID(), uploadRecordId: id };
    await expect(countRetranscribeUploads(select())).resolves.toBe(1);
    await db
      .insert(Retranscription)
      .values({ ...row, mode: 'full', dryRun: false });
    await backUpTranscript(row, `${id}/source`, {});
    const backup = files.get(`ingest/${id}/source.whisper-transcript.json.gz`);
    expect(backup).toBeDefined();
    await finishRetranscription(row, {
      status: 'done',
      stats: { newWords: 98 },
    });
    const [finished] = await db
      .select({ stats: Retranscription.stats })
      .from(Retranscription)
      .where(eq(Retranscription.runId, row.runId));
    // Beside what the backup saved.
    expect(finished?.stats).toMatchObject({ newWords: 98, restorable: true });
    await db
      .update(UploadRecord)
      .set({ transcriptEngine: 'whisper' })
      .where(eq(UploadRecord.id, id));
    await db
      .update(TranscriptParagraph)
      .set({ text: 'Again.' })
      .where(eq(TranscriptParagraph.uploadRecordId, id));

    await expect(countRetranscribeUploads(select())).resolves.toBe(0);
    const again = { runId: randomUUID(), uploadRecordId: id };
    await db
      .insert(Retranscription)
      .values({ ...again, mode: 'full', dryRun: false });
    await backUpTranscript(again, `${id}/source`, {});
    expect(files.get(`ingest/${id}/source.whisper-transcript.json.gz`)).toEqual(
      backup,
    );
  });

  describe('a backup of a Whisper transcript', () => {
    /** An upload whose first transcript was backed up by a run that then left it. */
    const setUp = async () => {
      const { id } = await addUpload();
      const key = `ingest/${id}/source.whisper-transcript.json.gz`;
      const json = `public/${id}/transcript.json`;
      const back = async (mode: 'full' | 'touch-up' = 'full') => {
        const row = { runId: randomUUID(), uploadRecordId: id };
        await db
          .insert(Retranscription)
          .values({ ...row, mode, dryRun: false });
        await backUpTranscript(row, `${id}/source`, {});
        return row;
      };
      const setUpload = (values: Partial<typeof UploadRecord.$inferInsert>) =>
        db.update(UploadRecord).set(values).where(eq(UploadRecord.id, id));
      const store = async (
        texts: string[],
        options: Parameters<typeof storeTranscriptParagraphs>[2] = {},
        touchedUp = true,
      ) => {
        const [paragraph] = await paragraphsOf(id);
        files.set(
          json,
          Buffer.from(
            transcriptFiles(
              texts.map((text, i) => ({ ...paragraph!, words: say(text, i) })),
              { language: 'en', engine: WHISPER, touchedUp },
            ).json,
          ),
        );
        return storeTranscriptParagraphs(id, `${id}/transcript.json`, options);
      };
      /** Whisper's, touched up as it's made. */
      const transcribe = async (text: string, runId?: string) => {
        await store([text], { runId });
        await setUpload({ transcribingFinishedAt: new Date() });
      };
      const row = await back();
      await expect(isTranscriptReplaced(row)).resolves.toBe(false);
      await finishRetranscription(row, { status: 'held_back' });
      return {
        id,
        json,
        back,
        store,
        transcribe,
        setUpload,
        row,
        backup: () => files.get(key),
      };
    };
    /** Then a run had Whisper replace it, and failed after that. */
    const setUpReplaced = async () => {
      const upload = await setUp();
      const kept = upload.backup();
      const run = await upload.back();
      await upload.transcribe('Once more.', run.runId);
      await finishRetranscription(run, { status: 'failed' });
      const setRun = (values: Partial<typeof Retranscription.$inferInsert>) =>
        db
          .update(Retranscription)
          .set(values)
          .where(eq(Retranscription.runId, run.runId));
      return { ...upload, kept, run, setRun };
    };

    test("is made again for one that isn't a run's", async () => {
      const { id, transcribe, back, row, backup } = await setUp();
      const first = backup();
      await transcribe('Again.');
      await expect(isTranscriptReplaced(row)).resolves.toBe(true);
      // Claimed by a touch-up run, and cancelled before its turn.
      const touchUp = { runId: randomUUID(), uploadRecordId: id };
      await db
        .insert(Retranscription)
        .values({ ...touchUp, mode: 'touch-up', dryRun: false });
      await cancelUnfinishedRetranscriptions(touchUp.runId);
      await back();
      expect(backup()).not.toEqual(first);
    });

    test("is kept when the stored one is a run's", async () => {
      const { id, json, kept, back, backup } = await setUpReplaced();
      await back();
      expect(backup()).toEqual(kept);
      // It's published as it is stored, so that's left as it is.
      const file = `${files.get(json)?.toString()} `;
      files.set(json, Buffer.from(file));
      await publishStoredTranscript(id, `${id}/source`, undefined, {
        ifReplaced: true,
      });
      expect(files.get(json)?.toString()).toBe(file);
    });

    test("is kept when the run's words were the same", async () => {
      const { kept, run, store, setRun, back, backup } = await setUpReplaced();
      await setRun({ stats: null });
      await expect(
        store(['Once more.'], { runId: run.runId }),
      ).resolves.toMatchObject({ changed: false });
      await back();
      expect(backup()).toEqual(kept);
    });

    test("is kept when the run's was divided into other paragraphs", async () => {
      const { id, kept, store, back, backup } = await setUpReplaced();
      const [before] = await paragraphsOf(id);
      await store(['Once', 'more.'], { regrouped: true });
      const after = await paragraphsOf(id);
      expect(after.map((p) => p.id)).not.toContain(before?.id);
      await back();
      expect(backup()).toEqual(kept);
    });

    test("goes by the reason of a run that didn't note what it made", async () => {
      const { kept, setRun, setUpload, back, backup } = await setUpReplaced();
      await setRun({
        stats: null,
        reason: 'The transcript was replaced, but its summary failed',
      });
      await back();
      expect(backup()).toEqual(kept);
      // Not when something transcribed it after that.
      await setUpload({
        transcribingFinishedAt: new Date(Date.now() + 60_000),
      });
      await back();
      expect(backup()).not.toEqual(kept);
    });

    test("leaves a run's transcript to be touched up if it wasn't", async () => {
      const { id, json, run, store, back } = await setUpReplaced();
      const published = () => JSON.parse(files.get(json)?.toString() ?? '');
      await back('touch-up');
      await publishStoredTranscript(id, `${id}/source`);
      expect(published().touchedUp).toBe(true);
      await store(['Not yet.'], { runId: run.runId }, false);
      files.delete(json);
      await publishStoredTranscript(id, `${id}/source`);
      expect(published().segments[0].text).toBe('Not yet.');
      expect(published().touchedUp).toBeUndefined();
    });

    test("isn't of a replaced one when that's divided into other paragraphs", async () => {
      const { store, back } = await setUp();
      const row = await back();
      await store(['Some', 'words.'], { regrouped: true });
      await expect(isTranscriptReplaced(row)).resolves.toBe(false);
      await store(['Others.']);
      await expect(isTranscriptReplaced(row)).resolves.toBe(true);
    });

    test('is made again once the upload is restored', async () => {
      const { kept, setRun, back, backup } = await setUpReplaced();
      await setRun({ status: 'restored' });
      await back();
      expect(backup()).not.toEqual(kept);
    });

    test("is made again for the pipeline's own, made since the run", async () => {
      const { kept, transcribe, setUpload, setRun, back, backup } =
        await setUpReplaced();
      await transcribe('By the pipeline.');
      // Asked for another, it failed. And the run was closed only now.
      await setUpload({ transcribingFinishedAt: null });
      await setRun({ finishedAt: new Date() });
      await back();
      expect(backup()).not.toEqual(kept);
    });

    test('is made again after a touch-up run that changed nothing', async () => {
      const { transcribe, setUpload, back, backup } = await setUp();
      const first = backup();
      await transcribe('Again.');
      const run = await back('touch-up');
      const second = backup();
      expect(second).not.toEqual(first);
      await finishRetranscription(run, { status: 'failed' });
      await setUpload({ summary: 'Better.' });
      await back();
      expect(backup()).not.toEqual(second);
    });
  });

  test('a restored upload is left alone unless it is named', async () => {
    const { id } = await addUpload();
    await (
      await start(id)
    )();
    await finishAll(id);
    await publishStoredTranscript(id, await restoreTranscript(id));
    await expect(countRetranscribeUploads(select())).resolves.toBe(0);
    await expect(
      countRetranscribeUploads(
        select({ scope: { kind: 'uploads', uploadRecordIds: [id] } }),
      ),
    ).resolves.toBe(1);
  });

  test('a new pipeline transcript forgets speaker names; restoring returns them', async () => {
    const { id, at } = await addUpload();
    const row = { runId: randomUUID(), uploadRecordId: id };
    const [speaker] = await db
      .insert(Speaker)
      .values({ channelId, name: 'Paul', slug: id, updatedAt: new Date() })
      .returning();
    const name = {
      uploadRecordId: id,
      speakerLabel: 'SPEAKER_00',
      speakerId: speaker?.id as string,
      createdById: userId,
      updatedAt: new Date(),
    };
    await db.insert(SpeakerAttribution).values(name);
    const names = () =>
      db
        .select()
        .from(SpeakerAttribution)
        .where(eq(SpeakerAttribution.uploadRecordId, id));
    const before = await names();
    await db.insert(SpeakerTagRequest).values({
      uploadRecordId: id,
      speakerLabel: 'SPEAKER_01',
      speakerId: speaker?.id as string,
    });
    await backUpTranscript(row, `${id}/source`, {});

    const pipeline = {
      language: 'en',
      engine: 'cohere-transcribe-2.0',
      segments: [{ start: 0, end: 5, text: 'New.', words: say('New.', 0) }],
    };
    files.set(
      `public/${id}/transcript.json`,
      Buffer.from(JSON.stringify(pipeline)),
    );
    await storeTranscriptParagraphs(id, `${id}/transcript.json`, {
      forgetSpeakerNames: true,
    });
    await expect(names()).resolves.toEqual([]);
    await expect(
      db
        .select({ status: SpeakerTagRequest.status })
        .from(SpeakerTagRequest)
        .where(eq(SpeakerTagRequest.uploadRecordId, id)),
    ).resolves.toEqual([{ status: 'CANCELLED' }]);
    // The engine is stored with the paragraphs, so even a run that stopped
    // here can't have its transcript taken for Whisper's.
    const kept = files.get(`ingest/${id}/source.whisper-transcript.json.gz`);
    await backUpTranscript(row, `${id}/source`, {});
    expect(files.get(`ingest/${id}/source.whisper-transcript.json.gz`)).toBe(
      kept,
    );
    await db.insert(SpeakerAttribution).values(name);

    await publishStoredTranscript(id, await restoreTranscript(id));
    await expect(names()).resolves.toEqual(before);
    await expect(
      db
        .select({ label: SpeakerParagraphLabel.label })
        .from(SpeakerParagraphLabel)
        .where(eq(SpeakerParagraphLabel.paragraphId, at(2))),
    ).resolves.toEqual([{ label: 'Paul' }]);
  });

  test('a change of model keeps the name of a lone speaker only', async () => {
    const store = async (speakers: string[], engine: string) => {
      const { id } = await addUpload();
      const [speaker] = await db
        .insert(Speaker)
        .values({ channelId, name: 'Paul', slug: id, updatedAt: new Date() })
        .returning();
      await db.insert(SpeakerAttribution).values({
        uploadRecordId: id,
        speakerLabel: 'SPEAKER_00',
        speakerId: speaker?.id as string,
        updatedAt: new Date(),
      });
      files.set(
        `public/${id}/transcript.json`,
        Buffer.from(
          JSON.stringify({
            language: 'en',
            engine,
            segments: speakers.map((label, i) => ({
              start: i,
              end: i + 1,
              text: 'New.',
              speaker: label,
              isParagraphStart: true,
              words: say('New.', i),
            })),
          }),
        ),
      );
      await storeTranscriptParagraphs(id, `${id}/transcript.json`);
      return db.$count(
        SpeakerAttribution,
        eq(SpeakerAttribution.uploadRecordId, id),
      );
    };
    const two = ['SPEAKER_00', 'SPEAKER_01'];
    await expect(store(two, 'cohere-transcribe-2.0')).resolves.toBe(0);
    await expect(store(['SPEAKER_00'], 'cohere-transcribe-2.0')).resolves.toBe(
      1,
    );
    await expect(store(two, 'whisper')).resolves.toBe(1);
  });

  test('kept speakers bring their names, labels and requests along', async () => {
    const { id, at } = await addUpload();
    await db
      .delete(SpeakerParagraphLabel)
      .where(eq(SpeakerParagraphLabel.paragraphId, at(2)));
    const key = `${id}/transcript.json`;
    // New paragraphs, cut elsewhere and with other speakers.
    const publish = () =>
      files.set(
        `public/${key}`,
        Buffer.from(
          JSON.stringify({
            language: 'en',
            engine: COHERE_TRANSCRIBE_2,
            speakerEmbeddings: { SPEAKER_00: embedding, SPEAKER_01: embedding },
            segments: OLD.map((text, i) => ({
              start: i * 10,
              end: i * 10 + 5,
              text: `New ${i}.`,
              speaker: i === 0 ? 'SPEAKER_00' : 'SPEAKER_01',
              isParagraphStart: i === 0,
              words: say(text, i * 10),
            })),
          }),
        ),
      );
    const keep = (which: 'named' | 'all', source = `${id}/source`) =>
      keepSpeakers(id, key, source, which);
    publish();
    const untouched = files.get(`public/${key}`);
    await expect(keep('named')).resolves.toBe(false);
    await expect(keep('all', 'another file')).resolves.toBe(false);
    expect(files.get(`public/${key}`)).toBe(untouched);

    const [speaker] = await db
      .insert(Speaker)
      .values({ channelId, name: 'Paul', slug: id, updatedAt: new Date() })
      .returning();
    const speakerId = speaker?.id as string;
    await db
      .insert(SpeakerTagRequest)
      .values({ uploadRecordId: id, speakerLabel: 'guest', speakerId });
    // One that its channel hasn't answered counts as well.
    await expect(keep('named')).resolves.toBe(true);

    await db.insert(SpeakerParagraphLabel).values({
      paragraphId: at(2),
      label: 'guest',
      createdById: userId,
      updatedAt: new Date(),
    });
    await db.insert(SpeakerAttribution).values({
      uploadRecordId: id,
      speakerLabel: 'SPEAKER_00',
      speakerId,
      updatedAt: new Date(),
    });

    // The second time as a retry of the whole workflow would.
    for (const _ of [1, 2]) {
      publish();
      await expect(keep('named')).resolves.toBe(true);
      await storeTranscriptParagraphs(id, key, { keepSpeakers: true });
      await expect(
        db
          .select({
            text: TranscriptParagraph.text,
            speaker: TranscriptParagraph.speaker,
            label: SpeakerParagraphLabel.label,
            by: SpeakerParagraphLabel.createdById,
          })
          .from(TranscriptParagraph)
          .leftJoin(
            SpeakerParagraphLabel,
            eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
          )
          .where(eq(TranscriptParagraph.uploadRecordId, id))
          .orderBy(asc(TranscriptParagraph.order)),
      ).resolves.toEqual([
        { text: 'New 0. New 1.', speaker: 'SPEAKER_00', label: null, by: null },
        { text: 'New 2.', speaker: 'guest', label: 'guest', by: userId },
      ]);
      await expect(
        db
          .select({ label: SpeakerAttribution.speakerLabel })
          .from(SpeakerAttribution)
          .where(eq(SpeakerAttribution.uploadRecordId, id)),
      ).resolves.toEqual([{ label: 'SPEAKER_00' }]);
      await expect(
        db
          .select({ status: SpeakerTagRequest.status })
          .from(SpeakerTagRequest)
          .where(eq(SpeakerTagRequest.uploadRecordId, id)),
      ).resolves.toEqual([{ status: 'PENDING' }]);
    }
  });

  test('shows a transcript that a failed reprocess hid', async () => {
    const { id } = await addUpload();
    const row = { runId: randomUUID(), uploadRecordId: id };
    const [run] = await db
      .insert(Retranscription)
      .values({ ...row, mode: 'touch-up', dryRun: false })
      .returning();
    await db
      .update(UploadRecord)
      .set({ transcribingFinishedAt: null })
      .where(eq(UploadRecord.id, id));
    await expect(backUpTranscript(row, `${id}/source`, {})).resolves.toBeNull();
    const upload = await db.query.UploadRecord.findFirst({
      where: (t, { eq }) => eq(t.id, id),
    });
    expect(upload?.transcribingFinishedAt).toEqual(run?.startedAt);
  });

  test("rewritten files keep Greek marks, and aren't taken for others", async () => {
    const { id, at } = await addUpload();
    const metadata = { language: 'el' as const, text: 'λόγος', words: [] };
    await db.insert(Annotation).values({
      paragraphId: at(1),
      kind: 'ORIGINAL',
      startWord: 1,
      endWord: 3,
      rawSpan: 'x',
      metadata,
      updatedAt: new Date(),
    });
    await db
      .update(UploadRecord)
      .set({ transcriptEngine: COHERE_TRANSCRIBE_2 })
      .where(eq(UploadRecord.id, id));
    const key = `public/${id}/transcript.json`;
    const publish = () => publishStoredTranscript(id, `${id}/source`);
    const read = () => JSON.parse(files.get(key)?.toString() ?? '');
    await publish();
    const published = read();
    expect(
      published.segments
        .flatMap((s: { words: object[] }) => s.words)
        .filter((w: object) => 'original' in w),
    ).toEqual([
      expect.objectContaining({ original: { ...metadata, length: 2 } }),
    ]);

    // The same words with a failed run's speakers.
    files.set(
      key,
      Buffer.from(
        JSON.stringify({
          ...published,
          segments: published.segments.map((s: object) => ({
            ...s,
            speaker: 'SPEAKER_09',
          })),
        }),
      ),
    );
    await publish();
    expect(read()).toEqual(published);
  });

  test('restoring over kept speakers keeps the names given since', async () => {
    const restored = async (which: 'all' | null) => {
      const { id } = await addUpload();
      const key = `${id}/transcript.json`;
      await backUpTranscript(
        { runId: randomUUID(), uploadRecordId: id },
        `${id}/source`,
        {},
      );
      files.set(
        `public/${key}`,
        Buffer.from(
          JSON.stringify({
            language: 'en',
            engine: COHERE_TRANSCRIBE_2,
            segments: [
              {
                start: 0,
                end: 5,
                text: 'New.',
                speaker: 'SPEAKER_07',
                words: say('New.', 0),
              },
            ],
          }),
        ),
      );
      if (which) await keepSpeakers(id, key, `${id}/source`, which);
      await storeTranscriptParagraphs(
        id,
        key,
        which ? { keepSpeakers: true } : { forgetSpeakerNames: true },
      );
      const [speaker] = await db
        .insert(Speaker)
        .values({ channelId, name: 'Paul', slug: id, updatedAt: new Date() })
        .returning();
      await db.insert(SpeakerAttribution).values({
        uploadRecordId: id,
        speakerLabel: which ? 'SPEAKER_00' : 'SPEAKER_07',
        speakerId: speaker?.id as string,
        updatedAt: new Date(),
      });
      await restoreTranscript(id);
      return db.$count(
        SpeakerAttribution,
        eq(SpeakerAttribution.uploadRecordId, id),
      );
    };
    await expect(restored('all')).resolves.toBe(1);
    // Speakers of its own: the name could be of someone else.
    await expect(restored(null)).resolves.toBe(0);
  });

  test('corrected punctuation keeps the labels of single paragraphs', async () => {
    const { id } = await addUpload();
    const words = say('We begin here. And go on. Then we stop.', 0);
    const store = (starts: number[], text: typeof words, options = {}) => {
      files.set(
        `public/${id}/transcript.json`,
        Buffer.from(
          JSON.stringify({
            language: 'en',
            engine: 'cohere-transcribe-2.0',
            segments: starts.map((from, i) => {
              const own = text.slice(from, starts[i + 1]);
              return {
                start: own[0]?.start,
                end: own.at(-1)?.end,
                text: own.map((w) => w.word).join(' '),
                speaker: 'SPEAKER_00',
                paragraphIdx: i,
                isParagraphStart: true,
                words: own,
              };
            }),
          }),
        ),
      );
      return storeTranscriptParagraphs(id, `${id}/transcript.json`, options);
    };
    const labels = () =>
      db
        .select({
          text: TranscriptParagraph.text,
          label: SpeakerParagraphLabel.label,
        })
        .from(TranscriptParagraph)
        .leftJoin(
          SpeakerParagraphLabel,
          eq(SpeakerParagraphLabel.paragraphId, TranscriptParagraph.id),
        )
        .where(eq(TranscriptParagraph.uploadRecordId, id))
        .orderBy(TranscriptParagraph.order);

    await store([0, 3, 6], words);
    const last = await db.query.TranscriptParagraph.findFirst({
      where: (t, { and, eq }) => and(eq(t.uploadRecordId, id), eq(t.order, 2)),
    });
    await db.insert(SpeakerParagraphLabel).values({
      paragraphId: last?.id ?? '',
      label: 'SPEAKER_01',
      createdById: userId,
      updatedAt: new Date(),
    });
    const corrected = words.map((w) =>
      w.word === 'here.' ? { ...w, word: 'here' } : w,
    );
    await store([0, 6], corrected, { keepParagraphLabels: true });
    await expect(labels()).resolves.toEqual([
      { text: 'We begin here And go on.', label: null },
      { text: 'Then we stop.', label: 'SPEAKER_01' },
    ]);

    // Reprocessed: what's finished stays up, with its labels, until the new
    // one is ready.
    const show = (summarizedAt: Date, uploadFinalizedAt: Date) =>
      db
        .update(UploadRecord)
        .set({ summarizedAt, uploadFinalizedAt })
        .where(eq(UploadRecord.id, id));
    const [early, late] = [new Date('2026-12-01'), new Date('2026-12-02')];
    await show(late, early);
    await store([0, 3, 6], words, { provisional: true });
    await expect(labels()).resolves.toHaveLength(2);
    // Not in the wrong language.
    const inLanguage = (transcriptLanguage: string) =>
      db
        .update(UploadRecord)
        .set({ transcriptLanguage })
        .where(eq(UploadRecord.id, id));
    await inLanguage('cy');
    await store([0, 3, 6], words, { provisional: true });
    await expect(labels()).resolves.toHaveLength(3);
    await store([0, 6], words);
    await show(late, early);
    await store([0, 3, 6], words, { provisional: true });
    await expect(labels()).resolves.toHaveLength(2);
    // The file was replaced, so the transcript is another recording's.
    await show(early, late);
    await store([0, 3, 6], words, { provisional: true });
    await expect(labels()).resolves.toEqual([
      { text: 'We begin here.', label: null },
      { text: 'And go on.', label: null },
      { text: 'Then we stop.', label: null },
    ]);
  });

  test('counts the words of both transcripts', async () => {
    const { id } = await addUpload();
    files.set(
      'ingest/words',
      gzipSync(JSON.stringify({ words: say('Turn with me', 0) })),
    );
    await expect(compareTranscripts(id, 'words')).resolves.toEqual({
      stats: { oldWords: 22, newWords: 3 },
    });
    await expect(countTranscriptWords(id)).resolves.toBe(22);
  });

  test('annotations worked out from the old words are refused', async () => {
    const { id } = await addUpload();
    const read = await paragraphsOf(id);
    const check = () => db.transaction((tx) => assertSameWords(tx, read));
    await expect(check()).resolves.toBeUndefined();
    await (
      await start(id)
    )();
    await expect(check()).rejects.toThrow(/transcript changed/);
  });

  test('a deleted upload gets nothing written', async () => {
    const { id } = await addUpload();
    const reword = await start(id);
    await db
      .update(UploadRecord)
      .set({ deletedAt: new Date() })
      .where(eq(UploadRecord.id, id));
    await expect(reword()).resolves.toMatchObject({ status: 'held_back' });
    await writeTranscriptFiles(id, `${id}/source`);
    await expect(restoreTranscript(id)).rejects.toThrow(/deleted/);
    expect([...files.keys()]).toEqual(['ingest/words']);
  });

  test('an upload the pipeline is working on is left alone', async () => {
    const { id } = await addUpload();
    await expect(prepare(id, 'full')).resolves.toMatchObject({
      ok: true,
    });
    const busy = { ok: false, reason: expect.stringContaining('processed') };
    for (const workflow of [
      `processMedia:${id}/source`,
      `reprocessUpload:${id}`,
    ]) {
      running.add(workflow);
      await expect(prepare(id, 'full')).resolves.toEqual(busy);
      running.clear();
    }

    // Started since, while this waited for a GPU.
    const reword = await start(id);
    running.add(`reprocessUpload:${id}`);
    await expect(reword()).resolves.toMatchObject({ status: 'held_back' });
    running.clear();
    await db
      .update(UploadRecord)
      .set({ finalizedUploadKey: `${id}/another` })
      .where(eq(UploadRecord.id, id));
    await expect(reword()).resolves.toEqual({
      status: 'held_back',
      reason: 'its file was replaced',
    });
  });

  test("Transcribe 2's own transcript is only made again whole", async () => {
    const { id } = await addUpload({ transcriptEngine: COHERE_TRANSCRIBE_2 });
    for (const mode of ['reconcile', 'whole-sermon'] as const) {
      await expect(prepare(id, mode)).resolves.toMatchObject({
        ok: false,
        reason: expect.stringContaining('whole transcript already'),
      });
    }
    await expect(prepare(id, 'full')).resolves.toMatchObject({
      ok: true,
    });

    // One whose words an earlier run replaced, whether or not it went on.
    const { id: replaced } = await addUpload();
    const reword = await start(replaced);
    await expect(hasReplacedWords(replaced)).resolves.toBe(false);
    await reword({ dryRun: true });
    await expect(hasReplacedWords(replaced)).resolves.toBe(false);
    // A failed reprocess had cleared its finish time.
    const { id: failed } = await addUpload({ transcribingFinishedAt: null });
    await (
      await start(failed)
    )();
    await expect(hasReplacedWords(failed)).resolves.toBe(true);
    // Touching up has stats as well, and is of another transcript.
    const became = (mode: 'touch-up' | 'reconcile') =>
      db
        .update(Retranscription)
        .set({ mode })
        .where(eq(Retranscription.uploadRecordId, failed));
    await became('touch-up');
    await expect(hasReplacedWords(failed)).resolves.toBe(false);
    await became('reconcile');
    await db
      .update(Retranscription)
      .set({ status: 'failed' })
      .where(eq(Retranscription.uploadRecordId, failed));
    await expect(prepare(failed, 'reconcile')).resolves.toEqual(
      expect.objectContaining({ ok: true }),
    );
    // A `full` run that transcribed it and then stored nothing.
    const full = { runId: randomUUID(), uploadRecordId: failed };
    await db
      .insert(Retranscription)
      .values({ ...full, mode: 'full', dryRun: false });
    await backUpTranscript(full, `${failed}/source`, {});
    await expect(hasReplacedWords(failed)).resolves.toBe(true);
    await db
      .update(UploadRecord)
      .set({ transcribingFinishedAt: new Date(Date.now() + 60_000) })
      .where(eq(UploadRecord.id, failed));
    await publishStoredTranscript(failed, `${failed}/source`, full);
    await expect(hasReplacedWords(failed)).resolves.toBe(true);
    // Transcribed from scratch since.
    await db
      .update(UploadRecord)
      .set({ transcribingFinishedAt: new Date(Date.now() + 60_000) })
      .where(eq(UploadRecord.id, failed));
    await expect(hasReplacedWords(failed)).resolves.toBe(false);

    // Processed while it waited for its turn in a batch.
    const { id: waited } = await addUpload();
    const selection = select({
      scope: { kind: 'uploads', uploadRecordIds: [waited] },
    });
    const replace = await start(waited, NEW, selection);
    await db
      .update(Retranscription)
      .set({ startedAt: new Date(Date.now() - 60_000) })
      .where(eq(Retranscription.uploadRecordId, waited));
    await db
      .update(UploadRecord)
      .set({ transcribingFinishedAt: new Date() })
      .where(eq(UploadRecord.id, waited));
    await prepare(waited, 'reconcile', selection.runId);
    await replace();
    await expect(hasReplacedWords(waited)).resolves.toBe(true);
  });

  test('a failed or cancelled reprocess does not shut an upload out', async () => {
    await addUpload({
      transcribingStartedAt: null,
      transcribingFinishedAt: null,
    });
    await addUpload({ transcribingStartedAt: new Date() });
    await expect(countRetranscribeUploads(select())).resolves.toBe(2);
  });

  test("a backup is not overwritten with a stopped full run's files", async () => {
    const { id } = await addUpload();
    const row = { runId: randomUUID(), uploadRecordId: id };
    files.set(`public/${id}/transcript.json`, Buffer.from('{}'));
    await backUpTranscript(row, `${id}/source`, {});
    const key = `ingest/${id}/source.whisper-transcript.json.gz`;
    const kept = files.get(key);
    files.set(
      `public/${id}/transcript.json`,
      Buffer.from('{"engine":"cohere-transcribe-2.0"}'),
    );
    await backUpTranscript(row, `${id}/source`, {});
    expect(files.get(key)).toBe(kept);
  });

  test('an upload that is given up on is as it was before', async () => {
    const { id } = await addUpload();
    const upload = eq(UploadRecord.id, id);
    const read = async () =>
      (
        await db
          .select({
            started: UploadRecord.transcribingStartedAt,
            finished: UploadRecord.transcribingFinishedAt,
            progress: UploadRecord.transcribingProgress,
          })
          .from(UploadRecord)
          .where(upload)
      )[0];
    const before = await read();
    const selection = { ...select(), mode: 'full' as const };
    await claimRetranscribeBatch(selection, 1);
    const row = { runId: selection.runId, uploadRecordId: id };
    await backUpTranscript(row, `${id}/source`, {});
    const now = new Date();
    await db
      .update(UploadRecord)
      .set({
        transcribingStartedAt: now,
        transcribingFinishedAt: now,
        transcribingProgress: 0.15,
      })
      .where(upload);
    await publishStoredTranscript(id, `${id}/source`, row);
    await expect(read()).resolves.toEqual({
      started: null,
      finished: before?.finished,
      progress: 1,
    });
  });

  test('a failed full run leaves the old transcript showing', async () => {
    const finishedAt = async (id: string) =>
      (
        await db
          .select({ at: UploadRecord.transcribingFinishedAt })
          .from(UploadRecord)
          .where(eq(UploadRecord.id, id))
      )[0]?.at;
    const cleared = {
      transcribingStartedAt: null,
      transcribingFinishedAt: null,
    };
    const { id } = await addUpload(cleared);
    const row = { runId: randomUUID(), uploadRecordId: id };
    // Not for a file the transcript isn't of.
    await publishStoredTranscript(id, 'another');
    await expect(finishedAt(id)).resolves.toBeNull();
    await publishStoredTranscript(id, `${id}/source`);
    await expect(finishedAt(id)).resolves.toBeInstanceOf(Date);

    await db.update(UploadRecord).set(cleared).where(eq(UploadRecord.id, id));
    await backUpTranscript(row, `${id}/source`, {});
    await publishStoredTranscript(id, await restoreTranscript(id));
    await expect(finishedAt(id)).resolves.toBeInstanceOf(Date);

    // New words are the transcript, so they show as well.
    await db.update(UploadRecord).set(cleared).where(eq(UploadRecord.id, id));
    await (
      await start(id)
    )();
    await expect(finishedAt(id)).resolves.toBeInstanceOf(Date);
  });

  test("a full run that stored nothing puts Whisper's files back", async () => {
    const { id } = await addUpload();
    const vtt = `public/${id}/transcript.vtt`;
    files.set(vtt, Buffer.from("Whisper's"));
    const row = { runId: randomUUID(), uploadRecordId: id };
    await backUpTranscript(row, `${id}/source`, {});
    files.set(vtt, Buffer.from('new'));
    await publishStoredTranscript(id, `${id}/source`);
    expect(files.get(vtt)?.toString()).toBe("Whisper's");

    // On Transcribe 2 already, there's no telling by the engine.
    await db
      .update(UploadRecord)
      .set({ transcriptEngine: 'cohere-transcribe-2.0' })
      .where(eq(UploadRecord.id, id));
    const publish = async (text: string) => {
      files.set(vtt, Buffer.from('new'));
      files.set(
        `public/${id}/transcript.json`,
        Buffer.from(
          JSON.stringify({
            language: 'en',
            segments: [
              {
                start: 0,
                end: 9,
                text,
                speaker: 'SPEAKER_00',
                words: say(text, 0),
              },
            ],
          }),
        ),
      );
      await publishStoredTranscript(id, `${id}/source`);
      return files.get(vtt)?.toString();
    };
    await expect(publish('Something else')).resolves.toContain('Turn with me');
    await expect(publish(OLD.join(' '))).resolves.toBe('new');

    // Nor once the file was replaced, whose own files may be there.
    files.set(vtt, Buffer.from('new'));
    await writeTranscriptFiles(id, `${id}/replaced`);
    expect(files.get(vtt)?.toString()).toBe('new');
  });

  test("a new file stops work on the old one's transcript", async () => {
    const { id } = await addUpload();
    running.add(`reprocessUpload:${id}`);
    running.add(`retranscribeUpload:${id}`);
    running.add('reprocessUpload:someone-else');
    await finalizeUploadRecord(id, userId, `${id}/another`);
    expect([...running]).toEqual(['reprocessUpload:someone-else']);
  });

  test('full writes nothing once the file was replaced', async () => {
    const { id } = await addUpload();
    const row = { runId: randomUUID(), uploadRecordId: id };
    await db
      .update(UploadRecord)
      .set({ finalizedUploadKey: `${id}/another` })
      .where(eq(UploadRecord.id, id));
    await expect(backUpTranscript(row, `${id}/source`, {})).resolves.toBe(
      'its file was replaced',
    );
    running.add(`processMedia:${id}/another`);
    await expect(backUpTranscript(row, `${id}/another`, {})).resolves.toBe(
      'it is being processed already',
    );
    expect(
      [...files.keys()].filter((key) => key.includes('whisper-transcript')),
    ).toEqual([]);
  });

  test("a replaced file's old transcript is left alone", async () => {
    const at = (day: number) => new Date(Date.UTC(2026, 1, day));
    const replaced = {
      uploadFinalizedAt: at(2),
      transcodingFinishedAt: at(3),
      transcribingFinishedAt: at(1),
      summarizedAt: at(1),
    };
    // The new file's transcription failed, or its transcode did.
    const stale = [
      await addUpload(replaced),
      await addUpload({ ...replaced, transcribingFinishedAt: null }),
      await addUpload({
        ...replaced,
        transcodingFinishedAt: null,
        transcribingFinishedAt: at(3),
      }),
    ];
    // Done, or only a later reprocess of the same file failed.
    const { id: done } = await addUpload({
      ...replaced,
      transcribingFinishedAt: at(3),
    });
    const { id: failedLater } = await addUpload({
      ...replaced,
      transcribingFinishedAt: null,
      summarizedAt: at(3),
    });
    const picked = await claimRetranscribeBatch(select(), 9);
    expect(picked.map((u) => u.id).sort()).toEqual([done, failedLater].sort());
    for (const { id } of stale) {
      await expect(prepare(id, 'full')).resolves.toEqual({
        ok: false,
        reason: 'its file was replaced and has not been processed since',
      });
    }
  });

  test('a bulk reprocess passes over uploads being retranscribed', async () => {
    const values = { transcodingFinishedAt: new Date() };
    const { id: busy } = await addUpload(values);
    const { id: free } = await addUpload(values);
    running.add(`retranscribeUpload:${busy}`);
    const ids = async (processingScope: 'transcode' | 'transcribe') =>
      (
        await getReprocessBatch({ kind: 'channel', channelId }, 10, null, {
          processingScope,
        })
      ).items
        .map((i) => i.id)
        .filter((id) => id === busy || id === free);
    await expect(ids('transcribe')).resolves.toEqual([free]);
    await expect(ids('transcode')).resolves.toHaveLength(2);

    // Its first run may still be annotating it.
    running.delete(`retranscribeUpload:${busy}`);
    running.add(`processMedia:${busy}/source`);
    await expect(ids('transcribe')).resolves.toEqual([free]);
  });

  test('a bulk reprocess can pass over what the current pipeline did', async () => {
    const values = { transcodingFinishedAt: new Date() };
    const { id: old } = await addUpload({
      ...values,
      transcriptPipelineVersion: 1,
    });
    const { id: retranscribed } = await addUpload(values);
    const { id: reworded } = await addUpload(values);
    await addUpload({ ...values, deletedAt: new Date() });
    await addUpload({
      ...values,
      transcriptPipelineVersion: CURRENT_TRANSCRIPT_PIPELINE_VERSION,
    });
    const ids = async (olderTranscriptOnly: boolean) =>
      (
        await getReprocessBatch({ kind: 'channel', channelId }, 10, null, {
          processingScope: 'transcribe',
          olderTranscriptOnly,
        })
      ).items
        .map((i) => i.id)
        .sort();
    await expect(ids(false)).resolves.toHaveLength(5);
    await expect(ids(true)).resolves.toEqual(
      [old, retranscribed, reworded].sort(),
    );

    for (const [id, mode] of [
      [retranscribed, 'whole-sermon'],
      // Keeps its annotations, so they're still the old version's.
      [reworded, 'reconcile'],
    ] as const) {
      const selection = select({
        mode,
        scope: { kind: 'uploads', uploadRecordIds: [id] },
      });
      await claimRetranscribeBatch(selection, 1);
      await finishRetranscription(
        { runId: selection.runId, uploadRecordId: id },
        { status: 'done' },
      );
    }
    await expect(ids(true)).resolves.toEqual([old, reworded].sort());

    // New words, not annotated yet.
    await (
      await start(retranscribed)
    )({ mode: 'whole-sermon' });
    await expect(ids(true)).resolves.toEqual(
      [old, retranscribed, reworded].sort(),
    );
  });

  test('replacing the paragraphs puts back the transcript version', async () => {
    const { id } = await addUpload({
      transcriptPipelineVersion: CURRENT_TRANSCRIPT_PIPELINE_VERSION,
    });
    files.set(
      `public/${id}/transcript.json`,
      Buffer.from(
        JSON.stringify({
          language: 'en',
          segments: [{ start: 0, end: 5, text: 'New.', words: say('New.', 0) }],
        }),
      ),
    );
    const version = async () =>
      (
        await db
          .select({ version: UploadRecord.transcriptPipelineVersion })
          .from(UploadRecord)
          .where(eq(UploadRecord.id, id))
      )[0]?.version;
    const store = () => storeTranscriptParagraphs(id, `${id}/transcript.json`);
    await expect(store()).resolves.toMatchObject({
      changed: true,
      outdated: false,
    });
    expect(await version()).toBe(1);
    // The same transcript again, whose annotations are an older version's.
    await expect(store()).resolves.toMatchObject({
      changed: false,
      outdated: true,
    });

    await recordTranscriptPipelineVersion(id, 'an/earlier-file');
    expect(await version()).toBe(1);
    await recordTranscriptPipelineVersion(id, `${id}/source`);
    expect(await version()).toBe(CURRENT_TRANSCRIPT_PIPELINE_VERSION);
  });

  const optionsFor = async (id: string, workflowId = `processMedia:${id}`) => {
    const current = vi.spyOn(Context, 'current').mockReturnValue({
      info: { workflowExecution: { workflowId } },
    } as never);
    try {
      return await getTranscribeOptions(id);
    } finally {
      current.mockRestore();
    }
  };
  test.each([
    ['a new upload', {}, false],
    ['a transcoded one', { transcodingFinishedAt: new Date() }, true],
    // Replacing its file failed, which clears the time.
    ['one with old renditions', { variants: ['VIDEO_720P' as const] }, true],
  ])('says whether %s plays already', async (_, values, playable) => {
    const { id } = await addUpload(values);
    await expect(optionsFor(id)).resolves.toMatchObject({ playable });
  });

  test('may play the file being replaced, while that is still processed', async () => {
    const { id } = await addUpload();
    running.add(`processMedia:${id}`);
    await expect(optionsFor(id)).resolves.toMatchObject({ playable: false });
    await expect(optionsFor(id, 'another')).resolves.toMatchObject({
      playable: true,
    });

    running.clear();
    visibility.down = true;
    try {
      // Can't tell, so it waits rather than fail the upload.
      await expect(optionsFor(id)).resolves.toMatchObject({ playable: true });
    } finally {
      visibility.down = false;
    }
  });

  test('uploads an earlier run could not do come last', async () => {
    const { id: popular } = await addUpload({ score: 9 });
    const { id: other } = await addUpload({ score: 1 });
    const first = select();
    await claimRetranscribeBatch(first, 1);
    await finishRetranscription(
      { runId: first.runId, uploadRecordId: popular },
      { status: 'held_back' },
    );
    const second = select();
    const picked = await claimRetranscribeBatch(second, 2);
    expect(picked.map((u) => u.id)).toEqual([other, popular]);

    // One only waiting when its run was cancelled keeps its place.
    await db
      .delete(Retranscription)
      .where(eq(Retranscription.runId, first.runId));
    await cancelUnfinishedRetranscriptions(second.runId);
    const third = await claimRetranscribeBatch(select(), 2);
    expect(third.map((u) => u.id)).toEqual([popular, other]);
  });

  test.each([
    ['full', 'done', true],
    ['whole-sermon', 'done', true],
    ['reconcile', 'done', false],
    ['full', 'failed', false],
  ] as const)(
    '%s that is %s: the annotation backfill can skip it: %s',
    async (mode, status, skips) => {
      const { id } = await addUpload();
      const selection = { ...select(), mode };
      await claimRetranscribeBatch(selection, 1);
      await finishRetranscription(
        { runId: selection.runId, uploadRecordId: id },
        { status },
      );
      const [row] = await db
        .select({ at: UploadRecord.annotationsBackfilledAt })
        .from(UploadRecord)
        .where(eq(UploadRecord.id, id));
      expect(row?.at instanceof Date).toBe(skips);
    },
  );

  test('restoring puts back when the upload was transcribed', async () => {
    const { id } = await addUpload();
    const times = {
      transcribingStartedAt: new Date('2025-01-01T00:00:00Z'),
      transcribingFinishedAt: new Date('2025-01-01T01:00:00Z'),
      annotationsBackfilledAt: null,
    };
    const upload = eq(UploadRecord.id, id);
    await db.update(UploadRecord).set(times).where(upload);
    const selection = { ...select(), mode: 'full' as const };
    await claimRetranscribeBatch(selection, 1);
    const row = { runId: selection.runId, uploadRecordId: id };
    await backUpTranscript(row, `${id}/source`, {});
    const now = new Date();
    await db
      .update(UploadRecord)
      .set({ transcribingStartedAt: now, transcribingFinishedAt: now })
      .where(upload);
    await finishRetranscription(row, { status: 'done' });

    await restoreTranscript(id);

    const [restored] = await db
      .select({
        transcribingStartedAt: UploadRecord.transcribingStartedAt,
        transcribingFinishedAt: UploadRecord.transcribingFinishedAt,
        annotationsBackfilledAt: UploadRecord.annotationsBackfilledAt,
      })
      .from(UploadRecord)
      .where(upload);
    expect(restored).toEqual(times);
  });

  test('the first reason an upload ended with is kept', async () => {
    const { id } = await addUpload();
    const selection = select();
    await claimRetranscribeBatch(selection, 1);
    const row = { runId: selection.runId, uploadRecordId: id };
    await finishRetranscription(row, { status: 'failed', reason: 'cancelled' });
    await finishRetranscription(row, { status: 'failed', reason: 'wrapper' });
    await expect(
      db
        .select({ reason: Retranscription.reason })
        .from(Retranscription)
        .where(eq(Retranscription.runId, selection.runId)),
    ).resolves.toEqual([{ reason: 'cancelled' }]);
  });

  test("a failed attempt's own time isn't kept as Whisper's", async () => {
    const { id } = await addUpload();
    await db
      .delete(TranscriptParagraph)
      .where(eq(TranscriptParagraph.uploadRecordId, id));
    await keepEarlierTranscriptionRun(id);
    await expect(
      db.$count(TranscriptionRun, eq(TranscriptionRun.uploadRecordId, id)),
    ).resolves.toBe(0);
  });

  test("a replaced file's time isn't kept with the new one's length", async () => {
    const { id } = await addUpload({ uploadFinalizedAt: new Date() });
    await keepEarlierTranscriptionRun(id);
    await expect(
      db.$count(TranscriptionRun, eq(TranscriptionRun.uploadRecordId, id)),
    ).resolves.toBe(0);
  });

  test('closes the rows of a run that was terminated, not its own', async () => {
    const [mine, other] = [select(), select()];
    await addUpload();
    await claimRetranscribeBatch(mine, 1);
    await claimRetranscribeBatch(other, 1);
    await closeAbandonedRetranscriptions(mine.runId);
    const rows = await db
      .select({ runId: Retranscription.runId, status: Retranscription.status })
      .from(Retranscription)
      .where(inArray(Retranscription.runId, [mine.runId, other.runId]));
    expect(new Map(rows.map((r) => [r.runId, r.status]))).toEqual(
      new Map([
        [mine.runId, 'running'],
        [other.runId, 'failed'],
      ]),
    );
  });

  test('leaves a restored upload to Whisper until its file is replaced', async () => {
    const { id } = await addUpload();
    await db.insert(Retranscription).values({
      runId: randomUUID(),
      uploadRecordId: id,
      mode: 'reconcile',
      dryRun: false,
      status: 'restored',
      startedAt: new Date('2026-01-02T00:00:00Z'),
    });
    await expect(countRetranscribeUploads(select())).resolves.toBe(0);
    const later = new Date('2026-01-03T00:00:00Z');
    await db
      .update(UploadRecord)
      .set({
        uploadFinalizedAt: later,
        transcodingFinishedAt: later,
        transcribingFinishedAt: later,
      })
      .where(eq(UploadRecord.id, id));
    await expect(countRetranscribeUploads(select())).resolves.toBe(1);
  });

  test('claims more while others are in progress', async () => {
    for (let i = 0; i < 4; i++) await addUpload();
    const selection = select();
    const claim = async (size: number, inProgress: string[]) =>
      (await claimMoreRetranscriptions(selection, size, inProgress)).map(
        (u) => u.id,
      );
    const [done, slow] = await claim(2, []);
    await finishRetranscription(
      { runId: selection.runId, uploadRecordId: done! },
      { status: 'done' },
    );
    const more = await claim(1, [slow!]);
    expect(more).toHaveLength(1);
    expect([done, slow]).not.toContain(more[0]);
    // A lost attempt's are handed back, without the one in progress.
    await expect(claim(1, [slow!])).resolves.toEqual(more);
    const last = await claim(9, [slow!, ...more]);
    expect(last).toHaveLength(1);
    await expect(claim(9, [slow!, ...more, ...last])).resolves.toEqual([]);
  });

  test('picks English uploads on Whisper, most popular first, once per run', async () => {
    const [popular, plain, unknown] = [
      await addUpload({ score: 5 }),
      await addUpload({ score: 1 }),
      await addUpload({ score: 0, transcriptLanguage: null }),
    ];
    await addUpload({ transcriptEngine: 'cohere-transcribe-2.0' });
    await addUpload({ languageOverride: 'EL' });
    await addUpload({ transcriptLanguage: 'es' });
    await addUpload({ deletedAt: new Date() });
    const selection = select();
    await expect(countRetranscribeUploads(selection)).resolves.toBe(3);

    const first = await claimRetranscribeBatch(selection, 2);
    expect(first.map((i) => i.id)).toEqual([popular.id, plain.id]);
    // Nothing finished, so a retried claim hands the same ones back.
    const again = await claimRetranscribeBatch(selection, 2);
    expect(again.map((i) => i.id).sort()).toEqual(
      first.map((i) => i.id).sort(),
    );
    for (const { id } of first) {
      await finishRetranscription(
        { runId: selection.runId, uploadRecordId: id },
        { status: 'held_back', reason: 'x' },
      );
    }
    const rest = await claimRetranscribeBatch(selection, 2);
    expect(rest.map((i) => i.id)).toEqual([unknown.id]);
    await cancelUnfinishedRetranscriptions(selection.runId);
    await expect(claimRetranscribeBatch(selection, 2)).resolves.toEqual([]);
    // A later run tries them all again.
    await expect(countRetranscribeUploads(select())).resolves.toBe(3);
    await expect(
      db
        .select()
        .from(Retranscription)
        .where(eq(Retranscription.runId, selection.runId)),
    ).resolves.toHaveLength(3);
  });

  describe('touch-up', () => {
    const language = 'sv';
    const publish = async (id: string, options = {}) => {
      const { json } = transcriptFiles(await paragraphsOf(id), {
        language,
        engine: WHISPER,
        ...options,
      });
      files.set(`public/${id}/transcript.json`, Buffer.from(json));
    };

    test("picks Whisper's transcripts in its languages, once", async () => {
      const [a, b] = [
        await addUpload({ transcriptLanguage: language, score: 1 }),
        await addUpload({
          transcriptLanguage: language,
          channelId: whisperChannelId,
        }),
      ];
      await addUpload();
      await addUpload({
        transcriptLanguage: language,
        transcriptEngine: COHERE_TRANSCRIBE_2,
      });
      const inChannel = (id: string) =>
        select({
          mode: 'touch-up',
          languages: [language],
          scope: { kind: 'channel', channelId: id },
        });
      const selection = inChannel(channelId);
      const picked = await claimRetranscribeBatch(selection, 10);
      expect(picked.map((i) => i.id)).toEqual([a.id]);
      // One that always uses Whisper is no exception: the words stay its.
      await expect(
        countRetranscribeUploads(inChannel(whisperChannelId)),
      ).resolves.toBe(1);
      await expect(prepare(b.id, 'touch-up')).resolves.toMatchObject({
        ok: false,
        reason: 'its transcript file is missing',
      });
      await finishRetranscription(
        { runId: selection.runId, uploadRecordId: a.id },
        { status: 'done' },
      );
      await expect(
        countRetranscribeUploads(inChannel(channelId)),
      ).resolves.toBe(0);
      // Transcribed again since, perhaps without being touched up.
      await db
        .update(UploadRecord)
        .set({ transcribingFinishedAt: new Date(Date.now() + 60_000) })
        .where(eq(UploadRecord.id, a.id));
      await expect(
        countRetranscribeUploads(inChannel(channelId)),
      ).resolves.toBe(1);
    });

    test('says why a named upload is left alone', async () => {
      const { id } = await addUpload({ transcriptLanguage: language });
      await publish(id);
      await expect(prepare(id, 'touch-up')).resolves.toMatchObject({
        ok: true,
      });
      await publish(id, { touchedUp: true });
      await expect(prepare(id, 'touch-up')).resolves.toEqual({
        ok: false,
        reason: 'it has been touched up already',
      });
      // A run that was terminated before it stored what it published.
      const { json } = transcriptFiles(
        (await paragraphsOf(id)).map((p) => ({
          ...p,
          words: p.words.map((w) => ({ ...w, word: `${w.word}!` })),
        })),
        { language, engine: WHISPER, touchedUp: true },
      );
      files.set(`public/${id}/transcript.json`, Buffer.from(json));
      await expect(prepare(id, 'touch-up')).resolves.toMatchObject({
        ok: true,
      });
      const file = JSON.parse(
        files.get(`public/${id}/transcript.json`)?.toString() ?? '',
      );
      expect(file.touchedUp).toBeUndefined();
      expect(JSON.stringify(file)).not.toContain('this!');
      await publish(id, { language: 'en', engine: COHERE_TRANSCRIBE_2 });
      await expect(prepare(id, 'touch-up')).resolves.toMatchObject({
        ok: false,
        reason: expect.stringContaining('stopped halfway'),
      });
      await publish(id, { language: 'zh' });
      await expect(prepare(id, 'touch-up')).resolves.toEqual({
        ok: false,
        reason: "touching up isn't set up for its language (zh)",
      });
    });

    test("a run that stopped halfway leaves Whisper's files in the backup", async () => {
      const { id } = await addUpload({ transcriptLanguage: language });
      await publish(id);
      const key = `public/${id}/transcript.json`;
      // With text that has no timed word, as older ones have.
      const original = `${files.get(key)?.toString()} `;
      files.set(key, Buffer.from(original));
      const row = { runId: randomUUID(), uploadRecordId: id };
      await backUpTranscript(row, `${id}/source`, {});
      const stopped = {
        'after publishing': { touchedUp: true, engine: WHISPER },
        'before the touch-up': { engine: WHISPER },
      };
      for (const options of Object.values(stopped)) {
        files.set(
          key,
          Buffer.from(
            transcriptFiles(
              [{ ...(await paragraphsOf(id))[0]!, words: say('Other.', 0) }],
              { language, ...options },
            ).json,
          ),
        );
        await expect(prepare(id, 'touch-up')).resolves.toMatchObject({
          ok: true,
        });
        await backUpTranscript(row, `${id}/source`, {});
        files.delete(key);
        await publishStoredTranscript(id, `${id}/source`);
        expect(files.get(key)?.toString()).toBe(original);
      }
    });

    test('restoring brings the old transcript back, with names given since', async () => {
      const { id, annotations } = await addUpload({
        transcriptLanguage: language,
      });
      await publish(id);
      const original = files.get(`public/${id}/transcript.json`);
      const before = await paragraphsOf(id);
      const selection = select({
        mode: 'touch-up',
        scope: { kind: 'uploads', uploadRecordIds: [id] },
      });
      await claimRetranscribeBatch(selection, 1);
      const row = { runId: selection.runId, uploadRecordId: id };
      await expect(
        backUpTranscript(row, `${id}/source`, {}),
      ).resolves.toBeNull();

      const [first, ...rest] = before;
      files.set(
        `public/${id}/transcript.json`,
        Buffer.from(
          transcriptFiles(
            [
              {
                ...(first as (typeof before)[number]),
                words: say('Corrected.', 0),
              },
              ...rest,
            ],
            { language, engine: WHISPER, touchedUp: true },
          ).json,
        ),
      );
      await storeTranscriptParagraphs(id, `${id}/transcript.json`, {
        keepParagraphLabels: true,
        runId: row.runId,
      });
      await expect(annotationsOf(id)).resolves.toEqual([]);
      const marked = () =>
        db
          .select({ at: UploadRecord.annotationsBackfilledAt })
          .from(UploadRecord)
          .where(eq(UploadRecord.id, id));
      await expect(marked()).resolves.toEqual([{ at: null }]);
      await finishRetranscription(row, { status: 'done' });
      // Another run doesn't take the corrected one for Whisper's.
      const saved = files.get(`ingest/${id}/source.whisper-transcript.json.gz`);
      expect(saved).toBeDefined();
      await expect(
        backUpTranscript(row, `${id}/source`, {}),
      ).resolves.toBeNull();
      expect(
        files.get(`ingest/${id}/source.whisper-transcript.json.gz`),
      ).toEqual(saved);
      // Nor does a `full` run that fails put Whisper's files back over it.
      const corrected = files.get(`public/${id}/transcript.vtt`)?.toString();
      files.set(
        `public/${id}/transcript.json`,
        Buffer.from(
          JSON.stringify({
            language: 'en',
            engine: COHERE_TRANSCRIBE_2,
            segments: [
              { start: 0, end: 5, text: 'New.', words: say('New.', 0) },
            ],
          }),
        ),
      );
      await publishStoredTranscript(id, `${id}/source`);
      const republished = JSON.parse(
        files.get(`public/${id}/transcript.json`)?.toString() ?? '',
      );
      expect(republished).toMatchObject({ engine: WHISPER, touchedUp: true });
      expect(republished.segments[0].text).toBe('Corrected.');
      expect(corrected).not.toBe(
        files.get(`public/${id}/transcript.vtt`)?.toString(),
      );
      const [speaker] = await db
        .insert(Speaker)
        .values({ channelId, name: 'Paul', slug: id, updatedAt: new Date() })
        .returning();
      await db.insert(SpeakerAttribution).values({
        uploadRecordId: id,
        speakerLabel: 'SPEAKER_00',
        speakerId: speaker?.id as string,
        updatedAt: new Date(),
      });

      await db.insert(SpeakerParagraphLabel).values({
        paragraphId: (await paragraphsOf(id))[1]?.id as string,
        label: 'guest',
        createdById: userId,
        updatedAt: new Date(),
      });

      await publishStoredTranscript(id, await restoreTranscript(id));
      await expect(
        db
          .select({ label: SpeakerParagraphLabel.label })
          .from(SpeakerParagraphLabel)
          .where(eq(SpeakerParagraphLabel.paragraphId, before[1]?.id ?? '')),
      ).resolves.toEqual([{ label: 'guest' }]);
      const texts = (rows: typeof before) => rows.map((p) => p.text);
      expect(texts(await paragraphsOf(id))).toEqual(texts(before));
      await expect(annotationsOf(id)).resolves.toHaveLength(annotations.length);
      expect(files.get(`public/${id}/transcript.json`)?.toString()).toBe(
        original?.toString(),
      );
      await expect(
        db.$count(
          SpeakerAttribution,
          eq(SpeakerAttribution.uploadRecordId, id),
        ),
      ).resolves.toBe(1);
      // Someone preferred the old one.
      await expect(
        countRetranscribeUploads(
          select({ mode: 'touch-up', scope: { kind: 'channel', channelId } }),
        ),
      ).resolves.toBe(0);
    });
  });

  test('a channel that always uses Whisper is never retranscribed', async () => {
    const { id } = await addUpload({ channelId: whisperChannelId });
    const scope = { kind: 'uploads' as const, uploadRecordIds: [id] };
    await expect(countRetranscribeUploads(select({ scope }))).resolves.toBe(0);
    await expect(prepare(id, 'reconcile')).resolves.toEqual({
      ok: false,
      reason: 'its channel always uses Whisper',
    });
  });

  test("keeps the first run's time, then each run's own", async () => {
    const { id } = await addUpload();
    await prepare(id, 'reconcile');
    const run = {
      engine: 'cohere-transcribe-2.0',
      kind: 'reword' as const,
      timings: { audioSeconds: 1800, recognizeSeconds: 20, gpu: 'RTX 5090' },
    };
    await recordTranscriptionRun(id, 'k', run);
    await recordTranscriptionRun(id, 'k', run);
    await keepEarlierTranscriptionRun(id);
    const runs = await db
      .select()
      .from(TranscriptionRun)
      .where(eq(TranscriptionRun.uploadRecordId, id))
      .orderBy(asc(TranscriptionRun.kind));
    expect(runs).toMatchObject([
      {
        kind: 'backfilled',
        engine: 'whisper',
        audioSeconds: 1800,
        recognizeSeconds: null,
        totalSeconds: 300,
      },
      { kind: 'reword', recognizeSeconds: 20, gpu: 'RTX 5090' },
    ]);
  });

  test('drops the study guide, which quotes the old words', async () => {
    const { id } = await addUpload();
    await db.insert(StudyGuide).values({
      uploadRecordId: id,
      content: {},
      version: 1,
      model: 'm',
      updatedAt: new Date(),
    });
    await (
      await start(id)
    )();
    await expect(
      db.select().from(StudyGuide).where(eq(StudyGuide.uploadRecordId, id)),
    ).resolves.toEqual([]);
  });
});
const { getReprocessBatch } = await import('./get-reprocess-batch');
const { default: finalizeUploadRecord } =
  await import('./finalize-upload-record');

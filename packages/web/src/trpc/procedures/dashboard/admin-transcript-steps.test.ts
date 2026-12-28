import { gzipSync } from 'node:zlib';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Context } from '@/trpc/context';

const mocks = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  upload: vi.fn(),
  reworded: vi.fn(),
  paragraphs: vi.fn(),
}));

vi.mock('@letschurch/db', () => ({
  db: {
    query: {
      UploadRecord: { findFirst: mocks.upload },
      TranscriptParagraph: { findMany: mocks.paragraphs },
    },
  },
}));
vi.mock('@letschurch/temporal/util/retranscribe-selection', () => ({
  hasReplacedWords: mocks.reworded,
}));
vi.mock('@letschurch/s3/locations', () => ({
  getLocation: () => ({
    ingest: {
      headObjectIfExists: async (key: string) => mocks.files.get(key),
      getObject: async (key: string) => ({
        Body: { transformToByteArray: async () => mocks.files.get(key) },
      }),
    },
  }),
}));
vi.mock('@/util/maintenance', () => ({
  getMaintenanceConfig: async () => ({ maintenanceMode: false }),
}));
vi.mock('@/util/logger', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));

import { adminTranscriptStepsRouter } from './admin-transcript-steps';

const get = (role: 'ADMIN' | 'USER' = 'ADMIN') =>
  adminTranscriptStepsRouter
    .createCaller({
      isSiteAdmin: role === 'ADMIN',
      req: new Request('http://localhost/trpc'),
      resHeaders: new Headers(),
      session: { appUserId: 'user', appUser: { id: 'user', role } },
    } as unknown as Context)
    .get({ uploadId: '03ccd6d1-9497-4ec5-8052-9fbac2b78e87' });

const put = (suffix: string, record: unknown) =>
  mocks.files.set(`up/source.${suffix}`, gzipSync(JSON.stringify(record)));
const say = (text: string) => text.split(' ').map((word) => ({ word }));
const upload = (engine: string | null, language = 'en') => ({
  finalizedUploadKey: 'up/source',
  storageLocation: 'here',
  transcriptEngine: engine,
  transcriptLanguage: language,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.files.clear();
  mocks.paragraphs.mockResolvedValue([
    { id: 'p', start: 0, speaker: null, text: "I'm, in John 3:16." },
  ]);
  put('whisper.json.gz', { segments: [{ text: " i'm, in john 3:16" }] });
  put('cohere-transcribe-2.json.gz', {
    steps: {
      recognized: ["I'm.", 'In', 'John', '3', '16.'],
      breaks: ["I'm", 'in', 'John', '3', '16.'],
    },
    words: say("I'm in John 3:16."),
  });
  put('whisper-transcript.json.gz', {
    paragraphs: [
      { order: 1, text: 'Jon 3:16.' },
      { order: 0, text: "I'm, in" },
    ],
  });
});

describe('adminTranscriptStepsRouter', () => {
  it('refuses everyone but admins', async () => {
    await expect(get('USER')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('shows the hesitations left out before the other steps', async () => {
    mocks.upload.mockResolvedValue(upload('cohere-transcribe-2.0'));
    put('cohere-transcribe-2.json.gz', {
      steps: {
        recognized: ["I'm.", 'In', 'in', 'John', '3', '16.'],
        stumbles: ["I'm.", 'In', 'John', '3', '16.'],
        breaks: ["I'm", 'in', 'John', '3', '16.'],
      },
      words: say("I'm in John 3:16."),
    });
    await expect(get()).resolves.toMatchObject({
      steps: [
        { step: 'stumbles', changes: 1 },
        { step: 'breaks', changes: 2 },
        { step: 'citations', changes: 1 },
        { step: 'touch-up', changes: 1 },
      ],
    });
  });

  it("has every step of Transcribe 2's transcript", async () => {
    mocks.upload.mockResolvedValue(upload('cohere-transcribe-2.0'));
    await expect(get()).resolves.toMatchObject({
      steps: [
        { step: 'breaks', changes: 2 },
        { step: 'citations', changes: 1 },
        { step: 'touch-up', changes: 1 },
      ],
      paragraphs: [
        {
          words: [
            {
              text: "I'm,",
              changes: [
                { step: 0, from: "I'm.", to: "I'm" },
                { step: 2, from: "I'm", to: "I'm," },
              ],
            },
            { text: 'in', changes: [{ step: 0 }] },
            { text: 'John', changes: [] },
            { text: '3:16.', changes: [{ step: 1, from: '3 16.' }] },
          ],
        },
      ],
    });
  });

  it("starts from Whisper's own output for its transcripts", async () => {
    mocks.upload.mockResolvedValue(upload(null));
    const starts = { steps: [{ step: 'sentences', changes: 3 }] };
    await expect(get()).resolves.toMatchObject(starts);
    // As Python writes it.
    mocks.files.set(
      'up/source.whisper.json.gz',
      gzipSync(
        `{"info": {"max_speech_duration_s": Infinity, "a": NaN}, "segments": [{"text": " i'm, in john 3:16", "avg_logprob": -Infinity}]}`,
      ),
    );
    await expect(get()).resolves.toMatchObject(starts);
  });

  it('has what the touch-up did, unless it was to another transcript', async () => {
    mocks.upload.mockResolvedValue(upload('whisper', 'sv'));
    put('whisper.json.gz', { segments: [{ text: "i'm in Jon 3:16" }] });
    const record = {
      before: ["I'm", 'in', 'Jon', '3:16.'],
      punctuated: ["I'm,", 'in', 'Jon', '3:16.'],
      after: ["I'm,", 'in', 'John', '3:16.'],
      misheard: [{ heard: 'Jon', said: 'John', used: true }],
    };
    put('touch-up.json.gz', record);
    await expect(get()).resolves.toMatchObject({
      steps: [
        { step: 'sentences', changes: 2 },
        { step: 'touch-up', changes: 1 },
        { step: 'misheard', changes: 1 },
      ],
    });
    put('touch-up.json.gz', { ...record, after: ['Other', 'words.'] });
    await expect(get()).resolves.toMatchObject({
      steps: [{ step: 'sentences' }],
    });
  });

  it('compares a reconciled transcript with the one it replaced', async () => {
    mocks.upload.mockResolvedValue(upload('cohere-transcribe-2.0'));
    mocks.reworded.mockResolvedValue(true);
    await expect(get()).resolves.toMatchObject({
      steps: [{ step: 'retranscription', changes: 1 }],
    });
  });

  it('has only the steps a language goes through', async () => {
    const engine = 'cohere-transcribe-2.0';
    mocks.upload.mockResolvedValue(upload(engine, 'de'));
    const words = say("I'm, in John 3:16.");
    put('cohere-transcribe-2.json.gz', {
      steps: { recognized: ["I'm.", 'In', 'John', '3:16.'] },
      words,
    });
    await expect(get()).resolves.toMatchObject({
      steps: [
        { step: 'breaks', changes: 2 },
        { step: 'touch-up', changes: 0 },
      ],
    });
    mocks.upload.mockResolvedValue(upload(engine, 'es'));
    put('cohere-transcribe-2.json.gz', { words });
    await expect(get()).resolves.toMatchObject({
      steps: [{ step: 'sentences', changes: 0 }],
    });
    put('cohere-transcribe-2.json.gz', { words: say("I'm in John. 3:16.") });
    put('touch-up.json.gz', {
      before: ["I'm", 'in', 'John.', '3:16.'],
      punctuated: ["I'm,", 'in', 'John', '3:16.'],
      after: ["I'm,", 'in', 'John', '3:16.'],
      misheard: [],
    });
    await expect(get()).resolves.toMatchObject({
      steps: [
        { step: 'sentences', changes: 0 },
        { step: 'touch-up', changes: 2 },
        { step: 'misheard', changes: 0 },
      ],
    });
  });

  it('shows the transcript when no files were kept', async () => {
    mocks.files.clear();
    mocks.upload.mockResolvedValue(upload(null));
    const { steps, paragraphs } = await get();
    expect(steps).toEqual([]);
    expect(paragraphs[0]?.words).toHaveLength(4);
  });

  it("says when the upload doesn't exist", async () => {
    mocks.paragraphs.mockResolvedValue([]);
    await expect(get()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

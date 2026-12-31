import { gunzipSync } from 'node:zlib';

import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runCall: vi.fn(),
  giveUpOn: vi.fn(),
  body: '',
  putFile: vi.fn(),
  ingest: new Map<string, Buffer>(),
  upload: {} as Record<string, unknown> | undefined,
  context: undefined as object | undefined,
}));

vi.mock('@letschurch/db', () => ({
  Channel: {},
  UploadRecord: {},
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: async () => [mocks.upload] }),
      }),
    }),
  },
}));
vi.mock('@temporalio/activity', () => ({
  Context: {
    current: () => {
      if (!mocks.context) throw new Error('Activity context not initialized');
      return mocks.context;
    },
  },
}));
vi.mock('drizzle-orm', async (original) => ({
  ...(await original<object>()),
  eq: vi.fn(),
}));
vi.mock('../../storage/locate', () => ({
  uploadRecordLocation: async () => ({
    public: {
      getObject: async () => ({
        Body: { transformToString: async () => mocks.body },
      }),
      putFile: mocks.putFile,
    },
    ingest: {
      headObjectIfExists: async (key: string) => mocks.ingest.get(key),
      getObject: async (key: string) => ({
        Body: { transformToByteArray: async () => mocks.ingest.get(key) },
      }),
      putFile: async ({ key, body }: { key: string; body: Buffer }) =>
        mocks.ingest.set(key, body),
    },
  }),
}));
vi.mock('../../util/llm', () => ({
  ANNOTATE_MODEL: 'openai/test-model',
  ANNOTATE_FALLBACK_MODEL: 'other/test-model',
}));
vi.mock('./annotate-transcript-split', () => ({
  describeProgram: () => 'Channel: C',
  isPermanentCallFailure: (err: Error) => err.message === 'refused',
  readCompletedCalls: () => new Map(),
  writeCompletedCalls: () => [],
  runCall: mocks.runCall,
  giveUpOn: mocks.giveUpOn,
}));

const { default: touchUpTranscript } = await import('./touch-up-transcript');

const segment = (speaker: string, text: string, start: number) => ({
  start,
  end: start + text.split(' ').length,
  text,
  speaker,
  isParagraphStart: true,
  words: text
    .split(' ')
    .map((word, i) => ({ word, start: start + i, end: start + i + 1 })),
});
const transcript = (extra: object = {}) =>
  JSON.stringify({
    language: 'en',
    engine: 'cohere-transcribe-2.0',
    duration: 99,
    speakerEmbeddings: {},
    segments: [
      segment('A', "I'm. In regular contact.", 0),
      segment('B', 'Yes. in Mark 3 28', 10),
    ],
    ...extra,
  });
const EDITED = "I'm in regular contact.\n\nYes, in Mark 3:28.";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ingest.clear();
  mocks.body = transcript();
  mocks.context = undefined;
  mocks.upload = {
    title: 'T',
    s3UploadKey: 'k',
    deletedAt: null,
    storageLocation: 'a',
    storageMoveId: null,
  };
  mocks.runCall.mockResolvedValue({ text: EDITED, costUsd: 0.001 });
});

const written = () =>
  Object.fromEntries(
    mocks.putFile.mock.calls.map(([f]) => [f.key, f.body.toString()]),
  );

test('publishes the corrected transcript, each speaker with their own words', async () => {
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).resolves.toEqual({
    touchedUp: true,
  });
  const files = written();
  expect(files['u/transcript.txt']).toBe(EDITED);
  const json = JSON.parse(files['u/transcript.json']);
  expect(json).toMatchObject({ touchedUp: true, duration: 99 });
  expect(json.segments).toMatchObject([
    { speaker: 'A', text: "I'm in regular contact.", start: 0, end: 4 },
    { speaker: 'B', text: 'Yes, in Mark 3:28.', start: 10, end: 15 },
  ]);
  expect(files['u/transcript.vtt']).toContain('Yes, in Mark 3:28.');
});

test.each([
  ['an unknown engine', { engine: 'other' }],
  ['a language without spaces', { language: 'zh' }],
  ['one done already', { touchedUp: true }],
])('leaves %s alone', async (_, extra) => {
  mocks.body = transcript(extra);
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(mocks.runCall).not.toHaveBeenCalled();
  expect(mocks.putFile).not.toHaveBeenCalled();
});

test('corrects the misheard words it can check', async () => {
  mocks.upload = { ...mocks.upload, title: 'Jim Renihan' };
  mocks.body = transcript({
    segments: [segment('A', 'Jim Renahan was an Armenian. not ignorant', 0)],
  });
  mocks.runCall.mockResolvedValue({
    text: 'Jim Renahan was an Armenian, not ignorant.\n\nMISHEARD:\nJim Renahan -> Jim Renihan\nArmenian -> Arminian\nignorant -> arrogant',
    costUsd: 0,
  });
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(written()['u/transcript.txt']).toBe(
    'Jim Renihan was an Arminian, not ignorant.',
  );
  const record = mocks.ingest.get('k.touch-up.json.gz') ?? Buffer.of();
  const words = (text: string) => text.split(' ');
  expect(JSON.parse(gunzipSync(record).toString())).toEqual({
    before: words('Jim Renahan was an Armenian. not ignorant'),
    punctuated: words('Jim Renahan was an Armenian, not ignorant.'),
    after: words('Jim Renihan was an Arminian, not ignorant.'),
    misheard: [
      { heard: 'Jim Renahan', said: 'Jim Renihan', used: true },
      { heard: 'Armenian', said: 'Arminian', used: true },
      { heard: 'ignorant', said: 'arrogant', used: false },
    ],
    originals: [],
  });
});

test('marks what was said in Greek and keeps the words as heard', async () => {
  mocks.body = transcript({
    segments: [segment('A', 'John says kai theos ain halagos, right?', 0)],
  });
  mocks.runCall.mockResolvedValue({
    // The second correction is inside the Greek, so it isn't made.
    text: 'John says kai theos ain halagos, right?\n\nMISHEARD:\nJohn -> Jon\nhalagos -> analogous\n\nORIGINAL:\nkai theos ain halagos -> καὶ θεὸς ἦν ὁ λόγος',
    costUsd: 0,
  });
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(written()['u/transcript.txt']).toContain('kai theos ain halagos,');
  const { segments } = JSON.parse(written()['u/transcript.json']);
  const marked = segments[0].words.filter((w: object) => 'original' in w);
  expect(marked).toEqual([
    expect.objectContaining({
      word: 'kai',
      original: expect.objectContaining({
        language: 'el',
        text: 'καὶ θεὸς ἦν ὁ λόγος',
        length: 4,
      }),
    }),
  ]);
  const record = mocks.ingest.get('k.touch-up.json.gz') ?? Buffer.of();
  expect(JSON.parse(gunzipSync(record).toString()).originals).toEqual([
    {
      heard: 'kai theos ain halagos',
      said: 'καὶ θεὸς ἦν ὁ λόγος',
      used: true,
    },
  ]);
});

test("English from Whisper is checked as Transcribe 2's is", async () => {
  mocks.upload = { ...mocks.upload, title: 'Jim Renihan' };
  mocks.body = transcript({
    engine: 'whisper',
    segments: [segment('A', 'Jim Renahan was not ignorant', 0)],
  });
  mocks.runCall.mockResolvedValue({
    text: 'Jim Renahan was not ignorant.\nMISHEARD:\nJim Renahan -> Jim Renihan\nignorant -> arrogant',
    costUsd: 0,
  });
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(JSON.parse(written()['u/transcript.json'])).toMatchObject({
    engine: 'whisper',
    text: 'Jim Renihan was not ignorant.',
  });
});

test("Swedish from Whisper stays Whisper's, and isn't checked", async () => {
  mocks.body = transcript({
    engine: 'whisper',
    language: 'sv',
    segments: [segment('A', 'till Karnans land', 0)],
  });
  mocks.runCall.mockResolvedValue({
    text: 'Till Karnans land.\nMISHEARD:\nKarnans land -> Kanaans land',
    costUsd: 0,
  });
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(JSON.parse(written()['u/transcript.json'])).toMatchObject({
    engine: 'whisper',
    language: 'sv',
    text: 'Till Kanaans land.',
  });
});

test('leaves the transcript of a file that replaced this one alone', async () => {
  mocks.upload = { ...mocks.upload, s3UploadKey: 'k2' };
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(mocks.runCall).not.toHaveBeenCalled();
  expect(mocks.putFile).not.toHaveBeenCalled();
});

test('asks another model when the first refuses', async () => {
  mocks.runCall.mockRejectedValueOnce(new Error('refused'));
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).resolves.toEqual({ touchedUp: true });
  expect(written()['u/transcript.txt']).toBe(EDITED);
  const [first, second] = mocks.runCall.mock.calls;
  expect(first[1]).toBe('openai/test-model');
  expect(first[2]).toMatchObject({ serviceTier: 'flex' });
  expect(second[1]).toBe('other/test-model');
  expect(second[2]).toMatchObject({
    via: 'openrouter',
    serviceTier: undefined,
  });
});

test("takes only the other model's punctuation", async () => {
  mocks.runCall.mockRejectedValueOnce(new Error('refused'));
  mocks.runCall.mockResolvedValueOnce({
    text: `${EDITED}\nMISHEARD:\nregular -> regulate`,
    costUsd: 0,
  });
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(written()['u/transcript.txt']).toBe(EDITED);
});

test("doesn't wait for the other model to work again", async () => {
  mocks.runCall
    .mockRejectedValueOnce(new Error('refused'))
    .mockRejectedValueOnce(new Error('no credit'));
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).resolves.toMatchObject({ touchedUp: true, problem: expect.any(String) });
});

test('a passage both models refuse stays as it was', async () => {
  mocks.runCall.mockRejectedValue(new Error('refused'));
  // Its only one, so it's also reported.
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).resolves.toEqual({
    touchedUp: true,
    problem: "the model couldn't correct 1 of its 1 passages",
  });
  expect(written()['u/transcript.txt']).toBe(
    "I'm. In regular contact.\n\nYes. in Mark 3 28",
  );
  // Remembered, should another passage make the activity try again.
  expect(mocks.giveUpOn).toHaveBeenCalledTimes(2);
  // A retry, when the worker stopped before its answer arrived.
  mocks.body = written()['u/transcript.json'];
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).resolves.toEqual({
    touchedUp: false,
    problem: "the model couldn't correct 1 of its 1 passages",
  });
});

test('an outage fails the activity and writes nothing', async () => {
  mocks.runCall.mockRejectedValue(new Error('429'));
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).rejects.toThrow('429');
  expect(mocks.putFile).not.toHaveBeenCalled();
});

test("doesn't put back the files of an upload deleted meanwhile", async () => {
  mocks.runCall.mockImplementation(async () => {
    mocks.upload = { ...mocks.upload, deletedAt: new Date() };
    return { text: EDITED, costUsd: 0 };
  });
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).resolves.toEqual({ touchedUp: false, gone: true });
  expect(mocks.putFile).not.toHaveBeenCalled();
});

test.each([
  ['are moving', { storageMoveId: 'm' }],
  ['have moved', { storageLocation: 'b' }],
])("doesn't write files that %s", async (_, change) => {
  mocks.runCall.mockImplementation(async () => {
    mocks.upload = { ...mocks.upload, ...change };
    return { text: EDITED, costUsd: 0 };
  });
  await expect(
    touchUpTranscript('u', 'u/transcript.json', 'k'),
  ).rejects.toThrow('moving');
  expect(mocks.putFile).not.toHaveBeenCalled();
});

test.each([
  ['with time left', 60 * 60_000, true],
  ['after its time is up', -1, false],
])('%s', async (_, leftMs, publishes) => {
  const timeout = 3 * 60 * 60_000;
  mocks.context = {
    heartbeat: vi.fn(),
    // The worker hasn't heard of the timeout.
    cancellationSignal: new AbortController().signal,
    info: {
      scheduledTimestampMs: Date.now() + leftMs - timeout,
      scheduleToCloseTimeoutMs: timeout,
    },
  };
  const run = touchUpTranscript('u', 'u/transcript.json', 'k');
  if (publishes) await run;
  else await expect(run).rejects.toThrow('Too late');
  expect(mocks.putFile).toHaveBeenCalledTimes(publishes ? 3 : 0);
});

test('a rewrite instead of a copyedit is refused', async () => {
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  const [call] = mocks.runCall.mock.calls[0] as [
    { problem: (text: string) => unknown },
  ];
  expect(call.problem(EDITED)).toBeNull();
  expect(
    call.problem(`${EDITED}\n\nMISHEARD:\n${'word -> other\n'.repeat(20)}`),
  ).toBeNull();
  expect(call.problem('A summary of the talk.')).toMatchObject({
    outcome: 'guard_invalid_response',
  });
});

test('keeps a percent sign that has no time of its own', async () => {
  const text = 'about 20 % - of it.';
  const { words, ...rest } = segment('A', text, 0);
  mocks.body = transcript({
    segments: [{ ...rest, words: words.filter((w) => !/^[%-]$/.test(w.word)) }],
  });
  mocks.runCall.mockResolvedValue({ text: 'About 20 % of it.', costUsd: 0 });
  await touchUpTranscript('u', 'u/transcript.json', 'k');
  expect(written()['u/transcript.txt']).toBe('About 20 % of it.');
});

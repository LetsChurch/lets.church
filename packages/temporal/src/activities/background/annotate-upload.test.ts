import { Context } from '@temporalio/activity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertSameWords: vi.fn(async (..._: unknown[]) => undefined),
  runAnnotation: vi.fn(),
  runSplitAnnotation: vi.fn(),
  recordLlmCall: vi.fn(),
  selects: [] as unknown[][],
  inserted: vi.fn(),
}));

vi.mock('@letschurch/db', () => {
  // A chain that ends in the next queued rows, wherever it is awaited.
  const chain = (rows: unknown[]): unknown =>
    new Proxy(() => {}, {
      get: (_t, key) =>
        key === 'then'
          ? Promise.resolve(rows).then.bind(Promise.resolve(rows))
          : () => chain(rows),
    });
  const tx = {
    select: () => chain(mocks.selects.shift() ?? []),
    delete: () => chain([]),
    update: () => chain([]),
    insert: () => ({ values: async (rows: unknown) => mocks.inserted(rows) }),
  };
  return {
    Annotation: {},
    Channel: {},
    TranscriptParagraph: {},
    UploadRecord: {},
    db: {
      select: () => chain(mocks.selects.shift() ?? []),
      transaction: (fn: (t: unknown) => unknown) => fn(tx),
    },
  };
});
vi.mock('drizzle-orm', async (original) => ({
  ...(await original<typeof import('drizzle-orm')>()),
  and: vi.fn(),
  gte: vi.fn(),
  asc: vi.fn(),
  count: vi.fn(),
  eq: vi.fn(),
  inArray: vi.fn(),
  ne: vi.fn(),
}));
vi.mock('./annotation-lock', () => ({
  assertSameWords: mocks.assertSameWords,
  invalidateStudyGuide: vi.fn(),
  lockUploadAnnotations: vi.fn(),
}));
vi.mock('./annotate-transcript', async (original) => ({
  ...(await original<object>()),
  runAnnotation: mocks.runAnnotation,
}));
vi.mock('./annotate-transcript-split', async (original) => ({
  ...(await original<object>()),
  runSplitAnnotation: mocks.runSplitAnnotation,
}));
vi.mock('../../util/llm', () => ({
  ANNOTATE_FALLBACK_MODEL: null,
  ANNOTATE_MODEL: 'openai/test-model',
  ANNOTATE_REASONING_EFFORT: 'high',
  ANNOTATE_STRATEGY: 'windows',
  createChatCompletionTracked: vi.fn(),
  llmFailureOutcome: () => 'provider_error',
  recordLlmCall: mocks.recordLlmCall,
}));

const { annotateUpload, default: annotateTranscript } =
  await import('./annotate-upload');

const RESULT = {
  annotations: [{ kind: 'OUTLINE' }],
  stats: { paragraphs: 1, outline: 1, bible: 0, keyword: 0, skipped: 0 },
  lostWindows: 0,
};
const upload = { title: 'T', description: null, channelName: 'C' };
const paragraph = { id: 'p1', order: 0, text: 'Hi', words: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selects = [[upload], [paragraph]];
  mocks.runAnnotation.mockResolvedValue(RESULT);
  mocks.runSplitAnnotation.mockResolvedValue(RESULT);
});
afterEach(() => vi.restoreAllMocks());

describe('annotateTranscript', () => {
  it('uses the configured strategy on Flex', async () => {
    await annotateTranscript('upload', { force: true });
    expect(mocks.runSplitAnnotation.mock.calls[0]?.slice(3)).toEqual([
      'windows',
      expect.objectContaining({ serviceTier: 'flex' }),
    ]);
    expect(mocks.inserted).toHaveBeenCalledOnce();
  });

  it('lets the caller choose another strategy', async () => {
    await annotateTranscript('upload', {
      force: true,
      strategy: 'single-call',
    });
    expect(mocks.runAnnotation).toHaveBeenCalledOnce();
    expect(mocks.runSplitAnnotation).not.toHaveBeenCalled();
  });

  it('writes nothing when the words changed during the calls', async () => {
    mocks.assertSameWords.mockRejectedValueOnce(new Error('changed'));
    await expect(annotateTranscript('upload', { force: true })).rejects.toThrow(
      'changed',
    );
    expect(mocks.assertSameWords.mock.calls[0]?.[1]).toEqual([paragraph]);
    expect(mocks.inserted).not.toHaveBeenCalled();
  });

  it('ends a failed run with a failed llm_call and writes nothing', async () => {
    mocks.runSplitAnnotation.mockRejectedValue(new Error('429'));
    await expect(annotateTranscript('upload', { force: true })).rejects.toThrow(
      '429',
    );
    expect(mocks.recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({
        uploadRecordId: 'upload',
        outcome: 'provider_error',
        promptTokens: null,
      }),
    );
    expect(mocks.inserted).not.toHaveBeenCalled();
  });

  it('ends a run that lost a window with a successful llm_call', async () => {
    mocks.runSplitAnnotation.mockResolvedValue({ ...RESULT, lostWindows: 1 });
    await annotateTranscript('upload', { force: true });
    expect(mocks.recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'success', errorMessage: null }),
    );
  });

  it('keeps calls of another activity out of the failed list', async () => {
    const options = { force: true, activity: 'backfillAnnotations' };
    mocks.runSplitAnnotation.mockRejectedValueOnce(new Error('429'));
    await expect(annotateUpload('upload', options)).rejects.toThrow('429');
    expect(mocks.recordLlmCall).not.toHaveBeenCalled();

    mocks.selects = [[upload], [paragraph]];
    await annotateUpload('upload', options);
    expect(mocks.recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({
        activity: 'annotateTranscript',
        outcome: 'success',
      }),
    );
  });

  it('keeps newer annotations, even ones made during the calls', async () => {
    const keepSince = new Date(0);
    mocks.selects = [[upload], [paragraph], [{ id: 'new' }]];
    await expect(
      annotateUpload('upload', { force: true, keepSince }),
    ).resolves.toMatchObject({ reused: true });
    expect(mocks.runSplitAnnotation).not.toHaveBeenCalled();

    mocks.selects = [[upload], [paragraph], [], [{ id: 'new' }]];
    await expect(
      annotateUpload('upload', { force: true, keepSince }),
    ).resolves.toMatchObject({ reused: true });
    expect(mocks.runSplitAnnotation).toHaveBeenCalledOnce();
    expect(mocks.inserted).not.toHaveBeenCalled();
  });

  it("starts from the last attempt's finished calls", async () => {
    const call = {
      text: 'x',
      promptTokens: 1,
      completionTokens: 1,
      costUsd: null,
    };
    const heartbeat = vi.fn();
    const current = (heartbeatDetails: unknown) =>
      vi.spyOn(Context, 'current').mockReturnValue({
        heartbeat,
        info: { heartbeatDetails },
        cancellationSignal: new AbortController().signal,
      } as never);

    current(undefined);
    mocks.runSplitAnnotation.mockImplementationOnce(
      async (_p, _m, _model, _s, { completed }) => {
        completed.set('window-1', call);
        throw new Error('429');
      },
    );
    await expect(annotateTranscript('upload', { force: true })).rejects.toThrow(
      '429',
    );

    current(JSON.parse(JSON.stringify(heartbeat.mock.lastCall?.[0])));
    mocks.selects = [[upload], [paragraph]];
    await annotateTranscript('upload', { force: true });
    expect(
      mocks.runSplitAnnotation.mock.lastCall?.[4].completed.get('window-1'),
    ).toEqual(call);
  });
});

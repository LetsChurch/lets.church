import { ApplicationFailure, Context } from '@temporalio/activity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  annotateUpload: vi.fn(),
  translateTranscript: vi.fn(),
  translateUploadMetadata: vi.fn(),
  summarizeUpload: vi.fn(),
  recordSummaryRun: vi.fn(),
  embedUpload: vi.fn(),
  indexDocument: vi.fn(),
  uploads: [] as Array<{ id: string }>,
  finished: [] as string[],
}));

vi.mock('@letschurch/db', () => {
  const chain = (rows: () => unknown[]): unknown =>
    new Proxy(() => {}, {
      get: (_t, key) =>
        key === 'then'
          ? (...args: Parameters<Promise<unknown>['then']>) =>
              Promise.resolve(rows()).then(...args)
          : () => chain(rows),
    });
  const select = () => chain(() => mocks.uploads);
  return {
    TranscriptParagraph: {},
    UploadRecord: { id: 'uploadId' },
    db: {
      select,
      update: () => ({
        set: () => ({
          where: async ({ id }: { id: string }) => {
            mocks.finished.push(id);
          },
        }),
      }),
    },
  };
});
vi.mock('drizzle-orm', async (original) => {
  const none = () => undefined;
  return {
    ...(await original<typeof import('drizzle-orm')>()),
    and: none,
    eq: (column: unknown, value: unknown) =>
      column === 'uploadId' ? { id: value } : undefined,
    asc: none,
    count: none,
    exists: none,
    gt: none,
    gte: none,
    inArray: none,
    isNull: none,
    lt: none,
    or: none,
    sql: none,
  };
});
vi.mock('p-retry', async (original) => {
  const actual = await original<typeof import('p-retry')>();
  return {
    default: (fn: () => Promise<unknown>, options: object) =>
      actual.default(fn, { ...options, minTimeout: 1, maxTimeout: 1 }),
  };
});
vi.mock('./annotate-upload', () => ({ annotateUpload: mocks.annotateUpload }));
vi.mock('./translate-transcript', () => ({
  default: mocks.translateTranscript,
}));
vi.mock('./translate-upload-metadata', () => ({
  default: mocks.translateUploadMetadata,
}));
vi.mock('./summarize-upload', () => ({
  default: mocks.summarizeUpload,
  recordSummaryRun: mocks.recordSummaryRun,
}));
vi.mock('./embed-upload', () => ({ default: mocks.embedUpload }));
vi.mock('./index-document', () => ({ indexDocument: mocks.indexDocument }));
vi.mock('../../util/llm', () => ({
  llmFailureOutcome: (err: Error) =>
    err.message === 'refused' ? 'guard_content_filter' : 'provider_error',
}));

const { backfillAnnotationsBatch } = await import('./backfill-annotations');

const run = () =>
  backfillAnnotationsBatch({
    uploadRecordIds: mocks.uploads.map(({ id }) => id),
    concurrency: 4,
    strategy: 'whole-sermon',
    since: '2026-12-23T00:00:00Z',
  });

let abort: AbortController;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.finished = [];
  mocks.uploads = [{ id: 'a' }];
  mocks.annotateUpload.mockResolvedValue({});
  abort = new AbortController();
  vi.spyOn(Context, 'current').mockReturnValue({
    heartbeat: vi.fn(),
    info: { attempt: 1 },
    cancellationSignal: abort.signal,
  } as never);
});
afterEach(() => vi.restoreAllMocks());

describe('backfillAnnotationsBatch', () => {
  it('rewrites everything that depends on the annotations, then indexes', async () => {
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.annotateUpload).toHaveBeenCalledWith(
      'a',
      expect.objectContaining({
        force: true,
        strategy: 'whole-sermon',
        keepSince: new Date('2026-12-23T00:00:00Z'),
      }),
    );
    const order = [
      mocks.annotateUpload,
      mocks.translateTranscript,
      mocks.summarizeUpload,
      mocks.embedUpload,
      mocks.translateUploadMetadata,
      mocks.indexDocument,
    ].map((m) => m.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((x, y) => Number(x) - Number(y)));
    expect(mocks.indexDocument).toHaveBeenCalledOnce();
    expect(mocks.finished).toEqual(['a']);
  });

  it("doesn't finish an upload that couldn't be indexed", async () => {
    mocks.indexDocument.mockRejectedValue(new Error('no search'));
    await expect(run()).resolves.toEqual({ failed: 1 });
    expect(mocks.finished).toEqual([]);
  });

  it("doesn't pay to annotate again when a later step fails", async () => {
    mocks.summarizeUpload.mockRejectedValueOnce(new Error('429'));
    await expect(run()).resolves.toMatchObject({ failed: 0 });
    expect(mocks.annotateUpload).toHaveBeenCalledOnce();
    expect(mocks.summarizeUpload).toHaveBeenCalledTimes(2);
  });

  it('keeps finished calls between tries of one upload', async () => {
    mocks.annotateUpload.mockImplementationOnce(async (_id, { completed }) => {
      completed.set('done', {});
      throw new Error('429');
    });
    await run();
    expect(mocks.annotateUpload.mock.lastCall?.[1].completed.has('done')).toBe(
      true,
    );
  });

  it('leaves an upload alone once it is no longer pending', async () => {
    mocks.annotateUpload.mockImplementationOnce(async () => {
      mocks.uploads = [];
      throw new Error('429');
    });
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.annotateUpload).toHaveBeenCalledOnce();
    expect(mocks.indexDocument).not.toHaveBeenCalled();
  });

  it('retries after an unexpected response too', async () => {
    mocks.summarizeUpload.mockRejectedValueOnce(new TypeError('no choices'));
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.finished).toEqual(['a']);
  });

  it("doesn't summarize again when the embedding fails", async () => {
    mocks.embedUpload.mockRejectedValueOnce(new Error('429'));
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.summarizeUpload).toHaveBeenCalledOnce();
  });

  it('does each paid step once however often indexing fails', async () => {
    mocks.indexDocument
      .mockRejectedValueOnce(new Error('busy'))
      .mockRejectedValueOnce(new Error('busy'));
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.annotateUpload).toHaveBeenCalledOnce();
    expect(mocks.summarizeUpload).toHaveBeenCalledOnce();
    expect(mocks.translateTranscript).toHaveBeenCalledOnce();
  });

  it('replaces the translation only of annotations it rewrote', async () => {
    await run();
    expect(mocks.translateTranscript).toHaveBeenLastCalledWith('a', {
      force: true,
    });
    mocks.annotateUpload.mockResolvedValue({ reused: true });
    await run();
    expect(mocks.translateTranscript).toHaveBeenLastCalledWith('a', {
      force: false,
    });
  });

  it('skips an upload that keeps failing and carries on', async () => {
    mocks.uploads = [{ id: 'bad' }, { id: 'good' }];
    mocks.annotateUpload.mockImplementation(async (id: string) => {
      if (id === 'bad') throw new Error('refused');
      return {};
    });
    await expect(run()).resolves.toEqual({ failed: 1 });
    // A refusal is not worth another try.
    expect(mocks.annotateUpload).toHaveBeenCalledTimes(2);
    expect(mocks.indexDocument.mock.calls.map(([, id]) => id)).toEqual([
      'good',
    ]);
  });

  it('retries a translation, then indexes without it, unfinished', async () => {
    mocks.translateTranscript.mockRejectedValue(new Error('429'));
    await expect(run()).resolves.toEqual({ failed: 1 });
    expect(mocks.translateTranscript.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.indexDocument).toHaveBeenCalledOnce();
    expect(mocks.finished).toEqual([]);
  });

  it('finishes without a translation that can never succeed', async () => {
    mocks.translateTranscript.mockRejectedValue(
      ApplicationFailure.nonRetryable('dropped paragraphs twice'),
    );
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.finished).toEqual(['a']);
  });

  it("indexes without a summary that can't be written, trying it once", async () => {
    mocks.summarizeUpload.mockRejectedValue(new Error('refused'));
    mocks.indexDocument.mockRejectedValueOnce(new Error('busy'));
    await expect(run()).resolves.toEqual({ failed: 0 });
    expect(mocks.summarizeUpload).toHaveBeenCalledOnce();
    // So the admin's failed-summaries list has it.
    expect(mocks.recordSummaryRun).toHaveBeenCalledExactlyOnceWith(
      'a',
      expect.any(Error),
    );
    expect(mocks.finished).toEqual(['a']);
  });

  it('still sees an outage when one upload fails for its own reasons', async () => {
    mocks.uploads = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id }));
    mocks.annotateUpload.mockImplementation(async (id: string) => {
      throw new Error(id === 'a' ? 'refused' : 'no credit');
    });
    await expect(run()).rejects.toThrow('All 6 uploads');
  });

  it('skips a batch of uploads that can never succeed', async () => {
    mocks.uploads = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    mocks.annotateUpload.mockRejectedValue(new Error('refused'));
    await expect(run()).resolves.toEqual({ failed: 5 });
  });

  it('fails as a whole when every upload fails', async () => {
    mocks.uploads = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    mocks.annotateUpload.mockRejectedValue(new Error('no credit'));
    await expect(run()).rejects.toThrow('no credit');
  });

  it('stops when cancelled instead of counting failures', async () => {
    mocks.annotateUpload.mockImplementation(async () => {
      abort.abort(new Error('cancelled'));
      throw new Error('aborted');
    });
    await expect(run()).rejects.toThrow('cancelled');
  });
});

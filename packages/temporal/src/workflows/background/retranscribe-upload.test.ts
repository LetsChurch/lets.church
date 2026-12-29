import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  cancelled: false,
  cancelRequested: new Promise<never>(() => {}),
  signal: vi.fn(async (_signal: { name: string }) => undefined),
  shielded: 0,
  results: {} as Record<string, unknown>,
  patched: vi.fn((_id: string) => true),
}));

vi.mock('@temporalio/workflow', () => {
  class CancelledFailure extends Error {}
  const call = (name: string) =>
    vi.fn(async (...args: unknown[]) => {
      mocks.calls.push(name);
      const result = mocks.results[name];
      if (result instanceof Error) throw result;
      return typeof result === 'function' ? result(...args) : result;
    });
  const activities: Record<string, ReturnType<typeof call>> = {};
  const runChild = vi.fn(async (workflow, { args }) => {
    mocks.calls.push(workflow.name);
    if (
      /^(annotateRetranscription|touchUpUpload)Workflow$/.test(workflow.name)
    ) {
      return workflow(...args);
    }
    const result = mocks.results[workflow.name];
    if (result instanceof Error) throw result;
    return result;
  });
  return {
    ActivityCancellationType: { WAIT_CANCELLATION_COMPLETED: 2 },
    ApplicationFailure: {
      nonRetryable: (message: string, type?: string) =>
        Object.assign(new Error(message), { type }),
    },
    CancellationScope: {
      nonCancellable: async (fn: () => Promise<unknown>) => {
        mocks.shielded += 1;
        try {
          return await fn();
        } finally {
          mocks.shielded -= 1;
        }
      },
      current: () => ({
        consideredCancelled: mocks.cancelled,
        cancelRequested: mocks.cancelRequested,
      }),
    },
    CancelledFailure,
    executeChild: runChild,
    startChild: async (...args: Parameters<typeof runChild>) => {
      const result = runChild(...args);
      result.catch(() => undefined);
      return { result: () => result, signal: mocks.signal };
    },
    isCancellation: (err: unknown) => err instanceof CancelledFailure,
    log: { warn: vi.fn() },
    patched: mocks.patched,
    proxyActivities: () =>
      new Proxy(
        {},
        { get: (_, name: string) => (activities[name] ??= call(name)) },
      ),
    setCurrentDetails: vi.fn(),
    WorkflowIdReusePolicy: { ALLOW_DUPLICATE: 1 },
    workflowInfo: () => ({ priority: undefined }),
    activities,
  };
});
vi.mock('./process-media', () => ({
  OUTAGE_RETRY: {},
  processMediaWorkflow: function processMediaWorkflow() {},
}));
vi.mock('./summarize-upload', () => ({
  summarizeUploadWorkflow: function summarizeUploadWorkflow() {},
}));
vi.mock('./index-document', () => ({
  indexDocumentWorkflow: function indexDocumentWorkflow() {},
}));

const { activities, executeChild, CancelledFailure } =
  (await import('@temporalio/workflow')) as never as {
    activities: Record<string, ReturnType<typeof vi.fn>>;
    executeChild: ReturnType<typeof vi.fn>;
    CancelledFailure: new (message: string) => Error;
  };
const { retranscribeUploadWorkflow } = await import('./retranscribe-upload');

const params = {
  runId: 'run',
  uploadRecordId: 'upload',
  mode: 'reconcile' as const,
  dryRun: false,
};
const stats = {};
const words = { oldWords: 100, newWords: 98 };
const finished = () =>
  activities.finishRetranscription?.mock.calls.map((c) => c[1]);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.patched.mockReturnValue(true);
  mocks.calls.length = 0;
  mocks.cancelled = false;
  mocks.cancelRequested = new Promise<never>(() => {});
  mocks.results = {
    countTranscriptWords: 100,
    compareTranscripts: { stats: words },
    prepareRetranscription: {
      ok: true,
      s3UploadKey: 'key',
      storageLocation: 'idrive',
      language: null,
    },
    retranscribe_words: {
      language: 'en',
      wordsKey: 'words',
      timings: { audioSeconds: 60, recognizeSeconds: 1 },
    },
    rewordTranscript: { status: 'done', stats },
    keepSpeakers: true,
    touchUpTranscript: { touchedUp: true },
    writeTranscriptFiles: true,
  };
});

describe('retranscribeUploadWorkflow', () => {
  test('reconcile never calls a chat model', async () => {
    await expect(retranscribeUploadWorkflow(params)).resolves.toEqual({
      status: 'done',
    });
    expect(mocks.calls).toEqual([
      'prepareRetranscription',
      'retranscribe_words',
      'recordTranscriptionRun',
      'rewordTranscript',
      'writeTranscriptFiles',
      'embedTranscriptParagraphs',
      'indexDocumentWorkflow',
      'finishRetranscription',
    ]);
  });

  test('whole-sermon annotates and summarizes again', async () => {
    await retranscribeUploadWorkflow({ ...params, mode: 'whole-sermon' });
    expect(mocks.calls.slice(4)).toEqual([
      'writeTranscriptFiles',
      'annotateRetranscriptionWorkflow',
      'annotateTranscript',
      'translateTranscript',
      'summarizeUploadWorkflow',
      'finishRetranscription',
    ]);
    expect(activities.annotateTranscript).toHaveBeenCalledWith('upload', {
      force: true,
      strategy: 'whole-sermon',
    });
  });

  test('full passes on whose speakers to keep', async () => {
    await retranscribeUploadWorkflow({
      ...params,
      mode: 'full',
      keepSpeakers: 'named',
    });
    expect(executeChild.mock.calls[0]?.[1].args.slice(4)).toEqual([
      'cohere-transcribe-2.0',
      'named',
      true,
      { runId: 'run', languages: undefined },
    ]);
  });

  test('full backs up, then runs the whole pipeline in one job', async () => {
    await retranscribeUploadWorkflow({ ...params, mode: 'full' });
    expect(mocks.calls).toEqual([
      'prepareRetranscription',
      'countTranscriptWords',
      'backUpTranscript',
      'processMediaWorkflow',
      'finishRetranscription',
    ]);
    expect(executeChild.mock.calls[0]?.[1]).toMatchObject({
      workflowId: 'reprocessUpload:upload',
      args: [
        'upload',
        'transcribe',
        true,
        [],
        'cohere-transcribe-2.0',
        undefined,
        true,
        { runId: 'run', languages: undefined },
      ],
    });
    expect(finished()).toEqual([{ status: 'done' }]);
  });

  test('full says when Whisper did it, and why', async () => {
    mocks.results.processMediaWorkflow = { whisperReason: 'it looped' };
    await retranscribeUploadWorkflow({ ...params, mode: 'full' });
    expect(finished()).toEqual([
      { status: 'done', reason: 'Whisper transcribed it: it looped' },
    ]);
  });

  test('full holds back an upload in a language the run leaves out', async () => {
    mocks.results.processMediaWorkflow = { leftOut: 'it is in es' };
    await expect(
      retranscribeUploadWorkflow({
        ...params,
        mode: 'full',
        languages: ['en'],
      }),
    ).resolves.toEqual({ status: 'held_back' });
    expect(executeChild.mock.calls[0]?.[1].args[7]).toEqual({
      runId: 'run',
      languages: ['en'],
    });
    expect(finished()).toEqual([
      {
        status: 'held_back',
        reason: 'it is in es',
        stats: { restorable: false },
      },
    ]);
    // In case an earlier attempt published the new files.
    expect(mocks.calls).toContain('publishStoredTranscript');
  });

  test('full says how long both transcripts are', async () => {
    mocks.results.processMediaWorkflow = { words: 98 };
    await retranscribeUploadWorkflow({ ...params, mode: 'full' });
    expect(activities.backUpTranscript).toHaveBeenCalledWith(
      { runId: 'run', uploadRecordId: 'upload' },
      'key',
      { oldWords: 100 },
    );
    expect(finished()).toEqual([{ status: 'done', stats: { newWords: 98 } }]);
  });

  test('cancelling stops full while there is no new transcript', async () => {
    let cancel = (_: Error) => {};
    mocks.cancelRequested = new Promise((_, reject) => {
      cancel = reject;
    });
    mocks.results.countTranscriptWords = 100;
    executeChild.mockImplementationOnce(async () => {
      mocks.cancelled = true;
      cancel(new CancelledFailure('cancelled'));
      await vi.waitFor(() => expect(mocks.signal).toHaveBeenCalled());
      return { stopped: true };
    });
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full' }),
    ).rejects.toThrow('Cancelled');
    expect(mocks.signal.mock.calls[0]?.[0].name).toBe('stopRetranscribing');
    expect(mocks.calls).toContain('publishStoredTranscript');
    expect(finished()).toEqual([{ status: 'failed', reason: 'cancelled' }]);
  });

  describe('a run from before one job did it all', () => {
    beforeEach(() => {
      mocks.patched.mockReturnValue(false);
    });

    test('transcribes and compares first', async () => {
      await retranscribeUploadWorkflow({ ...params, mode: 'full' });
      expect(mocks.calls).toEqual([
        'prepareRetranscription',
        'retranscribe_words',
        'recordTranscriptionRun',
        'compareTranscripts',
        'backUpTranscript',
        'processMediaWorkflow',
        'finishRetranscription',
      ]);
      expect(activities.backUpTranscript).toHaveBeenCalledWith(
        { runId: 'run', uploadRecordId: 'upload' },
        'key',
        words,
      );
    });
  });

  describe("what Transcribe 2 can't do", () => {
    const reason = "Transcribe 2 doesn't support la";
    const noted = `Whisper transcribed it: ${reason}`;
    beforeEach(() => {
      mocks.results.retranscribe_words = {
        language: 'la',
        skipped: reason,
        useWhisper: true,
      };
    });

    test('goes to Whisper in a full run from before one job did it all', async () => {
      mocks.patched.mockReturnValue(false);
      await retranscribeUploadWorkflow({
        ...params,
        mode: 'full',
        keepSpeakers: 'named',
      });
      expect(mocks.calls).toEqual([
        'prepareRetranscription',
        'retranscribe_words',
        'backUpTranscript',
        'processMediaWorkflow',
        'finishRetranscription',
      ]);
      expect(executeChild.mock.calls[0]?.[1].args.slice(4)).toEqual([
        'whisper',
        'named',
        true,
        undefined,
      ]);
      expect(finished()).toEqual([{ status: 'done', reason: noted }]);
    });

    test('changes nothing in a dry run', async () => {
      await retranscribeUploadWorkflow({
        ...params,
        mode: 'full',
        dryRun: true,
      });
      expect(mocks.calls).not.toContain('processMediaWorkflow');
      expect(finished()).toEqual([
        { status: 'checked', stats: {}, reason: noted },
      ]);
    });

    test.each(['reconcile', 'whole-sermon'] as const)(
      'is held back in %s',
      async (mode) => {
        await retranscribeUploadWorkflow({ ...params, mode });
        expect(finished()).toEqual([{ status: 'held_back', reason }]);
      },
    );

    test('is held back in a language the run leaves out', async () => {
      mocks.results.retranscribe_words = {
        language: 'es',
        skipped: 'left out',
      };
      await retranscribeUploadWorkflow({ ...params, mode: 'whole-sermon' });
      expect(finished()).toEqual([{ status: 'held_back', reason: 'left out' }]);
    });
  });

  describe('touch-up', () => {
    const touchUp = { ...params, mode: 'touch-up' as const };

    test('corrects and annotates again without transcribing', async () => {
      await expect(retranscribeUploadWorkflow(touchUp)).resolves.toEqual({
        status: 'done',
      });
      expect(mocks.calls).toEqual([
        'prepareRetranscription',
        'backUpTranscript',
        'touchUpUploadWorkflow',
        'keepSpeakers',
        'touchUpTranscript',
        'storeTranscriptParagraphs',
        'annotateTranscript',
        'translateTranscript',
        'summarizeUploadWorkflow',
        'finishRetranscription',
      ]);
      // The id a reprocess uses, so the two can't overlap.
      expect(executeChild.mock.calls[0]?.[1]).toMatchObject({
        workflowId: 'reprocessUpload:upload',
      });
      expect(activities.storeTranscriptParagraphs).toHaveBeenCalledWith(
        'upload',
        'upload/transcript.json',
        { keepSpeakers: true, runId: 'run' },
      );
      expect(activities.keepSpeakers).toHaveBeenCalledWith(
        'upload',
        'upload/transcript.json',
        'key',
        'all',
      );
    });

    test.each(['touchUpTranscript', 'storeTranscriptParagraphs'])(
      'puts the files back when %s fails',
      async (activity) => {
        mocks.results[activity] = new Error('down');
        await expect(retranscribeUploadWorkflow(touchUp)).resolves.toEqual({
          status: 'failed',
        });
        expect(activities.publishStoredTranscript).toHaveBeenCalledWith(
          'upload',
          'key',
        );
        expect(mocks.calls).not.toContain('annotateTranscript');
        // Nothing for the page to offer to restore.
        expect(finished()).toEqual([
          { status: 'failed', reason: 'down', stats: { restorable: false } },
        ]);
      },
    );

    test('a later failure keeps the corrected transcript, and says so', async () => {
      mocks.results.annotateTranscript = new Error('no quota');
      await retranscribeUploadWorkflow(touchUp);
      expect(activities.publishStoredTranscript).not.toHaveBeenCalled();
      expect(mocks.calls).toContain('indexDocumentWorkflow');
      expect(finished()).toEqual([
        {
          status: 'failed',
          reason:
            'The transcript was touched up, but a later step failed: no quota',
        },
      ]);
    });

    test('keeps labels given while it waited, without speakers to keep', async () => {
      mocks.results.keepSpeakers = false;
      await retranscribeUploadWorkflow(touchUp);
      expect(activities.storeTranscriptParagraphs).toHaveBeenCalledWith(
        'upload',
        'upload/transcript.json',
        { keepParagraphLabels: true, runId: 'run' },
      );
    });

    test('stores nothing for an upload deleted meanwhile', async () => {
      mocks.results.touchUpTranscript = { touchedUp: false, gone: true };
      await retranscribeUploadWorkflow(touchUp).catch(() => {});
      expect(mocks.calls).not.toContain('storeTranscriptParagraphs');
      expect(mocks.calls).not.toContain('annotateTranscript');
    });

    test('says when most of it stayed uncorrected', async () => {
      mocks.results.touchUpTranscript = { touchedUp: true, problem: 'refused' };
      await expect(retranscribeUploadWorkflow(touchUp)).resolves.toEqual({
        status: 'failed',
      });
      expect(mocks.calls).toContain('summarizeUploadWorkflow');
    });

    test('changes nothing when the upload changed meanwhile', async () => {
      mocks.results.backUpTranscript = 'its file was replaced';
      await expect(retranscribeUploadWorkflow(touchUp)).resolves.toEqual({
        status: 'held_back',
      });
      expect(mocks.calls).not.toContain('touchUpTranscript');
    });
  });

  test('a dry run of full only says how long both transcripts are', async () => {
    const short = { oldWords: 100, newWords: 3 };
    mocks.results.compareTranscripts = { stats: short };
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full', dryRun: true }),
    ).resolves.toEqual({ status: 'checked' });
    expect(finished()).toEqual([{ status: 'checked', stats: short }]);
  });

  test('full leaves the upload alone when its file was replaced', async () => {
    mocks.results.backUpTranscript = 'its file was replaced';
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full' }),
    ).resolves.toEqual({ status: 'held_back' });
    expect(mocks.calls).not.toContain('processMediaWorkflow');
  });

  test('full does not start the pipeline once cancelled', async () => {
    mocks.results.backUpTranscript = () => {
      mocks.cancelled = true;
      return null;
    };
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full' }),
    ).rejects.toBeInstanceOf(CancelledFailure);
    expect(mocks.calls).not.toContain('processMediaWorkflow');
    expect(finished()).toEqual([{ status: 'failed', reason: 'cancelled' }]);
  });

  test('only a run limited to some languages passes them on', async () => {
    await retranscribeUploadWorkflow({ ...params, languages: ['en'] });
    await retranscribeUploadWorkflow(params);
    expect(
      activities.retranscribe_words?.mock.calls.map((c) => c.slice(3)),
    ).toEqual([
      [null, ['en']],
      [null, null],
    ]);
  });

  test('search follows the new words even when a later step fails', async () => {
    mocks.results.annotateTranscript = new Error('no quota');
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'whole-sermon' }),
    ).resolves.toEqual({ status: 'failed' });
    expect(mocks.calls.slice(-3)).toEqual([
      'embedTranscriptParagraphs',
      'indexDocumentWorkflow',
      'finishRetranscription',
    ]);
  });

  test('annotates nothing once the upload is gone or has a new file', async () => {
    mocks.results.writeTranscriptFiles = false;
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'whole-sermon' }),
    ).resolves.toEqual({ status: 'failed' });
    expect(mocks.calls.slice(-2)).toEqual([
      'writeTranscriptFiles',
      'finishRetranscription',
    ]);
  });

  test('nothing after the replacement is left to a cancelled run', async () => {
    const seen: number[] = [];
    mocks.results.annotateTranscript = () => seen.push(mocks.shielded);
    mocks.results.finishRetranscription = () => seen.push(mocks.shielded);
    await retranscribeUploadWorkflow({ ...params, mode: 'whole-sermon' });
    expect(seen).toEqual([1, 1]);
  });

  test('a failure to write the files still updates search', async () => {
    mocks.results.writeTranscriptFiles = new Error('storage is down');
    await expect(retranscribeUploadWorkflow(params)).resolves.toEqual({
      status: 'failed',
    });
    expect(mocks.calls).toContain('indexDocumentWorkflow');
  });

  test('a failed full pipeline leaves the old transcript showing', async () => {
    mocks.results.processMediaWorkflow = new Error('no GPU');
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full' }),
    ).resolves.toEqual({ status: 'failed' });
    expect(activities.publishStoredTranscript).toHaveBeenCalledWith(
      'upload',
      'key',
      { runId: expect.any(String), uploadRecordId: 'upload' },
    );
    expect(mocks.calls.indexOf('indexDocumentWorkflow')).toBeGreaterThan(
      mocks.calls.indexOf('publishStoredTranscript'),
    );
  });

  test('leaves the files to another job that has the upload', async () => {
    mocks.results.processMediaWorkflow = Object.assign(new Error('started'), {
      name: 'WorkflowExecutionAlreadyStartedError',
    });
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full' }),
    ).resolves.toEqual({ status: 'failed' });
    expect(activities.publishStoredTranscript).not.toHaveBeenCalled();
  });

  test('a failed translation does not cost the annotations', async () => {
    mocks.results.translateTranscript = new Error('refused');
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'whole-sermon' }),
    ).resolves.toEqual({ status: 'done' });
    expect(mocks.calls).toContain('summarizeUploadWorkflow');
  });

  test('a dry run writes nothing, in any mode', async () => {
    mocks.results.rewordTranscript = { status: 'checked', stats };
    for (const mode of [
      'reconcile',
      'whole-sermon',
      'full',
      'touch-up',
    ] as const) {
      mocks.calls.length = 0;
      await expect(
        retranscribeUploadWorkflow({ ...params, mode, dryRun: true }),
      ).resolves.toEqual({ status: 'checked' });
      expect(mocks.calls).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /writeTranscriptFiles|Workflow$|backUp|annotate|embed|touchUp/,
          ),
        ]),
      );
    }
  });

  test('listens again once, and passes on what it heard', async () => {
    const clips = [{ from: 1, to: 2, start: 5, end: 9 }];
    const heard = [[{ word: 'Amen', start: 6, end: 7 }]];
    mocks.results.retranscribe_clips = heard;
    mocks.results.rewordTranscript = (
      _row: unknown,
      { rescued }: { rescued?: unknown },
    ) => (rescued ? { status: 'done', stats } : { status: 'listen', clips });
    await expect(retranscribeUploadWorkflow(params)).resolves.toEqual({
      status: 'done',
    });
    expect(activities.retranscribe_clips).toHaveBeenCalledWith(
      'upload',
      'key',
      'idrive',
      'en',
      [[5, 9]],
    );
    expect(activities.rewordTranscript?.mock.calls[1]?.[1]).toMatchObject({
      rescued: { clips, heard },
    });
  });

  test.each([
    ['prepareRetranscription', { ok: false, reason: 'gone' }, 'gone'],
    [
      'retranscribe_words',
      { language: 'sv', skipped: "Transcribe 2 doesn't support sv" },
      "Transcribe 2 doesn't support sv",
    ],
    ['rewordTranscript', { status: 'held_back', reason: 'lost' }, 'lost'],
  ])('%s can hold the upload back', async (activity, result, reason) => {
    mocks.results[activity] = result;
    await expect(retranscribeUploadWorkflow(params)).resolves.toEqual({
      status: 'held_back',
    });
    expect(finished()).toEqual([{ status: 'held_back', reason }]);
    expect(mocks.calls).not.toContain('writeTranscriptFiles');
  });

  test('records a failure, and whether the transcript had changed', async () => {
    mocks.results.retranscribe_words = new Error('Activity task failed', {
      cause: new Error('CUDA out of memory'),
    });
    await expect(retranscribeUploadWorkflow(params)).resolves.toEqual({
      status: 'failed',
    });
    mocks.results.retranscribe_words = { language: 'en', wordsKey: 'words' };
    mocks.results.indexDocumentWorkflow = new Error('search is down');
    await retranscribeUploadWorkflow(params);
    expect(finished()).toEqual([
      { status: 'failed', reason: 'CUDA out of memory' },
      {
        status: 'failed',
        reason:
          'The transcript was replaced, but a later step failed: search is down',
      },
    ]);
  });

  test('a reprocess cancelled on its own fails only this upload', async () => {
    mocks.results.processMediaWorkflow = new CancelledFailure('deleted');
    await expect(
      retranscribeUploadWorkflow({ ...params, mode: 'full' }),
    ).resolves.toEqual({ status: 'failed' });
  });

  test('a cancelled upload is recorded and stays cancelled', async () => {
    mocks.cancelled = true;
    mocks.results.retranscribe_words = new CancelledFailure('x');
    await expect(retranscribeUploadWorkflow(params)).rejects.toThrow(
      CancelledFailure,
    );
    expect(finished()).toEqual([{ status: 'failed', reason: 'cancelled' }]);
  });
});

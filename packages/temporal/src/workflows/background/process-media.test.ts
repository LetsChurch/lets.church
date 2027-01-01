import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  patched: vi.fn((_id: string) => true),
  attempt: 1,
  workflowCancelled: false,
  getFinalizedUploadKey: vi.fn(),
  isUploadDeleted: vi.fn(),
  sendUploadErrorNotification: vi.fn(async () => undefined),
  triggerPagerDutyAlert: vi.fn(async () => undefined),
  executeChild: vi.fn(),
  proxyOptions: [] as Array<{ startToCloseTimeout?: string }>,
  // The rest of a successful pipeline, for the annotate tests.
  getUploadStorageLocation: vi.fn(async () => 'idrive'),
  probe: vi.fn(),
  ensureStorageCapacity: vi.fn(async () => ({
    action: 'proceed',
    storageLocation: 'idrive',
  })),
  transcribe: vi.fn(async (): Promise<Record<string, unknown>> => ({
    transcriptJsonKey: 'k/transcript.json',
  })),
  getUploadLanguageOverride: vi.fn(async (): Promise<string | null> => null),
  getTranscribeOptions: vi.fn(
    async (): Promise<{
      language: string | null;
      engine: string | null;
      playable?: boolean;
    }> => ({
      language: null,
      engine: null,
    }),
  ),
  recordTranscriptionRun: vi.fn(async () => undefined),
  keepSpeakers: vi.fn(),
  touchUpTranscript: vi.fn(
    async (
      ..._: unknown[]
    ): Promise<{ touchedUp: boolean; problem?: string; gone?: boolean }> => ({
      touchedUp: true,
    }),
  ),
  transcode: vi.fn(async () => undefined),
  createThumbnails: vi.fn(
    async (): Promise<{ storyboard: { status: string } | null } | undefined> =>
      undefined,
  ),
  markStoryboardGenerated: vi.fn(async () => true),
  startChild: vi.fn(async () => undefined),
  cancelExternal: vi.fn(async (_id: string) => undefined),
  cancelScope: vi.fn(),
  measurePublicUsage: vi.fn(async () => undefined),
  isTranscriptReplaced: vi.fn(async (_run: unknown) => false),
  handlers: {} as Record<string, () => void>,
  storeTranscriptParagraphs: vi.fn(
    async (
      ..._: unknown[]
    ): Promise<{ changed?: boolean; outdated?: boolean }> => ({}),
  ),
  recordTranscriptPipelineVersion: vi.fn(async () => undefined),
  updateUploadRecord: vi.fn(async () => undefined),
  clearTranscriptParagraphs: vi.fn(async () => ({ changed: false })),
}));

vi.mock('@temporalio/workflow', () => {
  class CancelledFailure extends Error {}
  return {
    ActivityCancellationType: { WAIT_CANCELLATION_COMPLETED: 2 },
    ApplicationFailure: {
      retryable: (message: string) => new Error(message),
      nonRetryable: (message: string) => new Error(message),
      create: ({ message, ...options }: { message: string }) =>
        Object.assign(new Error(message), options),
    },
    CancellationScope: class {
      static running: unknown = null;
      static current() {
        return this.running ?? { consideredCancelled: mocks.workflowCancelled };
      }
      consideredCancelled = false;
      reject!: (err: Error) => void;
      cancelRequested = new Promise<never>((_, reject) => {
        this.reject = reject;
      });
      constructor() {
        this.cancelRequested.catch(() => undefined);
      }
      // Current only for the synchronous part of `fn`.
      run<T>(fn: () => Promise<T>) {
        const scope = this.constructor as unknown as { running: unknown };
        scope.running = this;
        try {
          return fn();
        } finally {
          scope.running = null;
        }
      }
      cancel() {
        this.consideredCancelled = true;
        mocks.cancelScope();
        this.reject(new CancelledFailure('scope cancelled'));
      }
    },
    CancelledFailure,
    executeChild: mocks.executeChild,
    getExternalWorkflowHandle: (id: string) => ({
      cancel: () => mocks.cancelExternal(id),
    }),
    isCancellation: (err: unknown) => err instanceof CancelledFailure,
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    ParentClosePolicy: { ABANDON: 2 },
    patched: mocks.patched,
    proxyActivities: (opts: { startToCloseTimeout?: string }) => {
      mocks.proxyOptions.push(opts);
      return new Proxy(
        {},
        {
          get: (_t, name: string) =>
            (mocks as Record<string, unknown>)[name] ??
            vi.fn(async () => {
              throw new Error(`unexpected activity ${name}`);
            }),
        },
      );
    },
    setCurrentDetails: vi.fn(),
    setHandler: ({ name }: { name: string }, handler: () => void) => {
      mocks.handlers[name] = handler;
    },
    sleep: vi.fn(),
    startChild: mocks.startChild,
    WorkflowIdReusePolicy: { ALLOW_DUPLICATE: 1 },
    workflowInfo: () => ({
      attempt: mocks.attempt,
      runId: 'run-1',
      retryPolicy: { maximumAttempts: 5 },
    }),
  };
});

const { CancelledFailure } =
  (await import('@temporalio/workflow')) as never as {
    CancelledFailure: new (message: string) => Error;
  };
const {
  OUTAGE_RETRY,
  processMediaWorkflow,
  mediaTimeoutMinutes,
  transcodeTimeoutMinutes,
} = await import('./process-media');

const notFound = new Error('Upload record upload-1 not found');

beforeEach(() => {
  mocks.attempt = 1;
  mocks.workflowCancelled = false;
  mocks.patched.mockImplementation(() => true);
  mocks.getFinalizedUploadKey.mockReset().mockRejectedValue(notFound);
  mocks.isUploadDeleted.mockReset().mockResolvedValue(true);
  mocks.sendUploadErrorNotification.mockClear();
  mocks.triggerPagerDutyAlert.mockClear();
  mocks.executeChild.mockReset().mockResolvedValue(undefined);
});

describe('processMediaWorkflow when the upload is deleted', () => {
  test('finishes without failing, retrying, emailing, or paging', async () => {
    mocks.attempt = 5;

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();

    expect(mocks.isUploadDeleted).toHaveBeenCalledWith('upload-1');
    expect(mocks.sendUploadErrorNotification).not.toHaveBeenCalled();
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('a real failure on the last attempt still emails and pages', async () => {
    mocks.attempt = 5;
    mocks.isUploadDeleted.mockResolvedValue(false);

    await expect(processMediaWorkflow('upload-1')).rejects.toBe(notFound);

    expect(mocks.sendUploadErrorNotification).toHaveBeenCalledOnce();
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledOnce();
  });

  test('trusts a deleted-upload failure even when the lookup fails', async () => {
    mocks.attempt = 5;
    mocks.getFinalizedUploadKey.mockRejectedValue(
      Object.assign(new Error('Activity task failed'), {
        cause: { type: 'UploadRecordDeleted' },
      }),
    );
    mocks.isUploadDeleted.mockRejectedValue(new Error('db down'));

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();

    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('a failing existence check never hides a real failure', async () => {
    mocks.attempt = 5;
    mocks.isUploadDeleted.mockRejectedValue(new Error('db down'));

    await expect(processMediaWorkflow('upload-1')).rejects.toBe(notFound);

    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledOnce();
  });

  test('cancelling this workflow propagates without emailing or paging', async () => {
    mocks.attempt = 5;
    mocks.workflowCancelled = true;
    const cancelled = new CancelledFailure('cancelled');
    mocks.getFinalizedUploadKey.mockRejectedValue(cancelled);

    await expect(processMediaWorkflow('upload-1')).rejects.toBe(cancelled);

    expect(mocks.isUploadDeleted).not.toHaveBeenCalled();
    expect(mocks.sendUploadErrorNotification).not.toHaveBeenCalled();
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('a cancelled child or activity alone is still a failure that pages', async () => {
    mocks.attempt = 5;
    mocks.isUploadDeleted.mockResolvedValue(false);
    const cancelled = new CancelledFailure('child cancelled');
    mocks.getFinalizedUploadKey.mockRejectedValue(cancelled);

    await expect(processMediaWorkflow('upload-1')).rejects.toBe(cancelled);

    expect(mocks.sendUploadErrorNotification).toHaveBeenCalledOnce();
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledOnce();
  });

  test('a retranscription reports its own failure', async () => {
    mocks.attempt = 5;
    mocks.isUploadDeleted.mockResolvedValue(false);
    mocks.getFinalizedUploadKey.mockRejectedValue(new Error('no GPU'));

    await expect(
      processMediaWorkflow(
        'upload-1',
        'transcribe',
        true,
        [],
        'cohere-transcribe-2.0',
      ),
    ).rejects.toThrow('no GPU');

    expect(mocks.sendUploadErrorNotification).not.toHaveBeenCalled();
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('runs started before the patch keep the old behavior', async () => {
    mocks.attempt = 5;
    mocks.patched.mockImplementation(
      (id: string) => id !== 'process-media-stop-when-deleted-v1',
    );

    await expect(processMediaWorkflow('upload-1')).rejects.toBe(notFound);

    expect(mocks.isUploadDeleted).not.toHaveBeenCalled();
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledOnce();
  });
});

const probeOf = (
  durationSeconds: string,
  streams: Array<{ codec_type: string }> = [
    { codec_type: 'video' },
    { codec_type: 'audio' },
  ],
) => ({
  format: { duration: durationSeconds, format_name: 'mov,mp4' },
  streams,
});

describe('mediaTimeoutMinutes', () => {
  test('keeps 180 minutes for ordinary lengths', () => {
    expect(mediaTimeoutMinutes(probeOf('3600') as never)).toBe(180);
  });

  test('scales with long media', () => {
    // 5.7 hours: 342 min × 1.5 + 60.
    expect(mediaTimeoutMinutes(probeOf('20526') as never)).toBe(574);
  });

  test('falls back to 180 minutes when the duration is unknown', () => {
    expect(mediaTimeoutMinutes(probeOf('N/A') as never)).toBe(180);
  });
});

const probe4k = (
  durationSeconds: string,
  { width = 3840, height = 2160, fps = '30/1' } = {},
) => ({
  format: { duration: durationSeconds, format_name: 'mov,mp4' },
  streams: [
    {
      codec_type: 'video',
      codec_name: 'h264',
      width,
      height,
      avg_frame_rate: fps,
    },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
});

describe('transcodeTimeoutMinutes', () => {
  test('gives a 30fps 4K source 5x its length plus an hour', () => {
    // 53 minutes: a g8b sermon that took ~180 minutes on a software worker.
    expect(transcodeTimeoutMinutes(probe4k('3180') as never)).toBe(325);
  });

  test('doubles the budget for 60fps 4K', () => {
    expect(
      transcodeTimeoutMinutes(probe4k('3180', { fps: '60/1' }) as never),
    ).toBe(590);
  });

  test('treats an unknown frame rate as 60fps', () => {
    expect(
      transcodeTimeoutMinutes(probe4k('3180', { fps: '0/0' }) as never),
    ).toBe(590);
  });

  test('keeps the media limit for a 1080p source', () => {
    expect(
      transcodeTimeoutMinutes(
        probe4k('3180', { width: 1920, height: 1080 }) as never,
      ),
    ).toBe(180);
  });

  test.each([
    ['png', {}],
    ['h264', { disposition: { attached_pic: 1 } }],
  ])('ignores 4K %s cover art in front of a 1080p stream', (codec, extra) => {
    const probe = {
      format: { duration: '3180', format_name: 'mov,mp4' },
      streams: [
        {
          codec_type: 'video',
          codec_name: codec,
          width: 3840,
          height: 2160,
          ...extra,
        },
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          avg_frame_rate: '30/1',
        },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    };
    expect(transcodeTimeoutMinutes(probe as never)).toBe(180);
  });

  test('gives a 4K source of unknown length 6 hours', () => {
    expect(transcodeTimeoutMinutes(probe4k('N/A') as never)).toBe(360);
  });
});

describe('processMediaWorkflow when annotation fails', () => {
  const annotateFailure = new Error('Child Workflow execution failed');

  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(probeOf('20526'));
    mocks.proxyOptions.length = 0;
    mocks.executeChild.mockImplementation(
      async (_wf: unknown, opts: { workflowId: string }) => {
        if (opts.workflowId.startsWith('annotateTranscript:')) {
          throw annotateFailure;
        }
      },
    );
  });

  test('finishes the run, still summarizes and indexes, and pages without emailing', async () => {
    mocks.attempt = 1;
    mocks.isUploadDeleted.mockResolvedValue(false);

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();

    const children = mocks.executeChild.mock.calls.map(
      ([, opts]) => (opts as { workflowId: string }).workflowId,
    );
    expect(children).toEqual([
      'annotateTranscript:on-transcribe:upload-1/key',
      'summarizeUpload:on-transcribe:upload-1/key',
      'media:upload-1/key',
    ]);
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupKey: 'annotate-transcript:upload-1',
        component: 'annotate-transcript',
      }),
    );
    expect(mocks.sendUploadErrorNotification).not.toHaveBeenCalled();
  });

  test('finishes a retranscription, then reports it as failed, without paging', async () => {
    mocks.isUploadDeleted.mockResolvedValue(false);

    await expect(
      processMediaWorkflow(
        'upload-1',
        'transcribe',
        false,
        [],
        'cohere-transcribe-2.0',
      ),
    ).rejects.toThrow('The transcript was replaced, but annotating it failed');

    expect(mocks.executeChild).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ workflowId: 'media:upload-1/key' }),
    );
    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
    expect(mocks.sendUploadErrorNotification).not.toHaveBeenCalled();
  });

  test('does not page when the upload was deleted meanwhile', async () => {
    mocks.isUploadDeleted.mockResolvedValue(true);

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();

    expect(mocks.triggerPagerDutyAlert).not.toHaveBeenCalled();
  });

  test('transcodes, thumbnails and transcribes with time limits scaled to the media length', async () => {
    await processMediaWorkflow('upload-1');

    const scaled = mocks.proxyOptions.filter(
      (o) => o.startToCloseTimeout === '574 minutes',
    );
    // transcode + createThumbnails.
    expect(scaled).toHaveLength(2);
    // transcribe, which can also wait six hours for its GPU.
    expect(mocks.proxyOptions).toContainEqual(
      expect.objectContaining({ startToCloseTimeout: '934 minutes' }),
    );
  });

  test('gives transcode and createThumbnails the 4K budget, and transcribe the media limit and the wait for a GPU', async () => {
    mocks.probe.mockResolvedValue(probe4k('3180'));

    await processMediaWorkflow('upload-1');

    const timeouts = mocks.proxyOptions.map((o) => o.startToCloseTimeout);
    expect(timeouts.filter((t) => t === '325 minutes')).toHaveLength(2);
    expect(timeouts.filter((t) => t === '540 minutes')).toHaveLength(1);
  });

  test('runs started before the patch still fail the run', async () => {
    mocks.patched.mockImplementation(
      (id: string) => id !== 'process-media-annotate-nonfatal-v1',
    );
    mocks.isUploadDeleted.mockResolvedValue(false);

    await expect(processMediaWorkflow('upload-1')).rejects.toThrow(
      'annotate failed',
    );
  });
});

describe('processMediaWorkflow storyboard', () => {
  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(probeOf('600'));
    mocks.markStoryboardGenerated.mockClear();
    mocks.startChild.mockClear();
    mocks.cancelExternal.mockReset().mockResolvedValue(undefined);
  });

  test('stops a storyboard workflow still writing the upload first', async () => {
    mocks.createThumbnails.mockClear();
    await processMediaWorkflow('upload-1');

    expect(mocks.cancelExternal).toHaveBeenCalledWith(
      'generateStoryboard:upload-1',
    );
    expect(mocks.cancelExternal.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createThumbnails.mock.invocationCallOrder[0] ?? 0,
    );
  });

  test('carries on when there is none to stop', async () => {
    mocks.cancelExternal.mockRejectedValueOnce(new Error('not found'));
    mocks.createThumbnails.mockResolvedValueOnce({
      storyboard: { status: 'created' },
    });

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();
    expect(mocks.markStoryboardGenerated).toHaveBeenCalledOnce();
  });

  const storyboardChildren = () =>
    mocks.startChild.mock.calls
      .map((call) => (call as unknown[])[1] as { workflowId: string })
      .filter((opts) => opts.workflowId.startsWith('generateStoryboard:'));

  test('marks the storyboard the thumbnail pass made', async () => {
    mocks.createThumbnails.mockResolvedValueOnce({
      storyboard: { status: 'created' },
    });

    await processMediaWorkflow('upload-1');

    expect(mocks.markStoryboardGenerated).toHaveBeenCalledWith(
      'upload-1',
      'idrive',
    );
    expect(storyboardChildren()).toEqual([]);
  });

  test('does nothing more for uploads too short for one', async () => {
    mocks.createThumbnails.mockResolvedValueOnce({
      storyboard: { status: 'skipped' },
    });

    await processMediaWorkflow('upload-1');

    expect(mocks.markStoryboardGenerated).not.toHaveBeenCalled();
    expect(storyboardChildren()).toEqual([]);
  });

  test('falls back to generateStoryboardWorkflow when the pass made none', async () => {
    mocks.createThumbnails.mockResolvedValueOnce({ storyboard: null });

    await processMediaWorkflow('upload-1');

    expect(mocks.markStoryboardGenerated).not.toHaveBeenCalled();
    expect(storyboardChildren()).toEqual([
      expect.objectContaining({ workflowId: 'generateStoryboard:upload-1' }),
    ]);
  });

  test('runs started before the patch keep starting the child', async () => {
    mocks.patched.mockImplementation(
      (id: string) => id !== 'storyboard-in-thumbnails-v1',
    );
    mocks.createThumbnails.mockResolvedValueOnce({
      storyboard: { status: 'created' },
    });

    await processMediaWorkflow('upload-1');

    expect(mocks.markStoryboardGenerated).not.toHaveBeenCalled();
    expect(storyboardChildren()).toHaveLength(1);
  });

  test("a failed mark doesn't fail the upload", async () => {
    mocks.createThumbnails.mockResolvedValueOnce({
      storyboard: { status: 'created' },
    });
    mocks.markStoryboardGenerated.mockRejectedValueOnce(new Error('db down'));

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();
    expect(mocks.markStoryboardGenerated).toHaveBeenCalledOnce();
    expect(storyboardChildren()).toEqual([]);
  });

  test('asks the thumbnail pass for the storyboard only behind the patch', async () => {
    mocks.createThumbnails.mockClear();
    await processMediaWorkflow('upload-1');
    expect(mocks.createThumbnails.mock.calls.at(-1)?.at(4)).toEqual({
      storyboard: true,
    });

    mocks.createThumbnails.mockClear();
    mocks.cancelExternal.mockClear();
    mocks.patched.mockImplementation(
      (id: string) => id !== 'storyboard-in-thumbnails-v1',
    );
    await processMediaWorkflow('upload-1');
    expect(mocks.createThumbnails.mock.calls.at(-1)).toHaveLength(4);
    expect(mocks.cancelExternal).not.toHaveBeenCalled();
  });
});

describe('processMediaWorkflow for a video with no audio track', () => {
  const silent = probeOf('60', [{ codec_type: 'video' }]);

  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(silent);
    mocks.transcribe.mockClear();
    mocks.transcode.mockClear();
    mocks.storeTranscriptParagraphs.mockClear();
    mocks.updateUploadRecord.mockClear();
    mocks.clearTranscriptParagraphs.mockClear();
  });

  test('transcodes, skips transcription and marks it finished', async () => {
    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();

    // A replaced file's old transcript doesn't outlive it.
    expect(mocks.clearTranscriptParagraphs).toHaveBeenCalledWith('upload-1');
    expect(mocks.transcode).toHaveBeenCalledOnce();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.storeTranscriptParagraphs).not.toHaveBeenCalled();
    expect(mocks.updateUploadRecord).toHaveBeenCalledWith('upload-1', {
      transcribingStartedAt: expect.any(Date),
      transcribingFinishedAt: expect.any(Date),
      transcribingProgress: 1,
      probe: silent,
    });
    // After the new file is transcoded, never before.
    expect(mocks.transcode.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.clearTranscriptParagraphs.mock.invocationCallOrder[0] ?? 0,
    );
    // No annotate or summarize: only the final index.
    const children = mocks.executeChild.mock.calls.map(
      ([, opts]) => (opts as { workflowId: string }).workflowId,
    );
    expect(children).toEqual(['media:upload-1/key']);
  });

  test('a transcode-only retry marks transcription finished again', async () => {
    await processMediaWorkflow('upload-1', 'transcode');

    expect(mocks.transcode).toHaveBeenCalledOnce();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.updateUploadRecord).toHaveBeenCalledWith(
      'upload-1',
      expect.objectContaining({ transcribingFinishedAt: expect.any(Date) }),
    );
  });

  test('a run from before the change still transcribes', async () => {
    mocks.patched.mockImplementation(
      (id: string) =>
        id !== 'skip-transcribe-without-audio-v1' &&
        id !== 'record-transcript-pipeline-version-v1',
    );

    await processMediaWorkflow('upload-1');

    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(mocks.updateUploadRecord).not.toHaveBeenCalled();
    expect(mocks.clearTranscriptParagraphs).not.toHaveBeenCalled();
  });
});

describe('the transcript pipeline version of an upload', () => {
  const recorded = () =>
    mocks.recordTranscriptPipelineVersion.mock.calls.length;

  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(probeOf('60'));
    mocks.isUploadDeleted.mockResolvedValue(false);
    mocks.recordTranscriptPipelineVersion.mockClear();
  });

  test.each(['everything', 'transcribe'] as const)(
    'is recorded once "%s" is done',
    async (scope) => {
      await processMediaWorkflow('upload-1', scope);
      expect(recorded()).toBe(1);
    },
  );

  test('is recorded without audio to transcribe', async () => {
    mocks.probe.mockResolvedValue(probeOf('60', [{ codec_type: 'video' }]));
    await processMediaWorkflow('upload-1');
    expect(recorded()).toBe(1);
  });

  test.each([true, false])(
    'remakes annotations and summary of the same transcript when outdated: %s',
    async (outdated) => {
      mocks.storeTranscriptParagraphs.mockResolvedValueOnce({ outdated });
      await processMediaWorkflow('upload-1', 'transcribe');
      const args = mocks.executeChild.mock.calls.map(
        ([, opts]) => (opts as { args: unknown[] }).args,
      );
      expect(args.slice(0, 2)).toEqual([
        ['upload-1', { force: outdated }],
        ['upload-1', { embedParagraphs: true, force: outdated }],
      ]);
    },
  );

  test.each([
    ['fails', () => Promise.reject(new Error('no capacity'))],
    ['falls short', async () => ({ touchedUp: true, problem: 'too long' })],
  ])('is left alone when the touch-up %s', async (_, touchUp) => {
    mocks.transcribe.mockResolvedValueOnce({
      transcriptJsonKey: 'k/transcript.json',
      engine: 'cohere-transcribe-2.0',
      language: 'en',
    });
    mocks.touchUpTranscript.mockImplementationOnce(touchUp);
    await processMediaWorkflow('upload-1', 'transcribe');
    expect(mocks.touchUpTranscript).toHaveBeenCalled();
    expect(recorded()).toBe(0);
  });

  test('is left alone by a transcode, and when annotating fails', async () => {
    await processMediaWorkflow('upload-1', 'transcode');
    mocks.executeChild.mockRejectedValueOnce(new Error('no annotations'));
    await processMediaWorkflow('upload-1', 'transcribe');
    expect(recorded()).toBe(0);
  });
});

describe('processMediaWorkflow while the media is still transcoding', () => {
  const deferred = () => {
    let resolve!: (value: undefined) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<undefined>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  let transcoded: ReturnType<typeof deferred>;
  const children = () =>
    mocks.executeChild.mock.calls.map(
      ([, opts]) => (opts as { workflowId: string }).workflowId,
    );
  // Lets everything that isn't waiting for the transcode run.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    transcoded = deferred();
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(probeOf('60'));
    mocks.isUploadDeleted.mockResolvedValue(false);
    mocks.transcode.mockReset().mockReturnValue(transcoded.promise);
    mocks.storeTranscriptParagraphs.mockReset().mockResolvedValue({});
    mocks.cancelScope.mockReset();
    mocks.getTranscribeOptions.mockResolvedValue({
      language: null,
      engine: null,
      playable: false,
    });
  });

  afterEach(() => {
    mocks.transcode.mockReset().mockResolvedValue(undefined);
    mocks.storeTranscriptParagraphs.mockReset().mockResolvedValue({});
    mocks.getTranscribeOptions
      .mockReset()
      .mockResolvedValue({ language: null, engine: null });
  });

  test('stores, annotates and summarizes the transcript of a new upload', async () => {
    const run = processMediaWorkflow('upload-1');
    await settle();

    expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledOnce();
    expect(children()).toEqual([
      'annotateTranscript:on-transcribe:upload-1/key',
      'summarizeUpload:on-transcribe:upload-1/key',
    ]);

    transcoded.resolve(undefined);
    await run;
    // Indexed once it can be played, and nothing done twice.
    expect(children()).toEqual([
      'annotateTranscript:on-transcribe:upload-1/key',
      'summarizeUpload:on-transcribe:upload-1/key',
      'media:upload-1/key',
    ]);
    expect(mocks.cancelScope).not.toHaveBeenCalled();
  });

  test.each([
    ['the old file is still playing', { playable: true }, () => true],
    ["an older worker doesn't say", {}, () => true],
    [
      'the run is from before the change',
      { playable: false },
      (id: string) => id !== 'process-transcript-while-transcoding-v1',
    ],
  ])('leaves the transcript until after when %s', async (_, options, patch) => {
    mocks.patched.mockImplementation(patch);
    mocks.getTranscribeOptions.mockResolvedValue({
      language: null,
      engine: null,
      ...options,
    });

    const run = processMediaWorkflow('upload-1');
    await settle();
    expect(mocks.storeTranscriptParagraphs).not.toHaveBeenCalled();
    expect(children()).toEqual([]);

    transcoded.resolve(undefined);
    await run;
    expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledOnce();
    expect(children()).toHaveLength(3);
  });

  test('stops it, and waits for it to stop, when the transcode fails', async () => {
    const stored = deferred();
    mocks.storeTranscriptParagraphs.mockReturnValue(
      stored.promise.then(() => ({})),
    );
    mocks.cancelScope.mockImplementation(() => {
      setTimeout(() => stored.reject(new CancelledFailure('stopped')), 5);
    });
    let failed = false;
    const run = processMediaWorkflow('upload-1').catch((err: unknown) => {
      failed = true;
      throw err;
    });
    await settle();

    transcoded.reject(new Error('transcode failed'));
    await settle();
    expect(mocks.cancelScope).toHaveBeenCalledOnce();
    expect(failed).toBe(false);

    await expect(run).rejects.toThrow('transcode failed');
    expect(children()).toEqual([]);
  });

  test('a failed transcode does not wait for the transcription', async () => {
    mocks.transcribe.mockReturnValueOnce(new Promise(() => undefined));
    const run = processMediaWorkflow('upload-1');
    await settle();

    transcoded.reject(new Error('transcode failed'));

    await expect(run).rejects.toThrow('transcode failed');
    expect(mocks.storeTranscriptParagraphs).not.toHaveBeenCalled();
  });

  test('keeps the version of a finished transcript when the transcode fails', async () => {
    mocks.recordTranscriptPipelineVersion.mockClear();
    const run = processMediaWorkflow('upload-1');
    await settle();

    transcoded.reject(new Error('transcode failed'));

    await expect(run).rejects.toThrow('transcode failed');
    expect(mocks.recordTranscriptPipelineVersion).toHaveBeenCalledWith(
      'upload-1',
      'upload-1/key',
    );
  });

  test('is stopped when a step after the transcode fails', async () => {
    const stored = deferred();
    mocks.storeTranscriptParagraphs.mockReturnValue(
      stored.promise.then(() => ({})),
    );
    mocks.measurePublicUsage.mockRejectedValueOnce(new Error('storage down'));
    mocks.cancelScope.mockImplementation(() =>
      stored.reject(new CancelledFailure('stopped')),
    );
    const run = processMediaWorkflow('upload-1');
    await settle();

    transcoded.resolve(undefined);

    await expect(run).rejects.toThrow('storage down');
    expect(mocks.cancelScope).toHaveBeenCalledOnce();
    expect(children()).toEqual([]);
  });

  test("a failure of its own doesn't cut the transcode short", async () => {
    mocks.storeTranscriptParagraphs.mockRejectedValue(new Error('db down'));
    let failed = false;
    const run = processMediaWorkflow('upload-1').catch((err: unknown) => {
      failed = true;
      throw err;
    });
    await settle();
    expect(failed).toBe(false);

    transcoded.resolve(undefined);
    await expect(run).rejects.toThrow('db down');
  });

  test('ends without indexing when the file was replaced meanwhile', async () => {
    mocks.transcribe.mockResolvedValueOnce({
      transcriptJsonKey: 'k/transcript.json',
      engine: 'cohere-transcribe-2.0',
      language: 'en',
    });
    mocks.touchUpTranscript.mockResolvedValueOnce({
      touchedUp: false,
      gone: true,
    });
    transcoded.resolve(undefined);

    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();
    expect(children()).toEqual([]);
  });
});

describe('processMediaWorkflow for a silent replacement whose transcode fails', () => {
  test("keeps the old file's transcript and leaves transcription unfinished", async () => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe
      .mockReset()
      .mockResolvedValue(probeOf('60', [{ codec_type: 'video' }]));
    mocks.isUploadDeleted.mockResolvedValue(false);
    mocks.clearTranscriptParagraphs.mockClear();
    mocks.updateUploadRecord.mockClear();
    mocks.transcode.mockRejectedValueOnce(new Error('transcode failed'));

    await expect(processMediaWorkflow('upload-1')).rejects.toThrow(
      'transcode failed',
    );

    expect(mocks.clearTranscriptParagraphs).not.toHaveBeenCalled();
    expect(mocks.updateUploadRecord).not.toHaveBeenCalled();
  });
});

describe('processMediaWorkflow with a chosen language or engine', () => {
  const withAudio = probeOf('60', [
    { codec_type: 'video' },
    { codec_type: 'audio' },
  ]);
  const base = ['upload-1', 'upload-1/key', 'idrive'];

  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(withAudio);
    mocks.transcribe.mockClear();
    mocks.recordTranscriptionRun.mockClear();
    mocks.getUploadLanguageOverride.mockReset().mockResolvedValue(null);
    mocks.getTranscribeOptions
      .mockReset()
      .mockResolvedValue({ language: null, engine: null });
  });

  // A worker from before an argument existed still serves uploads without it.
  test.each([
    [{ language: null, engine: null }, []],
    [{ language: 'sv', engine: null }, ['sv']],
    [{ language: null, engine: 'whisper' }, [null, 'whisper']],
    [{ language: 'en', engine: 'whisper' }, ['en', 'whisper']],
  ])('passes %j as %j', async (options, args) => {
    mocks.getTranscribeOptions.mockResolvedValue(options);

    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.transcribe.mock.calls.at(-1)).toEqual([...base, ...args]);
  });

  test('an engine the caller asks for wins', async () => {
    mocks.getTranscribeOptions.mockResolvedValue({
      language: null,
      engine: 'whisper',
    });

    await processMediaWorkflow(
      'upload-1',
      'transcribe',
      false,
      [],
      'cohere-transcribe-2.0',
    );

    expect(mocks.transcribe.mock.calls.at(-1)).toEqual([
      ...base,
      null,
      'cohere-transcribe-2.0',
    ]);
    // Its speakers aren't the ones people named.
    expect(mocks.storeTranscriptParagraphs.mock.calls.at(-1)?.[2]).toEqual({
      forgetSpeakerNames: true,
    });
  });

  describe('for a retranscription run', () => {
    const limits = { runId: 'run', languages: ['en'] };
    const start = () =>
      processMediaWorkflow(
        'upload-1',
        'transcribe',
        false,
        [],
        'cohere-transcribe-2.0',
        undefined,
        true,
        limits,
      );
    beforeEach(() => {
      mocks.storeTranscriptParagraphs.mockClear();
    });

    test('says when the worker left the upload alone', async () => {
      mocks.transcribe.mockResolvedValueOnce({ leftOut: 'it is in es' });
      await expect(start()).resolves.toEqual({ leftOut: 'it is in es' });
      expect(mocks.transcribe.mock.calls.at(-1)).toEqual([
        ...base,
        null,
        'cohere-transcribe-2.0',
        limits,
      ]);
      expect(mocks.storeTranscriptParagraphs).not.toHaveBeenCalled();
    });

    test('says what Whisper did instead, and how long it is', async () => {
      mocks.transcribe.mockResolvedValueOnce({
        transcriptJsonKey: 'k/transcript.json',
        engine: 'whisper',
        language: 'la',
        whisperReason: "Transcribe 2 doesn't support la",
        words: 98,
      });
      await expect(start()).resolves.toEqual({
        whisperReason: "Transcribe 2 doesn't support la",
        words: 98,
      });
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledOnce();
    });

    test('stops while transcribing when told to', async () => {
      mocks.transcribe.mockReturnValueOnce(
        new Promise((_, reject) => {
          mocks.cancelScope.mockImplementationOnce(() =>
            reject(new CancelledFailure('scope cancelled')),
          );
        }),
      );
      const run = start();
      await vi.waitFor(() => expect(mocks.transcribe).toHaveBeenCalled());
      mocks.handlers.stopRetranscribing?.();
      await expect(run).resolves.toEqual({ stopped: true });
      expect(mocks.storeTranscriptParagraphs).not.toHaveBeenCalled();
    });

    test('stops when it fails before transcribing, having been told to', async () => {
      mocks.isUploadDeleted.mockResolvedValue(false);
      mocks.getFinalizedUploadKey.mockReset().mockImplementation(async () => {
        mocks.handlers.stopRetranscribing?.();
        throw new Error('no such file');
      });
      await expect(start()).resolves.toEqual({ stopped: true });
      // Or while it was finding out what failed.
      mocks.getFinalizedUploadKey.mockRejectedValueOnce(new Error('no db'));
      mocks.isUploadDeleted.mockImplementationOnce(async () => {
        mocks.handlers.stopRetranscribing?.();
        return false;
      });
      await expect(start()).resolves.toEqual({ stopped: true });
      // Trying again would forget that.
      mocks.isTranscriptReplaced.mockRejectedValueOnce(new Error('no db'));
      await expect(start()).rejects.toMatchObject({ nonRetryable: true });
    });

    test('clears the transcript of a file with no sound', async () => {
      mocks.probe.mockResolvedValueOnce({ streams: [], format: {} });
      mocks.clearTranscriptParagraphs.mockClear();
      await expect(start()).resolves.toEqual({});
      expect(mocks.clearTranscriptParagraphs).toHaveBeenCalledOnce();
    });

    test('finishes what an earlier attempt replaced, whatever it finds', async () => {
      mocks.attempt = 2;
      mocks.isTranscriptReplaced.mockResolvedValueOnce(true);
      mocks.handlers = {};
      await start();
      expect(mocks.isTranscriptReplaced).toHaveBeenCalledWith({
        runId: 'run',
        uploadRecordId: 'upload-1',
      });
      expect(mocks.handlers).toEqual({});
      expect(mocks.transcribe.mock.calls.at(-1)).toEqual([
        ...base,
        null,
        'cohere-transcribe-2.0',
      ]);
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledOnce();
    });

    test("isn't tried again once transcribing has been, for as long as an outage", async () => {
      const cause = new Error('CUDA error');
      mocks.isUploadDeleted.mockResolvedValue(false);
      mocks.transcribe.mockRejectedValueOnce(cause);
      await expect(start()).rejects.toMatchObject({
        nonRetryable: true,
        cause,
      });
      expect(mocks.proxyOptions).toContainEqual(
        expect.objectContaining({ retry: OUTAGE_RETRY }),
      );
    });
  });

  test('records how long the engine took', async () => {
    const timings = { audioSeconds: 60, recognizeSeconds: 2 };
    mocks.transcribe.mockResolvedValueOnce({
      transcriptJsonKey: 'k/transcript.json',
      engine: 'whisper',
      language: 'en',
      timings,
    });

    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.recordTranscriptionRun).toHaveBeenCalledWith(
      'upload-1',
      'run-1',
      { kind: 'pipeline', engine: 'whisper', language: 'en', timings },
    );
  });

  describe('punctuation', () => {
    const transcribed = (engine: string, language = 'en') =>
      mocks.transcribe.mockResolvedValueOnce({
        transcriptJsonKey: 'k/transcript.json',
        engine,
        language,
      });
    beforeEach(() => {
      mocks.touchUpTranscript.mockReset().mockResolvedValue({
        touchedUp: true,
      });
      mocks.storeTranscriptParagraphs.mockClear();
    });

    test("is corrected in Transcribe 2's transcript, shown uncorrected until then", async () => {
      transcribed('cohere-transcribe-2.0');
      await processMediaWorkflow('upload-1', 'transcribe');
      expect(mocks.touchUpTranscript).toHaveBeenCalledWith(
        'upload-1',
        'k/transcript.json',
        expect.any(String),
      );
      const [corrected = 0] = mocks.touchUpTranscript.mock.invocationCallOrder;
      const stored = mocks.storeTranscriptParagraphs.mock.invocationCallOrder;
      expect(stored.map((at) => at > corrected)).toEqual([false, true]);
      expect(mocks.storeTranscriptParagraphs).toHaveBeenNthCalledWith(
        1,
        'upload-1',
        'k/transcript.json',
        { provisional: true },
      );
      expect(mocks.storeTranscriptParagraphs).toHaveBeenLastCalledWith(
        'upload-1',
        'k/transcript.json',
        { keepParagraphLabels: true },
      );
    });

    test("stops when the upload's file was replaced meanwhile", async () => {
      transcribed('cohere-transcribe-2.0');
      mocks.touchUpTranscript.mockResolvedValue({
        touchedUp: false,
        gone: true,
      });
      await processMediaWorkflow('upload-1', 'transcribe');
      // Only the one shown while it waited.
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledOnce();
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledWith(
        'upload-1',
        'k/transcript.json',
        { provisional: true },
      );
    });

    test('is corrected before a retranscription replaces the old one', async () => {
      transcribed('cohere-transcribe-2.0');
      await processMediaWorkflow(
        'upload-1',
        'transcribe',
        false,
        [],
        'cohere-transcribe-2.0',
      );
      expect(mocks.touchUpTranscript).toHaveBeenCalledOnce();
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledExactlyOnceWith(
        'upload-1',
        'k/transcript.json',
        { forgetSpeakerNames: true },
      );
    });

    test('screens an old upload done again only if it never was', async () => {
      const options = () =>
        (
          mocks.startChild.mock.calls as unknown as Array<
            [unknown, { workflowId: string; args: unknown[] }]
          >
        )
          .filter(([, o]) => o.workflowId.startsWith('moderateUpload:'))
          .map(([, o]) => o.args[1]);
      const always = { refresh: true, processed: true, notify: true };
      transcribed('cohere-transcribe-2.0');
      mocks.startChild.mockClear();
      await processMediaWorkflow('upload-1', 'transcribe');
      expect(options()).toEqual([always]);
      mocks.startChild.mockClear();
      await processMediaWorkflow(
        'upload-1',
        'transcribe',
        false,
        [],
        undefined,
        undefined,
        true,
      );
      expect(options()).toEqual([{ ...always, onlyUnscreened: true }]);
    });

    test.each([
      [true, { keepSpeakers: true }],
      [false, { forgetSpeakerNames: true }],
    ])('comes after keeping speakers (%s)', async (kept, options) => {
      transcribed('cohere-transcribe-2.0');
      mocks.keepSpeakers.mockReset().mockResolvedValue(kept);
      await processMediaWorkflow(
        'upload-1',
        'transcribe',
        false,
        [],
        'cohere-transcribe-2.0',
        'named',
      );
      expect(mocks.keepSpeakers).toHaveBeenCalledExactlyOnceWith(
        'upload-1',
        'k/transcript.json',
        expect.any(String),
        'named',
      );
      expect(mocks.keepSpeakers.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.touchUpTranscript.mock.invocationCallOrder[0] ?? 0,
      );
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledExactlyOnceWith(
        'upload-1',
        'k/transcript.json',
        options,
      );
    });

    test.each([
      ['whisper', 'en', true],
      ['whisper', 'sv', true],
      ['cohere-transcribe-2.0', 'es', true],
      ['whisper', 'zh', false],
    ])("in %s's transcripts of %s: %s", async (engine, language, touched) => {
      transcribed(engine, language);
      await processMediaWorkflow('upload-1', 'transcribe');
      expect(mocks.touchUpTranscript).toHaveBeenCalledTimes(touched ? 1 : 0);
    });

    test('can fail without failing the upload', async () => {
      transcribed('cohere-transcribe-2.0');
      mocks.touchUpTranscript.mockRejectedValue(new Error('no capacity'));
      await processMediaWorkflow('upload-1', 'transcribe');
      // The second finds the same transcript, and changes nothing.
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledTimes(2);
    });

    test.each([
      [
        "couldn't correct",
        () =>
          mocks.touchUpTranscript.mockRejectedValue(new Error('no capacity')),
        /correcting its punctuation failed: no capacity/,
      ],
      [
        'mostly left uncorrected',
        () =>
          mocks.touchUpTranscript.mockResolvedValue({
            touchedUp: true,
            problem: 'the model refused',
          }),
        /mostly uncorrected: the model refused/,
      ],
    ])('that a retranscription %s is reported', async (_, touchUp, problem) => {
      transcribed('cohere-transcribe-2.0');
      mocks.isUploadDeleted.mockResolvedValue(false);
      touchUp();
      await expect(
        processMediaWorkflow(
          'upload-1',
          'transcribe',
          false,
          [],
          'cohere-transcribe-2.0',
        ),
      ).rejects.toThrow(problem);
    });

    test('stops when the upload is cancelled', async () => {
      transcribed('cohere-transcribe-2.0');
      mocks.isUploadDeleted.mockResolvedValue(false);
      mocks.touchUpTranscript.mockRejectedValue(new CancelledFailure('x'));
      await expect(
        processMediaWorkflow('upload-1', 'transcribe'),
      ).rejects.toThrow();
      expect(mocks.storeTranscriptParagraphs).toHaveBeenCalledOnce();
    });
  });

  test('a worker from before the timings records nothing', async () => {
    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.recordTranscriptionRun).not.toHaveBeenCalled();
  });

  test('a run from before the engines reads only the language', async () => {
    mocks.getUploadLanguageOverride.mockResolvedValue('sv');
    mocks.patched.mockImplementation(
      (id: string) => id !== 'transcribe-engines-v1',
    );

    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.getTranscribeOptions).not.toHaveBeenCalled();
    expect(mocks.transcribe.mock.calls.at(-1)).toEqual([...base, 'sv']);
  });

  test('a run from before the language override reads neither', async () => {
    mocks.getUploadLanguageOverride.mockResolvedValue('sv');
    mocks.patched.mockImplementation(
      (id: string) =>
        id !== 'transcribe-language-override-v1' &&
        id !== 'transcribe-engines-v1',
    );

    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.getUploadLanguageOverride).not.toHaveBeenCalled();
    expect(mocks.transcribe.mock.calls.at(-1)).toEqual(base);
  });
});

describe('processMediaWorkflow for an audio recording with metadata streams', () => {
  // Android voice recordings: AAC audio plus timed-metadata `data` streams.
  const recording = probeOf('2790', [
    { codec_type: 'audio' },
    { codec_type: 'data' },
    { codec_type: 'data' },
    { codec_type: 'data' },
  ]);

  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(recording);
    mocks.isUploadDeleted.mockResolvedValue(false);
    mocks.createThumbnails.mockClear();
    mocks.transcode.mockClear();
    mocks.transcribe.mockClear();
  });

  test('transcodes and transcribes it as audio, without thumbnails', async () => {
    await expect(processMediaWorkflow('upload-1')).resolves.toBeUndefined();

    // ffmpeg has no picture to take screenshots from.
    expect(mocks.createThumbnails).not.toHaveBeenCalled();
    expect(mocks.transcode).toHaveBeenCalledOnce();
    expect(mocks.transcribe).toHaveBeenCalledOnce();
  });

  test('a run from before the change still asks for thumbnails', async () => {
    mocks.patched.mockImplementation(
      (id: string) => id !== 'audio-file-ignores-data-streams-v1',
    );

    await processMediaWorkflow('upload-1');

    expect(mocks.createThumbnails).toHaveBeenCalledOnce();
  });
});

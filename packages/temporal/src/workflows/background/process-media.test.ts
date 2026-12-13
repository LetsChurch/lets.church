import { beforeEach, describe, expect, test, vi } from 'vitest';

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
  transcribe: vi.fn(async () => ({ transcriptJsonKey: 'k/transcript.json' })),
  getUploadLanguageOverride: vi.fn(async (): Promise<string | null> => null),
  transcode: vi.fn(async () => undefined),
  createThumbnails: vi.fn(
    async (): Promise<{ storyboard: { status: string } | null } | undefined> =>
      undefined,
  ),
  markStoryboardGenerated: vi.fn(async () => true),
  startChild: vi.fn(async () => undefined),
  cancelExternal: vi.fn(async (_id: string) => undefined),
  measurePublicUsage: vi.fn(async () => undefined),
  storeTranscriptParagraphs: vi.fn(async () => undefined),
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
    },
    CancellationScope: {
      current: () => ({ consideredCancelled: mocks.workflowCancelled }),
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
    sleep: vi.fn(),
    startChild: mocks.startChild,
    WorkflowIdReusePolicy: { ALLOW_DUPLICATE: 1 },
    workflowInfo: () => ({
      attempt: mocks.attempt,
      retryPolicy: { maximumAttempts: 5 },
    }),
  };
});

const { CancelledFailure } =
  (await import('@temporalio/workflow')) as never as {
    CancelledFailure: new (message: string) => Error;
  };
const { processMediaWorkflow, mediaTimeoutMinutes, transcodeTimeoutMinutes } =
  await import('./process-media');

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
    // transcode + createThumbnails, and transcribe.
    expect(scaled).toHaveLength(3);
  });

  test('gives transcode and createThumbnails the 4K budget, and transcribe the media limit', async () => {
    mocks.probe.mockResolvedValue(probe4k('3180'));

    await processMediaWorkflow('upload-1');

    const timeouts = mocks.proxyOptions.map((o) => o.startToCloseTimeout);
    expect(timeouts.filter((t) => t === '325 minutes')).toHaveLength(2);
    expect(timeouts.filter((t) => t === '180 minutes')).toHaveLength(1);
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
      (id: string) => id !== 'skip-transcribe-without-audio-v1',
    );

    await processMediaWorkflow('upload-1');

    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(mocks.updateUploadRecord).not.toHaveBeenCalled();
    expect(mocks.clearTranscriptParagraphs).not.toHaveBeenCalled();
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

describe('processMediaWorkflow with a language override', () => {
  const withAudio = probeOf('60', [
    { codec_type: 'video' },
    { codec_type: 'audio' },
  ]);

  beforeEach(() => {
    mocks.getFinalizedUploadKey.mockReset().mockResolvedValue('upload-1/key');
    mocks.probe.mockReset().mockResolvedValue(withAudio);
    mocks.transcribe.mockClear();
    mocks.getUploadLanguageOverride.mockReset().mockResolvedValue(null);
  });

  test('forces transcription to the override', async () => {
    mocks.getUploadLanguageOverride.mockResolvedValue('sv');

    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.transcribe).toHaveBeenCalledWith(
      'upload-1',
      'upload-1/key',
      'idrive',
      'sv',
    );
  });

  test('leaves the language argument out when there is none', async () => {
    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.transcribe.mock.calls.at(-1)).toEqual([
      'upload-1',
      'upload-1/key',
      'idrive',
    ]);
  });

  test('a run from before the change neither reads nor passes it', async () => {
    mocks.getUploadLanguageOverride.mockResolvedValue('sv');
    mocks.patched.mockImplementation(
      (id: string) => id !== 'transcribe-language-override-v1',
    );

    await processMediaWorkflow('upload-1', 'transcribe');

    expect(mocks.getUploadLanguageOverride).not.toHaveBeenCalled();
    expect(mocks.transcribe.mock.calls.at(-1)).toHaveLength(3);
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

import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  processImage: vi.fn(),
  setUploadThumbnail: vi.fn(),
  setChannelCover: vi.fn(async () => undefined),
  setProfileAvatar: vi.fn(async () => undefined),
  screenImageModeration: vi.fn(),
  buildImageModerationAlertEmail: vi.fn(),
  sendEmail: vi.fn(async () => undefined),
  triggerPagerDutyAlert: vi.fn(async () => undefined),
  startChild: vi.fn(async () => undefined),
  patched: vi.fn((_id: string) => true),
}));

vi.mock('@temporalio/workflow', () => ({
  ApplicationFailure: class extends Error {},
  ContinueAsNew: class extends Error {},
  isCancellation: () => false,
  log: { warn: vi.fn() },
  ParentClosePolicy: { ABANDON: 'ABANDON' },
  patched: mocks.patched,
  proxyActivities: () =>
    new Proxy(
      {},
      { get: (_t, name: string) => mocks[name as keyof typeof mocks] },
    ),
  setCurrentDetails: vi.fn(),
  startChild: mocks.startChild,
  workflowInfo: () => ({ workflowId: 'w' }),
}));

const { processImageWorkflow } = await import('./process-image');
const { moderateImageWorkflow } = await import('./moderate-image');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.patched.mockReturnValue(true);
  mocks.processImage.mockResolvedValue({
    path: 't1/x.png',
    blurhash: 'b',
    storageLocation: 'loc',
  });
  mocks.setUploadThumbnail.mockResolvedValue({ applied: true });
});

describe('processImageWorkflow', () => {
  test('screens an image once it is live, detached', async () => {
    await processImageWorkflow('t1', 'key', 'channelCover');
    expect(mocks.setChannelCover).toHaveBeenCalled();
    expect(mocks.startChild).toHaveBeenCalledWith(
      moderateImageWorkflow,
      expect.objectContaining({
        args: [
          {
            path: 't1/x.png',
            imageType: 'channelCover',
            targetId: 't1',
          },
        ],
        parentClosePolicy: 'ABANDON',
      }),
    );
  });

  test('screens a superseded thumbnail too: its file is public', async () => {
    // A retry of an update that did land reports the same.
    mocks.setUploadThumbnail.mockResolvedValue({ applied: false });
    await processImageWorkflow('t1', 'key', 'thumbnail');
    expect(mocks.startChild).toHaveBeenCalled();
  });

  test('replays runs from before the screen existed without it', async () => {
    mocks.patched.mockReturnValue(false);
    await processImageWorkflow('t1', 'key', 'profileAvatar');
    expect(mocks.setProfileAvatar).toHaveBeenCalled();
    expect(mocks.startChild).not.toHaveBeenCalled();
  });
});

describe('moderateImageWorkflow', () => {
  const image = {
    path: 't1/x.png',
    imageType: 'profileAvatar',
    targetId: 't1',
  } as const;

  test('emails about a flagged image, and not a clear one', async () => {
    mocks.buildImageModerationAlertEmail.mockResolvedValue({ to: 'a' });
    mocks.screenImageModeration.mockResolvedValue({
      outcome: 'screened',
      flagged: false,
    });
    await moderateImageWorkflow(image);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    mocks.screenImageModeration.mockResolvedValue({
      outcome: 'screened',
      flagged: true,
    });
    await moderateImageWorkflow(image);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  test('pages when the screen fails for good', async () => {
    mocks.screenImageModeration.mockRejectedValue(new Error('down'));
    await expect(moderateImageWorkflow(image)).rejects.toThrow('down');
    expect(mocks.triggerPagerDutyAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: 'moderation:screen-image:Error' }),
    );
  });
});

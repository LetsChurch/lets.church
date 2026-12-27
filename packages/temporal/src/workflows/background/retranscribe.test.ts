import { beforeEach, describe, expect, test, vi } from 'vitest';

import { PRIORITY_REPROCESS } from '../../queues';
import type { RetranscribeProgress } from '../../refs';

const mocks = vi.hoisted(() => ({
  claimRetranscribeBatch: vi.fn(),
  cancelUnfinishedRetranscriptions: vi.fn(),
  closeAbandonedRetranscriptions: vi.fn(),
  cancelled: false,
  countRetranscribeUploads: vi.fn(),
  finishRetranscription: vi.fn(),
  getSearchDiskUsedPercent: vi.fn(),
  executeChild: vi.fn(),
  continueAsNew: vi.fn(),
  sleep: vi.fn(),
  progress: null as null | (() => RetranscribeProgress),
}));

vi.mock('@temporalio/workflow', () => {
  class CancelledFailure extends Error {}
  return {
    ActivityCancellationType: { WAIT_CANCELLATION_COMPLETED: 2 },
    ApplicationFailure: {
      nonRetryable: (message: string) => new Error(message),
    },
    CancellationScope: {
      nonCancellable: (fn: () => Promise<unknown>) => fn(),
      current: () => ({ consideredCancelled: mocks.cancelled }),
    },
    CancelledFailure,
    continueAsNew: mocks.continueAsNew,
    executeChild: mocks.executeChild,
    isCancellation: (err: unknown) => err instanceof CancelledFailure,
    proxyActivities: () => mocks,
    setHandler: (_: unknown, handler: () => RetranscribeProgress) => {
      mocks.progress = handler;
    },
    sleep: mocks.sleep,
    workflowInfo: () => ({ firstExecutionRunId: 'first-run' }),
  };
});
vi.mock('./retranscribe-upload', () => ({
  retranscribeUploadWorkflow: () => {},
}));

const { CancelledFailure } =
  (await import('@temporalio/workflow')) as never as {
    CancelledFailure: new (message: string) => Error;
  };
const { retranscribeWorkflow } = await import('./retranscribe');

const params = { mode: 'reconcile' as const, scope: { kind: 'all' as const } };
const items = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `u${from + i}`,
    channelId: 'c',
  }));

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    if (typeof mock === 'function' && 'mockReset' in mock) mock.mockReset();
  }
  mocks.cancelled = false;
  mocks.countRetranscribeUploads.mockResolvedValue(1000);
  mocks.getSearchDiskUsedPercent.mockResolvedValue(50);
  mocks.claimRetranscribeBatch.mockResolvedValue([]);
  mocks.executeChild.mockResolvedValue({ status: 'done' });
});

describe('retranscribeWorkflow', () => {
  test('works through batches until none are left', async () => {
    mocks.claimRetranscribeBatch
      .mockResolvedValueOnce(items(0, 3))
      .mockResolvedValueOnce(items(3, 1));
    await expect(retranscribeWorkflow(params)).resolves.toEqual({ picked: 4 });
    expect(mocks.executeChild.mock.calls.map((c) => c[1].args[0])).toEqual(
      items(0, 4).map(({ id }) => ({
        runId: 'first-run',
        uploadRecordId: id,
        mode: 'reconcile',
        dryRun: false,
        languages: ['en'],
        links: [],
      })),
    );
    expect(mocks.executeChild.mock.calls[0]?.[1].priority).toEqual({
      priorityKey: PRIORITY_REPROCESS,
    });
  });

  test.each([
    ['those people named, by default', undefined, 'named'],
    ['all', 'all', 'all'],
    ['none, when asked', 'none', undefined],
  ] as const)('keeps speakers: %s', async (_, keepSpeakers, expected) => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 1));
    await retranscribeWorkflow({ ...params, mode: 'full', keepSpeakers });
    const [upload] = mocks.executeChild.mock.calls[0]?.[1].args ?? [];
    expect(upload.mode).toBe('full');
    expect(upload.keepSpeakers).toBe(expected);
  });

  test('stops at the limit, and counts it as the total', async () => {
    mocks.claimRetranscribeBatch.mockImplementation(
      async (_: unknown, size: number) => items(0, size),
    );
    await expect(
      retranscribeWorkflow({ ...params, limit: 7 }),
    ).resolves.toEqual({ picked: 7 });
    expect(mocks.progress?.().total).toBe(7);
  });

  test('keeps no more than `concurrency` in progress', async () => {
    let running = 0;
    let most = 0;
    mocks.executeChild.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
    });
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 10));
    await retranscribeWorkflow({ ...params, concurrency: 3 });
    expect(most).toBe(3);
  });

  test('waits while the search disk is nearly full, but not to dry-run', async () => {
    mocks.getSearchDiskUsedPercent
      .mockResolvedValueOnce(85)
      .mockResolvedValue(70);
    await retranscribeWorkflow(params);
    expect(mocks.sleep).toHaveBeenCalledOnce();
    mocks.getSearchDiskUsedPercent.mockResolvedValue(99);
    await retranscribeWorkflow({ ...params, dryRun: true });
    expect(mocks.sleep).toHaveBeenCalledOnce();
  });

  test('closes the row of an upload whose workflow never reported', async () => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 2));
    mocks.executeChild.mockRejectedValueOnce(new Error('already started'));
    await expect(retranscribeWorkflow(params)).resolves.toEqual({ picked: 2 });
    expect(mocks.finishRetranscription.mock.calls).toEqual([
      [
        { runId: 'first-run', uploadRecordId: 'u0' },
        { status: 'failed', reason: 'already started' },
      ],
    ]);
  });

  test('stops when upload after upload fails, but not for a few', async () => {
    mocks.claimRetranscribeBatch
      .mockResolvedValueOnce(items(0, 50))
      .mockResolvedValueOnce(items(50, 50));
    let n = 0;
    mocks.executeChild.mockImplementation(async () => ({
      status: n++ === 15 ? 'done' : 'failed',
    }));
    await expect(
      retranscribeWorkflow({ ...params, concurrency: 1 }),
    ).rejects.toThrow('20 uploads in a row failed');
    expect(mocks.executeChild).toHaveBeenCalledTimes(36);
    expect(mocks.cancelUnfinishedRetranscriptions).toHaveBeenCalledOnce();
  });

  test('stops even when one already going then succeeds', async () => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 50));
    mocks.executeChild.mockImplementation(async (_, { args }) => {
      if (args[0].uploadRecordId !== 'u0') return { status: 'failed' };
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: 'done' };
    });
    await expect(
      retranscribeWorkflow({ ...params, concurrency: 2, limit: 50 }),
    ).rejects.toThrow('20 uploads in a row failed');
    expect(mocks.executeChild).toHaveBeenCalledTimes(21);
    expect(mocks.cancelUnfinishedRetranscriptions).toHaveBeenCalledOnce();
  });

  test('cancelling closes what it never got to', async () => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 2));
    // The first stops at once; the second still has files to bring in line.
    let stopped = false;
    mocks.executeChild
      .mockRejectedValueOnce(new CancelledFailure('stop'))
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        stopped = true;
        throw new CancelledFailure('stop');
      });
    mocks.cancelled = true;
    await expect(retranscribeWorkflow(params)).rejects.toThrow('stop');
    expect(stopped).toBe(true);
    expect(mocks.cancelUnfinishedRetranscriptions).toHaveBeenCalledWith(
      'first-run',
    );
  });

  test('a cancelled run closes its rows even when an upload then fails', async () => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 2));
    mocks.executeChild.mockRejectedValue(new Error('annotation failed'));
    mocks.cancelled = true;
    await expect(retranscribeWorkflow(params)).rejects.toBeInstanceOf(
      CancelledFailure,
    );
    expect(mocks.cancelUnfinishedRetranscriptions).toHaveBeenCalledOnce();
  });

  test('one upload cancelled on its own does not end the run', async () => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 2));
    mocks.executeChild.mockRejectedValueOnce(new CancelledFailure('deleted'));
    await expect(retranscribeWorkflow(params)).resolves.toEqual({ picked: 2 });
    expect(mocks.finishRetranscription).toHaveBeenCalledOnce();
  });

  test('named uploads are done whatever their language', async () => {
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 1));
    await retranscribeWorkflow({
      ...params,
      scope: {
        kind: 'uploads',
        uploadRecordIds: ['01a2a60a-75e7-7101-b388-d31146a71af5'],
      },
    });
    expect(
      mocks.executeChild.mock.calls[0]?.[1].args[0].languages,
    ).toBeUndefined();
  });

  test('carries its place across continueAsNew', async () => {
    const stop = new Error('continued');
    mocks.continueAsNew.mockRejectedValue(stop);
    mocks.claimRetranscribeBatch.mockResolvedValueOnce(items(0, 500));
    await expect(
      retranscribeWorkflow({ ...params, concurrency: 100 }),
    ).rejects.toBe(stop);
    expect(mocks.continueAsNew).toHaveBeenCalledWith({
      ...params,
      concurrency: 100,
      runId: 'first-run',
      picked: 500,
      total: 1000,
    });
  });

  test.each([
    [{ mode: 'reconsile' }, /Unknown mode/],
    [{ keepSpeakers: 'some' }, /Unknown keepSpeakers/],
    [{ limit: 0 }, /limit/],
    [{ scope: undefined }, /scope.kind/],
    [{ scope: { kind: 'chanel', channelId: 'c' } }, /scope.kind/],
    [{ scope: { channelId: 'c' } }, /scope.kind/],
    [{ scope: { kind: 'channel' } }, /channelId/],
    [{ scope: { kind: 'channel', channelId: 'my-slug' } }, /UUID/],
    [{ scope: { kind: 'uploads', uploadRecordIds: ['u0'] } }, /UUIDs/],
    [{ scope: { kind: 'uploads', uploadRecordIds: [] } }, /uploadRecordIds/],
    [{ languages: 'en' }, /languages/],
    [{ languages: [] }, /languages/],
    [{ concurrency: 1000 }, /at most/],
  ])('refuses %j', async (bad, message) => {
    await expect(
      retranscribeWorkflow({ ...params, ...bad } as never),
    ).rejects.toThrow(message);
    expect(mocks.claimRetranscribeBatch).not.toHaveBeenCalled();
  });
});

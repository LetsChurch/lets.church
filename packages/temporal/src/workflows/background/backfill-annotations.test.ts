import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { BackfillAnnotationsProgress } from '../../refs';

const mocks = vi.hoisted(() => ({
  backfillAnnotationsBatch: vi.fn(),
  getBackfillAnnotationsCount: vi.fn(),
  getBackfillAnnotationsPage: vi.fn(),
  getSearchDiskUsedPercent: vi.fn(),
  refreshReindexTargets: vi.fn(),
  continueAsNew: vi.fn(),
  sleeps: [] as string[],
  progress: null as null | (() => BackfillAnnotationsProgress),
}));

vi.mock('@temporalio/workflow', () => ({
  ApplicationFailure: { nonRetryable: (m: string) => new Error(m) },
  proxyActivities: () => mocks,
  setHandler: (_query: unknown, handler: () => BackfillAnnotationsProgress) => {
    mocks.progress = handler;
  },
  sleep: async (duration: string) => {
    mocks.sleeps.push(duration);
  },
  continueAsNew: mocks.continueAsNew,
}));

import { backfillAnnotationsWorkflow } from './backfill-annotations';

const SINCE = '2026-12-23T00:00:00Z';
const page = (size: number) =>
  Array.from({ length: size }, (_, i) => `upload-${i + 1}`);

beforeEach(() => {
  mocks.backfillAnnotationsBatch.mockReset().mockResolvedValue({ failed: 0 });
  mocks.getBackfillAnnotationsPage.mockReset();
  mocks.getBackfillAnnotationsCount.mockReset().mockResolvedValue(100);
  mocks.getSearchDiskUsedPercent.mockReset().mockResolvedValue(50);
  mocks.refreshReindexTargets.mockReset();
  mocks.continueAsNew.mockReset();
  mocks.sleeps = [];
});

describe('backfillAnnotationsWorkflow', () => {
  test('walks every shard with the whole-sermon strategy by default', async () => {
    mocks.getBackfillAnnotationsPage
      .mockResolvedValueOnce(page(60))
      .mockResolvedValueOnce(page(5))
      .mockResolvedValueOnce(page(0));
    mocks.backfillAnnotationsBatch.mockResolvedValueOnce({ failed: 2 });

    await expect(
      backfillAnnotationsWorkflow({ since: SINCE }),
    ).resolves.toEqual({ processed: 65, failed: 2 });
    expect(mocks.backfillAnnotationsBatch).toHaveBeenCalledTimes(2);
    expect(mocks.getBackfillAnnotationsPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ after: 'upload-60' }),
    );
    expect(mocks.backfillAnnotationsBatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        uploadRecordIds: page(5),
        strategy: 'whole-sermon',
        since: SINCE,
      }),
    );
    expect(mocks.refreshReindexTargets).toHaveBeenCalledWith('media');
  });

  test('stops at the limit without starting more than it', async () => {
    mocks.getBackfillAnnotationsPage.mockImplementation(async ({ pageSize }) =>
      page(pageSize),
    );
    const result = await backfillAnnotationsWorkflow({
      since: SINCE,
      limit: 70,
    });
    expect(result.processed).toBe(70);
    expect(
      mocks.getBackfillAnnotationsPage.mock.calls.map(([p]) => p.pageSize),
    ).toEqual([60, 10]);
  });

  test.each(['', 'yesterday', '2999-01-01T00:00:00Z'])(
    'refuses to run with since=%j',
    async (since) => {
      await expect(backfillAnnotationsWorkflow({ since })).rejects.toThrow(
        'needs `since`',
      );
      expect(mocks.backfillAnnotationsBatch).not.toHaveBeenCalled();
    },
  );

  test.each([
    { strategy: 'window' as never },
    { concurrency: 0 },
    { batchSize: 0 },
    { shards: 1.5 },
    { limit: -1 },
    { limits: 100 },
    { maxDiskPercent: '85%' as never },
  ])('refuses %j', async (options) => {
    await expect(
      backfillAnnotationsWorkflow({ since: SINCE, ...options }),
    ).rejects.toThrow(/Unknown|must be/);
    expect(mocks.getBackfillAnnotationsPage).not.toHaveBeenCalled();
  });

  test('waits while the search disk is full', async () => {
    mocks.getSearchDiskUsedPercent
      .mockResolvedValueOnce(80)
      .mockResolvedValueOnce(79);
    mocks.getBackfillAnnotationsPage.mockResolvedValue(page(1));
    await backfillAnnotationsWorkflow({ since: SINCE });
    expect(mocks.sleeps).toEqual(['5 minutes']);
  });

  test('carries its settings and position across continue-as-new', async () => {
    mocks.getBackfillAnnotationsPage.mockResolvedValue(page(10));
    mocks.continueAsNew.mockRejectedValue(new Error('continued'));
    await expect(
      backfillAnnotationsWorkflow({
        since: SINCE,
        strategy: 'windows',
        limit: 5000,
        concurrency: 3,
        batchSize: 10,
      }),
    ).rejects.toThrow('continued');
    expect(mocks.continueAsNew).toHaveBeenCalledWith(
      expect.objectContaining({
        since: SINCE,
        strategy: 'windows',
        limit: 5000,
        concurrency: 3,
        cursors: ['upload-10', 'upload-10'],
        processed: 1000,
        total: 100,
      }),
    );
  });
});

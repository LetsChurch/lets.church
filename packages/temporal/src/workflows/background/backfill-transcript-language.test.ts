import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { BackfillTranscriptLanguageProgress } from '../../refs';

const mocks = vi.hoisted(() => ({
  backfillTranscriptLanguageBatch: vi.fn(),
  getBackfillTranscriptLanguageCount: vi.fn(),
  getSearchDiskUsedPercent: vi.fn(),
  refreshReindexTargets: vi.fn(),
  continueAsNew: vi.fn(),
  sleeps: [] as string[],
  progress: null as null | (() => BackfillTranscriptLanguageProgress),
}));

vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () => ({
    backfillTranscriptLanguageBatch: mocks.backfillTranscriptLanguageBatch,
    getBackfillTranscriptLanguageCount:
      mocks.getBackfillTranscriptLanguageCount,
    getSearchDiskUsedPercent: mocks.getSearchDiskUsedPercent,
    refreshReindexTargets: mocks.refreshReindexTargets,
  }),
  setHandler: (
    _query: unknown,
    handler: () => BackfillTranscriptLanguageProgress,
  ) => {
    mocks.progress = handler;
  },
  sleep: async (duration: string) => {
    mocks.sleeps.push(duration);
  },
  continueAsNew: mocks.continueAsNew,
}));

import { backfillTranscriptLanguageWorkflow } from './backfill-transcript-language';

const done = (processed: number, updated = processed, failed = 0) => ({
  processed,
  updated,
  reindexed: processed - failed,
  failed,
  lastId: null,
  hasMore: false,
});

beforeEach(() => {
  mocks.backfillTranscriptLanguageBatch.mockReset();
  mocks.getBackfillTranscriptLanguageCount.mockReset().mockResolvedValue(100);
  mocks.getSearchDiskUsedPercent.mockReset().mockResolvedValue(50);
  mocks.refreshReindexTargets.mockReset();
  mocks.continueAsNew.mockReset();
  mocks.sleeps = [];
  mocks.progress = null;
});

describe('backfillTranscriptLanguageWorkflow', () => {
  test('defaults to two shards', async () => {
    mocks.backfillTranscriptLanguageBatch.mockResolvedValue(done(5));

    const result = await backfillTranscriptLanguageWorkflow({});

    expect(mocks.backfillTranscriptLanguageBatch).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      processed: 10,
      updated: 10,
      reindexed: 10,
      failed: 0,
    });
    expect(mocks.refreshReindexTargets).toHaveBeenCalledWith('media');
  });

  test('pauses while OpenSearch disk usage is at or above the limit', async () => {
    mocks.getSearchDiskUsedPercent
      .mockResolvedValueOnce(85)
      .mockResolvedValueOnce(80)
      .mockResolvedValueOnce(79);
    mocks.backfillTranscriptLanguageBatch.mockResolvedValue(done(3));

    await backfillTranscriptLanguageWorkflow({});

    expect(mocks.sleeps).toEqual(['5 minutes', '5 minutes']);
    expect(mocks.backfillTranscriptLanguageBatch).toHaveBeenCalledTimes(2);
    expect(mocks.progress?.()).toMatchObject({
      diskPercent: 79,
      paused: false,
      processed: 6,
    });
  });

  test('reports the pause through the progress query', async () => {
    let seen: BackfillTranscriptLanguageProgress | undefined;
    mocks.getSearchDiskUsedPercent
      .mockResolvedValueOnce(90)
      .mockImplementationOnce(async () => {
        seen = mocks.progress?.();
        return 10;
      });
    mocks.backfillTranscriptLanguageBatch.mockResolvedValue(done(1));

    await backfillTranscriptLanguageWorkflow({ maxDiskPercent: 75 });

    expect(seen).toMatchObject({ diskPercent: 90, paused: true });
  });

  test('totals updated and failed uploads across shards', async () => {
    mocks.backfillTranscriptLanguageBatch
      .mockResolvedValueOnce(done(4, 3, 1))
      .mockResolvedValueOnce(done(2, 2, 0));

    const result = await backfillTranscriptLanguageWorkflow({});

    expect(result).toEqual({
      processed: 6,
      updated: 5,
      reindexed: 5,
      failed: 1,
    });
    expect(mocks.progress?.()).toMatchObject({
      updated: 5,
      reindexed: 5,
      failed: 1,
    });
  });

  test('carries the disk limit across continue-as-new', async () => {
    mocks.backfillTranscriptLanguageBatch.mockResolvedValue({
      processed: 50,
      updated: 1,
      reindexed: 50,
      failed: 0,
      lastId: 'x',
      hasMore: true,
    });
    mocks.continueAsNew.mockRejectedValue(new Error('continued'));

    await expect(
      backfillTranscriptLanguageWorkflow({ shards: 2, maxDiskPercent: 70 }),
    ).rejects.toThrow('continued');

    expect(mocks.continueAsNew).toHaveBeenCalledWith(
      expect.objectContaining({ shards: 2, maxDiskPercent: 70 }),
    );
  });
});

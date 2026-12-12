import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { BackfillUploadTranslationsProgress } from '../../refs';

const mocks = vi.hoisted(() => ({
  listUploadsNeedingMetadataTranslation: vi.fn(),
  getBackfillUploadTranslationsCount: vi.fn(),
  translateUploadMetadata: vi.fn(),
  embedUpload: vi.fn(),
  isUploadLive: vi.fn(),
  indexDocument: vi.fn(),
  getSearchDiskUsedPercent: vi.fn(),
  refreshReindexTargets: vi.fn(),
  continueAsNew: vi.fn(),
  sleeps: [] as string[],
  progress: null as null | (() => BackfillUploadTranslationsProgress),
}));

vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () => ({
    listUploadsNeedingMetadataTranslation:
      mocks.listUploadsNeedingMetadataTranslation,
    getBackfillUploadTranslationsCount:
      mocks.getBackfillUploadTranslationsCount,
    translateUploadMetadata: mocks.translateUploadMetadata,
    embedUpload: mocks.embedUpload,
    isUploadLive: mocks.isUploadLive,
    indexDocument: mocks.indexDocument,
    getSearchDiskUsedPercent: mocks.getSearchDiskUsedPercent,
    refreshReindexTargets: mocks.refreshReindexTargets,
  }),
  setHandler: (
    _query: unknown,
    handler: () => BackfillUploadTranslationsProgress,
  ) => {
    mocks.progress = handler;
  },
  sleep: async (duration: string) => {
    mocks.sleeps.push(duration);
  },
  continueAsNew: mocks.continueAsNew,
  isCancellation: (error: unknown) =>
    error instanceof Error && error.name === 'CancelledFailure',
  log: { warn: vi.fn() },
}));

import { backfillUploadTranslationsWorkflow } from './backfill-upload-translations';

const ids = (n: number, from = 0) =>
  Array.from(
    { length: n },
    (_, i) => `id-${String(from + i).padStart(3, '0')}`,
  );

const translated = (searchSummaryChanged: boolean) => ({
  translated: true,
  searchSummaryChanged,
  skipped: null,
});

beforeEach(() => {
  mocks.listUploadsNeedingMetadataTranslation.mockReset().mockResolvedValue([]);
  mocks.getBackfillUploadTranslationsCount.mockReset().mockResolvedValue(100);
  mocks.translateUploadMetadata.mockReset().mockResolvedValue(translated(true));
  mocks.embedUpload.mockReset().mockResolvedValue({});
  mocks.indexDocument.mockReset().mockResolvedValue(undefined);
  mocks.isUploadLive.mockReset().mockResolvedValue(true);
  mocks.getSearchDiskUsedPercent.mockReset().mockResolvedValue(50);
  mocks.refreshReindexTargets.mockReset();
  mocks.continueAsNew.mockReset();
  mocks.sleeps = [];
  mocks.progress = null;
});

describe('backfillUploadTranslationsWorkflow', () => {
  test('translates with the search summary, re-embeds, reindexes, then refreshes', async () => {
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(2));

    const result = await backfillUploadTranslationsWorkflow({});

    expect(mocks.translateUploadMetadata.mock.calls).toEqual(
      ids(2).map((id) => [id, { searchSummary: true }]),
    );
    expect(mocks.embedUpload.mock.calls).toEqual(
      ids(2).map((id) => [id, { force: true }]),
    );
    expect(mocks.indexDocument.mock.calls).toEqual(
      ids(2).map((id) => ['media', id, { refresh: false }]),
    );
    expect(mocks.refreshReindexTargets).toHaveBeenCalledWith('media');
    expect(result).toEqual({
      processed: 2,
      translated: 2,
      skipped: 0,
      failed: 0,
    });
  });

  test('re-embeds only when the search summary changed', async () => {
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(2));
    mocks.translateUploadMetadata
      .mockResolvedValueOnce(translated(false))
      .mockResolvedValueOnce(translated(true));

    await backfillUploadTranslationsWorkflow({});

    expect(mocks.embedUpload.mock.calls.map((c) => c[0])).toEqual(['id-001']);
    expect(mocks.indexDocument).toHaveBeenCalledTimes(2);
  });

  test('neither re-embeds nor reindexes an upload the activity skipped', async () => {
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(1));
    mocks.translateUploadMetadata.mockResolvedValueOnce({
      translated: false,
      searchSummaryChanged: false,
      skipped: 'language',
    });

    const result = await backfillUploadTranslationsWorkflow({});

    expect(mocks.embedUpload).not.toHaveBeenCalled();
    expect(mocks.indexDocument).not.toHaveBeenCalled();
    expect(result).toMatchObject({ translated: 0, skipped: 1 });
  });

  test('skips an upload deleted before or while it was translated', async () => {
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(2));
    // id-000: deleted before. id-001: live before, deleted after.
    mocks.isUploadLive
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const result = await backfillUploadTranslationsWorkflow({
      concurrency: 1,
    });

    expect(mocks.translateUploadMetadata.mock.calls.map((c) => c[0])).toEqual([
      'id-001',
    ]);
    expect(mocks.embedUpload).not.toHaveBeenCalled();
    expect(mocks.indexDocument).not.toHaveBeenCalled();
    expect(result).toMatchObject({ translated: 0, skipped: 2 });
  });

  test('counts a failed re-embed and keeps going', async () => {
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(2));
    mocks.embedUpload.mockRejectedValueOnce(new Error('embeddings down'));

    const result = await backfillUploadTranslationsWorkflow({
      concurrency: 1,
    });

    expect(mocks.indexDocument.mock.calls.map((c) => c[1])).toEqual(['id-001']);
    expect(result).toMatchObject({ processed: 2, translated: 1, failed: 1 });
  });

  test('rethrows cancellation', async () => {
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(1));
    const cancelled = Object.assign(new Error('cancelled'), {
      name: 'CancelledFailure',
    });
    mocks.translateUploadMetadata.mockRejectedValueOnce(cancelled);

    await expect(backfillUploadTranslationsWorkflow({})).rejects.toBe(
      cancelled,
    );
  });

  test('pauses while OpenSearch disk use is at the limit', async () => {
    mocks.getSearchDiskUsedPercent
      .mockResolvedValueOnce(85)
      .mockResolvedValue(50);
    mocks.listUploadsNeedingMetadataTranslation.mockResolvedValueOnce(ids(1));

    await backfillUploadTranslationsWorkflow({});

    expect(mocks.sleeps).toEqual(['5 minutes']);
    expect(mocks.translateUploadMetadata).toHaveBeenCalledTimes(1);
    expect(mocks.progress?.()).toMatchObject({
      processed: 1,
      total: 100,
      paused: false,
    });
  });
});

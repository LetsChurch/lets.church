import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { BackfillTranscriptTranslationsProgress } from '../../refs';

const mocks = vi.hoisted(() => ({
  listUploadsNeedingTranslation: vi.fn(),
  getBackfillTranscriptTranslationsCount: vi.fn(),
  translateTranscript: vi.fn(),
  isUploadLive: vi.fn(),
  indexDocument: vi.fn(),
  getSearchDiskUsedPercent: vi.fn(),
  refreshReindexTargets: vi.fn(),
  continueAsNew: vi.fn(),
  sleeps: [] as string[],
  progress: null as null | (() => BackfillTranscriptTranslationsProgress),
}));

vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () => ({
    listUploadsNeedingTranslation: mocks.listUploadsNeedingTranslation,
    getBackfillTranscriptTranslationsCount:
      mocks.getBackfillTranscriptTranslationsCount,
    translateTranscript: mocks.translateTranscript,
    isUploadLive: mocks.isUploadLive,
    indexDocument: mocks.indexDocument,
    getSearchDiskUsedPercent: mocks.getSearchDiskUsedPercent,
    refreshReindexTargets: mocks.refreshReindexTargets,
  }),
  setHandler: (
    _query: unknown,
    handler: () => BackfillTranscriptTranslationsProgress,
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

import { backfillTranscriptTranslationsWorkflow } from './backfill-transcript-translations';

const ids = (n: number, from = 0) =>
  Array.from(
    { length: n },
    (_, i) => `id-${String(from + i).padStart(3, '0')}`,
  );

beforeEach(() => {
  mocks.listUploadsNeedingTranslation.mockReset().mockResolvedValue([]);
  mocks.getBackfillTranscriptTranslationsCount
    .mockReset()
    .mockResolvedValue(100);
  mocks.translateTranscript.mockReset().mockResolvedValue({ translated: 7 });
  mocks.indexDocument.mockReset().mockResolvedValue(undefined);
  mocks.isUploadLive.mockReset().mockResolvedValue(true);
  mocks.getSearchDiskUsedPercent.mockReset().mockResolvedValue(50);
  mocks.refreshReindexTargets.mockReset();
  mocks.continueAsNew.mockReset();
  mocks.sleeps = [];
  mocks.progress = null;
});

describe('backfillTranscriptTranslationsWorkflow', () => {
  test('translates and reindexes each listed upload, then refreshes', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(3));

    const result = await backfillTranscriptTranslationsWorkflow({});

    expect(mocks.translateTranscript.mock.calls.map((c) => c[0])).toEqual(
      ids(3),
    );
    expect(mocks.indexDocument.mock.calls).toEqual(
      ids(3).map((id) => ['media', id, { refresh: false }]),
    );
    expect(mocks.refreshReindexTargets).toHaveBeenCalledWith('media');
    expect(result).toEqual({
      processed: 3,
      translated: 3,
      skipped: 0,
      failed: 0,
    });
  });

  test('pages with a keyset cursor until a short page', async () => {
    mocks.listUploadsNeedingTranslation
      .mockResolvedValueOnce(ids(2))
      .mockResolvedValueOnce(ids(1, 2));

    await backfillTranscriptTranslationsWorkflow({ pageSize: 2 });

    expect(mocks.listUploadsNeedingTranslation.mock.calls).toEqual([
      [{ after: null, limit: 2 }],
      [{ after: 'id-001', limit: 2 }],
    ]);
  });

  test('does not reindex an upload the activity skipped', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(2));
    mocks.translateTranscript
      .mockResolvedValueOnce({ translated: 0, skipped: 'existing' })
      .mockResolvedValueOnce({ translated: 4 });

    const result = await backfillTranscriptTranslationsWorkflow({});

    expect(mocks.indexDocument.mock.calls.map((c) => c[1])).toEqual(['id-001']);
    expect(result).toMatchObject({ translated: 1, skipped: 1 });
  });

  test('skips an upload deleted since it was listed', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(2));
    mocks.isUploadLive.mockImplementation(
      async (id: string) => id !== 'id-000',
    );

    const result = await backfillTranscriptTranslationsWorkflow({});

    expect(mocks.translateTranscript.mock.calls.map((c) => c[0])).toEqual([
      'id-001',
    ]);
    expect(result).toMatchObject({ translated: 1, skipped: 1 });
  });

  test('does not reindex an upload deleted while it was translated', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(1));
    mocks.isUploadLive.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const result = await backfillTranscriptTranslationsWorkflow({});

    expect(mocks.translateTranscript).toHaveBeenCalledTimes(1);
    expect(mocks.indexDocument).not.toHaveBeenCalled();
    expect(result).toMatchObject({ translated: 0, skipped: 1 });
  });

  test('counts a failed upload and keeps going', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(3));
    mocks.translateTranscript
      .mockResolvedValueOnce({ translated: 2 })
      .mockRejectedValueOnce(new Error('Flex gave up'))
      .mockResolvedValueOnce({ translated: 2 });

    const result = await backfillTranscriptTranslationsWorkflow({});

    expect(result).toEqual({
      processed: 3,
      translated: 2,
      skipped: 0,
      failed: 1,
    });
    expect(mocks.progress?.()).toMatchObject({ failed: 1, total: 100 });
  });

  test('rethrows cancellation instead of counting it as a failure', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(1));
    const cancelled = new Error('cancelled');
    cancelled.name = 'CancelledFailure';
    mocks.translateTranscript.mockRejectedValueOnce(cancelled);

    await expect(backfillTranscriptTranslationsWorkflow({})).rejects.toBe(
      cancelled,
    );
  });

  test('runs at most `concurrency` uploads at once', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(5));
    let running = 0;
    let peak = 0;
    mocks.translateTranscript.mockImplementation(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await Promise.resolve();
      running -= 1;
      return { translated: 1 };
    });

    await backfillTranscriptTranslationsWorkflow({});

    expect(peak).toBe(2);
  });

  test('refills a slot while another upload is still running', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(4));
    let releaseSlow = () => {};
    const started: string[] = [];
    mocks.translateTranscript.mockImplementation(async (id: string) => {
      started.push(id);
      if (id === 'id-000') {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
      }
      return { translated: 1 };
    });

    const run = backfillTranscriptTranslationsWorkflow({});
    await vi.waitFor(() => expect(started).toHaveLength(4));
    releaseSlow();

    expect((await run).translated).toBe(4);
  });

  test('treats a concurrency below one as one', async () => {
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(2));

    const result = await backfillTranscriptTranslationsWorkflow({
      concurrency: 0,
    });

    expect(result.processed).toBe(2);
  });

  test('pauses while OpenSearch disk usage is at or above the limit', async () => {
    mocks.getSearchDiskUsedPercent
      .mockResolvedValueOnce(85)
      .mockResolvedValueOnce(80)
      .mockResolvedValueOnce(79);
    mocks.listUploadsNeedingTranslation.mockResolvedValueOnce(ids(1));

    const result = await backfillTranscriptTranslationsWorkflow({});

    expect(mocks.sleeps).toEqual(['5 minutes', '5 minutes']);
    expect(result.translated).toBe(1);
  });

  test('continues as new with its cursor and totals', async () => {
    mocks.listUploadsNeedingTranslation.mockImplementation(
      async ({ after }: { after: string | null }) => {
        const start = after ? Number(after.slice(3)) + 1 : 0;
        return ids(2, start);
      },
    );
    mocks.continueAsNew.mockRejectedValue(new Error('continued'));

    await expect(
      backfillTranscriptTranslationsWorkflow({ pageSize: 2, total: 40 }),
    ).rejects.toThrow('continued');

    expect(mocks.continueAsNew).toHaveBeenCalledWith({
      concurrency: 2,
      pageSize: 2,
      maxDiskPercent: 80,
      after: 'id-019',
      processed: 20,
      translated: 20,
      skipped: 0,
      failed: 0,
      total: 40,
    });
    expect(mocks.getBackfillTranscriptTranslationsCount).not.toHaveBeenCalled();
  });
});

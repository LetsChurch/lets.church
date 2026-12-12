import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  indexDocument: vi.fn(),
  translateUploadMetadata: vi.fn(),
  warn: vi.fn(),
  signal: null as null | (() => void),
  conditions: [] as Array<{ fn: () => boolean; resolve: () => void }>,
  cancels: 0,
  onCancel: null as null | (() => void),
}));

vi.mock('@temporalio/workflow', () => ({
  ActivityCancellationType: { WAIT_CANCELLATION_COMPLETED: 2 },
  proxyActivities: () => ({
    indexDocument: mocks.indexDocument,
    translateUploadMetadata: mocks.translateUploadMetadata,
  }),
  setHandler: (_signal: unknown, handler: () => void) => {
    mocks.signal = handler;
  },
  patched: () => true,
  condition: (fn: () => boolean) =>
    new Promise<void>((resolve) => {
      if (fn()) resolve();
      else mocks.conditions.push({ fn, resolve });
    }),
  CancellationScope: class {
    run<T>(fn: () => Promise<T>) {
      return fn();
    }
    cancel() {
      mocks.cancels += 1;
      mocks.onCancel?.();
    }
  },
  isCancellation: (error: unknown) =>
    error instanceof Error && error.name === 'CancelledFailure',
  log: { warn: mocks.warn },
}));

import { indexDocumentWorkflow } from './index-document';

// Deliver the reindex signal and wake any condition() now satisfied.
const sendSignal = () => {
  mocks.signal?.();
  mocks.conditions = mocks.conditions.filter((c) => {
    if (!c.fn()) return true;
    c.resolve();
    return false;
  });
};

const result = (translated: boolean) => ({
  translated,
  searchSummaryChanged: false,
  skipped: translated ? null : 'existing',
});

beforeEach(() => {
  mocks.indexDocument.mockReset().mockResolvedValue(undefined);
  mocks.translateUploadMetadata.mockReset().mockResolvedValue(result(false));
  mocks.warn.mockReset();
  mocks.signal = null;
  mocks.conditions = [];
  mocks.cancels = 0;
  mocks.onCancel = null;
});

describe('indexDocumentWorkflow', () => {
  test('indexes a media doc, then checks its translated metadata', async () => {
    await indexDocumentWorkflow('media', 'u1');

    expect(mocks.indexDocument.mock.calls).toEqual([['media', 'u1']]);
    expect(mocks.translateUploadMetadata.mock.calls).toEqual([['u1']]);
  });

  test('indexes again when the metadata was translated', async () => {
    mocks.translateUploadMetadata.mockResolvedValueOnce(result(true));

    await indexDocumentWorkflow('media', 'u1');

    expect(mocks.indexDocument).toHaveBeenCalledTimes(2);
    // The second check finds the fresh translation and stops.
    expect(mocks.translateUploadMetadata).toHaveBeenCalledTimes(2);
  });

  test('skips translation when turned off, and for other kinds', async () => {
    await indexDocumentWorkflow('media', 'u1', { translateMetadata: false });
    await indexDocumentWorkflow('channel', 'c1');

    expect(mocks.indexDocument).toHaveBeenCalledTimes(2);
    expect(mocks.translateUploadMetadata).not.toHaveBeenCalled();
  });

  test('logs a failed translation and keeps the indexed doc', async () => {
    mocks.translateUploadMetadata.mockRejectedValueOnce(new Error('flex 429'));

    await indexDocumentWorkflow('media', 'u1');

    expect(mocks.indexDocument).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledOnce();
  });

  test('an edit during translation cancels it and indexes the edit first', async () => {
    mocks.translateUploadMetadata.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          // The cancelled activity rejects with a cancellation.
          mocks.onCancel = () =>
            reject(Object.assign(new Error('x'), { name: 'CancelledFailure' }));
        }),
    );

    const run = indexDocumentWorkflow('media', 'u1');
    await vi.waitFor(() =>
      expect(mocks.translateUploadMetadata).toHaveBeenCalledTimes(1),
    );
    sendSignal();
    await run;

    expect(mocks.cancels).toBe(1);
    expect(mocks.indexDocument).toHaveBeenCalledTimes(2);
    expect(mocks.translateUploadMetadata).toHaveBeenCalledTimes(2);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  test('rethrows when the workflow is cancelled', async () => {
    const cancelled = Object.assign(new Error('x'), {
      name: 'CancelledFailure',
    });
    mocks.translateUploadMetadata.mockRejectedValueOnce(cancelled);

    await expect(indexDocumentWorkflow('media', 'u1')).rejects.toBe(cancelled);
  });
});

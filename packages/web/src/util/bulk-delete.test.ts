import { describe, expect, it } from 'vitest';

import { bulkDeleteMessage, summarizeBulkDelete } from './bulk-delete';

const ok = { status: 'fulfilled', value: {} } as const;
const fail = (reason: unknown) => ({ status: 'rejected', reason }) as const;

describe('summarizeBulkDelete', () => {
  it('splits started and failed deletes, keeping the first error', () => {
    expect(
      summarizeBulkDelete(
        ['a', 'b', 'c', 'd'],
        [ok, fail(new Error('Upload not found')), ok, fail('timeout')],
      ),
    ).toEqual({
      deletedIds: ['a', 'c'],
      failedIds: ['b', 'd'],
      firstError: 'Upload not found',
    });
  });

  it('reports no error when every delete started', () => {
    expect(summarizeBulkDelete(['a'], [ok])).toEqual({
      deletedIds: ['a'],
      failedIds: [],
      firstError: undefined,
    });
  });
});

describe('bulkDeleteMessage', () => {
  it('confirms when every delete started', () => {
    expect(
      bulkDeleteMessage({
        deletedIds: ['a', 'b'],
        failedIds: [],
        firstError: undefined,
      }),
    ).toEqual({ ok: true, message: 'Deleting 2 uploads.' });
    expect(
      bulkDeleteMessage({
        deletedIds: ['a'],
        failedIds: [],
        firstError: undefined,
      }),
    ).toEqual({ ok: true, message: 'Deleting 1 upload.' });
  });

  it('reports a partial failure with what went and what stayed', () => {
    expect(
      bulkDeleteMessage({
        deletedIds: ['a', 'b', 'c', 'd'],
        failedIds: ['e'],
        firstError: 'Upload not found',
      }),
    ).toEqual({
      ok: false,
      message:
        "Deleting 4 uploads, but couldn't delete 1 upload (still selected). Upload not found",
    });
  });

  it('reports a total failure', () => {
    expect(
      bulkDeleteMessage({
        deletedIds: [],
        failedIds: ['a', 'b'],
        firstError: 'Network error',
      }),
    ).toEqual({
      ok: false,
      message: "Couldn't delete 2 uploads. Network error",
    });
  });

  it('says nothing when nothing was attempted', () => {
    expect(
      bulkDeleteMessage({
        deletedIds: [],
        failedIds: [],
        firstError: undefined,
      }),
    ).toBeNull();
  });
});

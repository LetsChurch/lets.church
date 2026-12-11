import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getObject: vi.fn(),
  returning: vi.fn(),
  set: vi.fn(),
  rows: [] as Array<{ id: string; transcriptLanguage: string | null }>,
  indexDocument: vi.fn(),
}));

vi.mock('@letschurch/db', () => {
  const chain = {
    set: (values: unknown) => {
      mocks.set(values);
      return chain;
    },
    where: () => chain,
    returning: mocks.returning,
  };
  const select = {
    from: () => select,
    where: () => select,
    orderBy: () => select,
    limit: async () => mocks.rows,
  };
  return {
    db: { update: () => chain, select: () => select },
    UploadRecord: {},
  };
});
vi.mock('../../storage/locate', () => ({
  uploadRecordLocation: async () => ({
    public: { getObject: mocks.getObject },
  }),
}));
vi.mock('@temporalio/activity', () => ({ heartbeat: vi.fn() }));
vi.mock('./index-document', () => ({ indexDocument: mocks.indexDocument }));

import {
  backfillTranscriptLanguageBatch,
  backfillTranscriptLanguageForUpload,
} from './backfill-transcript-language';

const ID = '00000000-0000-4000-8000-000000000001';

function transcript(body: unknown) {
  return {
    Body: { transformToString: async () => JSON.stringify(body) },
  };
}

beforeEach(() => {
  mocks.getObject.mockReset();
  mocks.returning.mockReset().mockResolvedValue([{ id: ID }]);
  mocks.set.mockReset();
  mocks.indexDocument.mockReset().mockResolvedValue(undefined);
  mocks.rows = [];
});

describe('backfillTranscriptLanguageForUpload', () => {
  test("records the language from the upload's transcript.json", async () => {
    mocks.getObject.mockResolvedValue(
      transcript({ language: 'sv', segments: [] }),
    );

    await expect(backfillTranscriptLanguageForUpload(ID)).resolves.toBe('sv');
    expect(mocks.getObject).toHaveBeenCalledWith(`${ID}/transcript.json`);
    expect(mocks.set).toHaveBeenCalledWith({ transcriptLanguage: 'sv' });
  });

  test('returns null when a re-transcription recorded a language first', async () => {
    mocks.getObject.mockResolvedValue(transcript({ language: 'en' }));
    mocks.returning.mockResolvedValue([]);

    await expect(backfillTranscriptLanguageForUpload(ID)).resolves.toBeNull();
  });

  test('throws when transcript.json has no language', async () => {
    mocks.getObject.mockResolvedValue(transcript({ segments: [] }));

    await expect(backfillTranscriptLanguageForUpload(ID)).rejects.toThrow();
    expect(mocks.set).not.toHaveBeenCalled();
  });

  test('throws when transcript.json is missing', async () => {
    mocks.getObject.mockResolvedValue({ Body: undefined });

    await expect(backfillTranscriptLanguageForUpload(ID)).rejects.toThrow(
      'empty or missing',
    );
  });
});

describe('backfillTranscriptLanguageBatch', () => {
  const batch = { lo: '0', hi: null, after: null, batchSize: 3 };

  test('records missing languages and reindexes every upload', async () => {
    mocks.rows = [
      { id: 'a', transcriptLanguage: null },
      { id: 'b', transcriptLanguage: 'sv' },
    ];
    mocks.getObject.mockResolvedValue(transcript({ language: 'en' }));

    const result = await backfillTranscriptLanguageBatch(batch);

    // Only the upload without a language reads its transcript.json.
    expect(mocks.getObject).toHaveBeenCalledTimes(1);
    expect(mocks.getObject).toHaveBeenCalledWith('a/transcript.json');
    expect(mocks.indexDocument.mock.calls.map((c) => c[1])).toEqual(['a', 'b']);
    expect(result).toEqual({
      processed: 2,
      updated: 1,
      reindexed: 2,
      failed: 0,
      lastId: 'b',
      hasMore: false,
    });
  });

  test('counts a missing transcript.json as failed and moves on', async () => {
    mocks.rows = [
      { id: 'a', transcriptLanguage: null },
      { id: 'b', transcriptLanguage: 'en' },
      { id: 'c', transcriptLanguage: 'en' },
    ];
    mocks.getObject.mockResolvedValue({ Body: undefined });

    const result = await backfillTranscriptLanguageBatch(batch);

    expect(mocks.indexDocument.mock.calls.map((c) => c[1])).toEqual(['b', 'c']);
    expect(result).toMatchObject({
      processed: 3,
      updated: 0,
      reindexed: 2,
      failed: 1,
      lastId: 'c',
      hasMore: true,
    });
  });
});

import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const calls = { deleted: 0, inserted: 0 };
  let existing: Array<Record<string, unknown>> = [];
  const chain = () => {
    const c = {
      from: () => c,
      where: () => c,
      orderBy: async () => existing,
    };
    return c;
  };
  const tx = {
    select: () => chain(),
    delete: () => ({
      where: async () => {
        calls.deleted++;
      },
    }),
    insert: () => ({
      values: async () => {
        calls.inserted++;
      },
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
  return {
    calls,
    tx,
    setExisting: (rows: Array<Record<string, unknown>>) => {
      existing = rows;
    },
  };
});

vi.mock('@letschurch/db', () => ({
  db: {
    ...mocks.tx,
    transaction: async (fn: (tx: unknown) => unknown) => fn(mocks.tx),
  },
  embeddingOf: () => ({}),
  TranscriptParagraph: {},
  UploadRecord: {},
}));
vi.mock('../../util/db-retry', () => ({
  retrySerializable: (run: () => unknown) => run(),
}));
vi.mock('./annotation-lock', () => ({
  invalidateStudyGuide: vi.fn(async () => undefined),
  lockUploadAnnotations: vi.fn(async () => undefined),
}));

const { replaceTranscriptParagraphs } =
  await import('./store-transcript-paragraphs');

const paragraph = (speakerEmbedding: number[] | null) => ({
  uploadRecordId: 'upload-1',
  order: 0,
  start: 0,
  end: 1,
  speaker: 'SPEAKER_00',
  speakerEmbedding,
  text: 'In the beginning',
  words: [{ word: 'In', start: 0, end: 0.2 }],
});

beforeEach(() => {
  mocks.calls.deleted = 0;
  mocks.calls.inserted = 0;
});

describe('replaceTranscriptParagraphs', () => {
  test('treats a speaker vector read back from pgvector as unchanged', async () => {
    // The worker's transcript JSON writes 32-bit floats at full double
    // precision; pgvector prints the same floats in as few digits as
    // round-trip them. Both are the same vector.
    mocks.setExisting([paragraph([0.0064735413, -0.012718201])]);

    await expect(
      replaceTranscriptParagraphs(
        'upload-1',
        [paragraph([0.006473541259765625, -0.01271820068359375])],
        'en',
      ),
    ).resolves.toBe(false);
    expect(mocks.calls.deleted).toBe(0);
    expect(mocks.calls.inserted).toBe(0);
  });

  test('still sees a different speaker vector as a change', async () => {
    mocks.setExisting([paragraph([0.0064735413, -0.012718201])]);

    await expect(
      replaceTranscriptParagraphs(
        'upload-1',
        [paragraph([0.0064735413, 0.5])],
        'en',
      ),
    ).resolves.toBe(true);
    expect(mocks.calls.inserted).toBe(1);
  });
});

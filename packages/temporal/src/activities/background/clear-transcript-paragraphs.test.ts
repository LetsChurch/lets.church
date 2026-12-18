import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const calls = {
    deleted: [] as unknown[],
    inserted: 0,
    updates: [] as Array<Record<string, unknown>>,
  };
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
    delete: (table: unknown) => ({
      where: async () => {
        calls.deleted.push(table);
      },
    }),
    insert: () => ({
      values: async () => {
        calls.inserted++;
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          calls.updates.push(values);
        },
      }),
    }),
  };
  return {
    calls,
    setExisting: (rows: Array<Record<string, unknown>>) => {
      existing = rows;
    },
    tx,
    invalidateStudyGuide: vi.fn(async () => undefined),
    deleteKeys: vi.fn(async (_keys: string[]) => 0),
  };
});

vi.mock('@letschurch/db', () => ({
  db: {
    ...mocks.tx,
    transaction: async (fn: (tx: unknown) => unknown) => fn(mocks.tx),
  },
  embeddingOf: () => ({}),
  SpeakerAttribution: { table: 'speaker_attribution' },
  SpeakerTagRequest: { table: 'speaker_tag_request' },
  TranscriptParagraph: { table: 'transcript_paragraph' },
  UploadRecord: {},
}));
vi.mock('../../util/db-retry', () => ({
  retrySerializable: (run: () => unknown) => run(),
}));
vi.mock('./annotation-lock', () => ({
  invalidateStudyGuide: mocks.invalidateStudyGuide,
  lockUploadAnnotations: vi.fn(async () => undefined),
}));
vi.mock('../../storage/locate', () => ({
  uploadRecordLocation: async () => ({
    public: { deleteKeys: mocks.deleteKeys },
  }),
}));

const { default: clearTranscriptParagraphs } =
  await import('./clear-transcript-paragraphs');

beforeEach(() => {
  mocks.calls.deleted.length = 0;
  mocks.calls.inserted = 0;
  mocks.calls.updates.length = 0;
  mocks.invalidateStudyGuide.mockClear();
  mocks.deleteKeys.mockClear();
});

describe('clearTranscriptParagraphs', () => {
  test('drops a stale transcript and the summary built from it', async () => {
    mocks.setExisting([
      {
        order: 0,
        start: 0,
        end: 1,
        speaker: null,
        speakerEmbedding: null,
        text: 'old',
        words: [],
      },
    ]);

    await expect(clearTranscriptParagraphs('upload-1')).resolves.toEqual({
      changed: true,
    });

    expect(mocks.calls.deleted).toEqual([
      { table: 'transcript_paragraph' },
      { table: 'speaker_attribution' },
    ]);
    expect(mocks.calls.inserted).toBe(0);
    expect(mocks.calls.updates).toContainEqual(
      expect.objectContaining({
        summary: null,
        summaryEmbedding: null,
        // Mid JSONB → pgvector move: the legacy copy goes too.
        legacySummaryEmbedding: null,
        legacySearchSummaryEmbedding: null,
      }),
    );
    expect(mocks.calls.updates).toContainEqual({ transcriptLanguage: null });
    // Pending tag requests for the old labels can't be approved any more.
    expect(mocks.calls.updates).toContainEqual({
      status: 'CANCELLED',
      respondedAt: expect.any(Date),
    });
    expect(mocks.invalidateStudyGuide).toHaveBeenCalled();
    // The worker's files go too, or a paragraph rebuild restores them.
    expect(mocks.deleteKeys).toHaveBeenCalledWith([
      'upload-1/transcript.json',
      'upload-1/transcript.vtt',
      'upload-1/transcript.txt',
    ]);
  });

  test('still resets a summary held without paragraphs', async () => {
    mocks.setExisting([]);

    await expect(clearTranscriptParagraphs('upload-1')).resolves.toEqual({
      changed: false,
    });

    // No paragraphs to delete, only the attributions.
    expect(mocks.calls.deleted).toEqual([{ table: 'speaker_attribution' }]);
    expect(mocks.calls.updates).toContainEqual(
      expect.objectContaining({ summary: null, summaryEmbedding: null }),
    );
    expect(mocks.invalidateStudyGuide).toHaveBeenCalled();
  });
});

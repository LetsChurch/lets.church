import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const calls = { deleted: 0, inserted: 0, values: [] as unknown[] };
  let existing: Array<Record<string, unknown>> = [];
  const chain = () => {
    const c = {
      from: () => c,
      // Awaited as is for the upload, or ordered for its paragraphs.
      where: () => Object.assign(Promise.resolve([]), c),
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
      values: (rows: unknown) => {
        calls.inserted++;
        calls.values.push(rows);
        return { returning: async () => [{ id: 'p-1', order: 0 }] };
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
  Annotation: {},
  SpeakerAttribution: {},
  SpeakerParagraphLabel: {},
  SpeakerTagRequest: {},
  StudyGuide: {},
  db: {
    ...mocks.tx,
    transaction: async (fn: (tx: unknown) => unknown) => fn(mocks.tx),
  },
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

const { carryParagraphLabels, replaceTranscriptParagraphs } =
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
  mocks.calls.values = [];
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
        { language: 'en', engine: 'whisper' },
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
        { language: 'en', engine: 'whisper' },
      ),
    ).resolves.toBe(true);
    expect(mocks.calls.inserted).toBe(1);
  });

  test.each([
    ['new', [], true],
    ['unchanged', [{ ...paragraph(null), id: 'p-1' }], false],
  ])(
    'stores what was said in Greek with a paragraph that is %s',
    async (_, existing, changed) => {
      mocks.setExisting(existing);
      const mark = {
        startWord: 0,
        endWord: 1,
        rawSpan: 'Logos',
        metadata: { language: 'el' as const, text: 'λόγος', words: [] },
      };
      await expect(
        replaceTranscriptParagraphs(
          'upload-1',
          [paragraph(null)],
          { language: 'en', engine: 'cohere-transcribe-2.0' },
          { originals: new Map([[0, [mark]]]) },
        ),
      ).resolves.toBe(changed);
      expect(mocks.calls.values.at(-1)).toEqual([
        expect.objectContaining({
          ...mark,
          paragraphId: 'p-1',
          kind: 'ORIGINAL',
        }),
      ]);
    },
  );
});

describe('carryParagraphLabels', () => {
  const words = [{ word: 'Yes', start: 1, end: 2 }];
  const carried = (
    from: { speaker: string; labelSpeaker?: string },
    speaker: string,
  ) =>
    carryParagraphLabels(
      [{ start: 0, end: 5, label: { label: 'row' }, ...from }],
      [{ speaker, words }],
    ).get(0)?.label;

  test.each([
    ['set since the speakers were copied', 'SPEAKER_00', 'row'],
    ['copied as the speaker', 'guest', 'row'],
    ['changed since the speakers were copied', 'SPEAKER_01', 'row'],
  ])('a label %s', (_, speaker, expected) => {
    expect(
      carried({ speaker: 'SPEAKER_00', labelSpeaker: 'guest' }, speaker),
    ).toBe(expected);
  });

  test('the label that most words had, from any paragraph', () => {
    const said = (n: number, start: number) =>
      Array.from({ length: n }, (_, i) => ({
        word: 'a',
        start: start + i,
        end: start + i + 1,
      }));
    const at = (start: number, end: number, label: string | null) => ({
      start,
      end,
      speaker: 'S',
      label: label ? { label } : null,
    });
    expect(
      carryParagraphLabels(
        [at(0, 14.5, 'Bob'), at(15, 29.5, 'Bob'), at(30, 50, null)],
        [{ speaker: 'S', words: said(50, 0) }],
      ).get(0),
    ).toEqual({ label: 'Bob' });
  });

  test("not one of someone else's paragraph", () => {
    expect(carried({ speaker: 'SPEAKER_00' }, 'SPEAKER_02')).toBeUndefined();
  });
});

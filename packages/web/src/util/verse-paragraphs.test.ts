import { expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => [
  {
    uploadRecordId: 'upload',
    start: 1,
    end: 2,
    text: 'John 3:16 <img src=x>',
    metadata: { book: 'John', chapter: 3, verse: 16 },
  },
]);
vi.mock('@letschurch/db', () => ({
  Annotation: {},
  TranscriptParagraph: {},
  db: {
    select: () => ({
      from: () => ({ innerJoin: () => ({ where: async () => rows }) }),
    }),
  },
}));
vi.mock('drizzle-orm', () => ({ and: vi.fn(), eq: vi.fn(), inArray: vi.fn() }));
vi.mock('@/util/bible-annotations', () => ({
  annotationCoversVerse: () => true,
}));

import { getVerseParagraphsByUpload } from './verse-paragraphs';

it('escapes the text, which the search page renders as HTML', async () => {
  const found = await getVerseParagraphsByUpload(['upload'], ['John.3.16']);
  expect(found.get('upload')).toEqual([
    { start: 1000, end: 2000, text: 'John 3:16 &lt;img src=x&gt;' },
  ]);
});

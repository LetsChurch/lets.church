import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TranscriptParagraph } from '@/components/transcript-paragraphs';

import {
  $searchResults,
  performSearch,
  resetSearch,
} from './transcript-search';

vi.mock('@/components/ui', () => ({ notifications: { show: vi.fn() } }));

const paragraph = (
  text: string,
  order: number,
  annotations: TranscriptParagraph['annotations'] = [],
): TranscriptParagraph => ({
  order,
  start: order,
  end: order + 1,
  speaker: null,
  speakerName: null,
  text,
  words: text.split(' ').map((word) => ({ word, start: order, end: order })),
  annotations,
});
const paragraphs = [
  paragraph('In John it says halagos there.', 0, [
    {
      kind: 'ORIGINAL',
      startWord: 4,
      endWord: 5,
      metadata: {
        language: 'el',
        text: 'ὁ λόγος',
        words: [
          {
            word: 'λόγος',
            lemma: 'λόγος',
            transliteration: 'logos',
            meaning: 'word',
            strongs: 'G3056',
          },
        ],
      },
    },
  ]),
  paragraph('John wrote his word down in 3:16.', 1),
  paragraph('Nothing to see.', 2),
  // Whisper's words are single characters.
  paragraph('我們 的 主 耶 穌, 基 督 就 是 道。', 3),
];
const search = async (query: string) => {
  await performSearch(query, paragraphs);
  return $searchResults.get().toSorted();
};

// The second run is a page left open across a deploy, whose FlexSearch file is
// gone: the search still has to find the same paragraphs.
describe.each([
  ['with FlexSearch', false],
  ['when FlexSearch fails to load', true],
])('performSearch %s', (_name, missing) => {
  beforeEach(() => {
    resetSearch();
    vi.doUnmock('flexsearch');
    if (missing) {
      vi.doMock('flexsearch', () => {
        throw new TypeError('Failed to fetch dynamically imported module');
      });
    }
  });

  it.each([
    ['logos', [0]],
    ['λογος', [0]],
    ['G3056', [0]],
    ['greek', [0]],
    ['halagos', [0]],
    ['word', [0, 1]],
    ['John logos', [0]],
    ['logos John', [0]],
    ['john - word', [0, 1]],
    ['wrote logos', []],
    ['3:16', [1]],
    ['noth', [2]],
    ['耶穌', [3]],
    ['主耶穌基督', [3]],
    ['耶穌 道', [3]],
    ['耶穌 word', []],
    ['聖靈', []],
    ['...', []],
    ['  ', []],
  ])('finds %s', async (query, expected) => {
    await expect(search(query)).resolves.toEqual(expected);
  });
});

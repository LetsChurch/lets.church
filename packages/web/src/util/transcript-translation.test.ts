import { expect, test } from 'vitest';

import { languageName, translateParagraph } from './transcript-translation';

const paragraph = {
  text: 'Vi läser Johannes 3:16 idag.',
  words: ['Vi', 'läser', 'Johannes', '3:16', 'idag.'].map((word, i) => ({
    word,
    start: i,
    end: i + 1,
  })),
};
const annotations = [
  {
    id: 'outline',
    kind: 'OUTLINE',
    startWord: null,
    endWord: null,
    metadata: { level: 1, title: 'Guds kärlek' },
  },
  {
    id: 'bible',
    kind: 'BIBLE',
    startWord: 2,
    endWord: 4,
    metadata: { book: 'John', chapter: 3, verse: 16 },
  },
  {
    id: 'keyword',
    kind: 'KEYWORD',
    startWord: 1,
    endWord: 2,
    metadata: {},
  },
];
const english = {
  text: 'Today we read John 3:16.',
  words: ['Today', 'we', 'read', 'John', '3:16.'].map((word, i) => ({
    word,
    start: i,
    end: i + 1,
  })),
  annotations: [
    {
      annotationId: 'outline',
      startWord: null,
      endWord: null,
      title: "God's love",
    },
    { annotationId: 'bible', startWord: 3, endWord: 5 },
  ],
};

test('without a translation the paragraph is unchanged', () => {
  expect(translateParagraph(paragraph, annotations, undefined)).toEqual({
    ...paragraph,
    annotations,
  });
});

test('moves annotations into the translation and drops an unplaced keyword', () => {
  const shown = translateParagraph(paragraph, annotations, english);
  expect(shown.text).toBe('Today we read John 3:16.');
  expect(shown.words).toBe(english.words);
  expect(shown.annotations).toEqual([
    { ...annotations[0], metadata: { level: 1, title: "God's love" } },
    { ...annotations[1], startWord: 3, endWord: 5 },
  ]);
});

test('keeps an unplaced Scripture reference without a range', () => {
  const shown = translateParagraph(paragraph, annotations, {
    ...english,
    annotations: [{ annotationId: 'bible', startWord: 4, endWord: 9 }],
  });
  expect(shown.annotations).toEqual([
    annotations[0],
    { ...annotations[1], startWord: null, endWord: null },
  ]);
});

test('finds an annotation re-inserted under a new id by its original range', () => {
  const shown = translateParagraph(
    paragraph,
    [{ ...annotations[1]!, id: 'bible-reinserted' }],
    {
      ...english,
      annotations: [
        {
          annotationId: 'bible',
          startWord: 3,
          endWord: 5,
          kind: 'BIBLE',
          sourceStartWord: 2,
          sourceEndWord: 4,
        },
      ],
    },
  );
  expect(shown.annotations).toEqual([
    { ...annotations[1], id: 'bible-reinserted', startWord: 3, endWord: 5 },
  ]);
});

test('languageName names a code in English, falling back to the code', () => {
  expect(languageName('sv')).toBe('Swedish');
  expect(languageName('not a code')).toBe('not a code');
});

import { describe, expect, test } from 'vitest';

import {
  buildTranslationChunks,
  languageName,
  parseTranslationChunk,
  type TranslationAnnotation,
  type TranslationParagraph,
} from './translate-transcript';

function paragraph(
  id: string,
  order: number,
  text: string,
  start: number,
  end: number,
): TranslationParagraph {
  return {
    id,
    order,
    start,
    end,
    text,
    words: text.split(' ').map((word) => ({ word })),
  };
}

const p1 = paragraph('p1', 0, 'Vi läser Johannes 3:16 idag.', 10, 14);
const p2 = paragraph('p2', 1, 'Nåd är en gåva.', 14, 16);

const annotations: TranslationAnnotation[] = [
  {
    id: 'bible-1',
    paragraphId: 'p1',
    kind: 'BIBLE',
    startWord: 2,
    endWord: 4,
    metadata: { book: 'John', chapter: 3, verse: 16 },
  },
  {
    id: 'outline-1',
    paragraphId: 'p2',
    kind: 'OUTLINE',
    startWord: null,
    endWord: null,
    metadata: { level: 1, title: 'Nåden' },
  },
  {
    id: 'keyword-1',
    paragraphId: 'p2',
    kind: 'KEYWORD',
    startWord: 0,
    endWord: 1,
    metadata: {},
  },
];

describe('buildTranslationChunks', () => {
  test('marks paragraphs, headings and inline annotations', () => {
    const [chunk, ...rest] = buildTranslationChunks([p1, p2], annotations);
    expect(rest).toHaveLength(0);
    expect(chunk?.body).toBe(
      [
        '[[1]]',
        'Vi läser [Johannes 3:16](#a1) idag.',
        '',
        '[[h1]] Nåden',
        '[[2]]',
        '[Nåd](#a2) är en gåva.',
      ].join('\n'),
    );
    expect(Object.fromEntries(chunk?.refs ?? [])).toEqual({
      a1: 'bible-1',
      h1: 'outline-1',
      a2: 'keyword-1',
    });
  });

  test('starts a new chunk past the word budget, numbering from 1 again', () => {
    const chunks = buildTranslationChunks([p1, p2], [], 5);
    expect(chunks.map((c) => c.paragraphs.map((p) => p.id))).toEqual([
      ['p1'],
      ['p2'],
    ]);
    expect(chunks[1]?.body.startsWith('[[1]]')).toBe(true);
  });

  test('keeps the first of two overlapping inline annotations', () => {
    const [chunk] = buildTranslationChunks(
      [p1],
      [
        {
          ...annotations[0]!,
          id: 'kw',
          kind: 'KEYWORD',
          startWord: 3,
          endWord: 4,
        },
        annotations[0]!,
      ],
    );
    expect(chunk?.body).toContain('[Johannes 3:16](#a');
    expect(chunk?.refs.size).toBe(1);
    expect([...(chunk?.refs.values() ?? [])]).toEqual(['bible-1']);
  });
});

describe('parseTranslationChunk', () => {
  const [chunk] = buildTranslationChunks([p1, p2], annotations);

  test('places words, timings and every annotation in the English', () => {
    const { translated, missing } = parseTranslationChunk(
      chunk!,
      [
        '[[1]]',
        'Today we read [John 3:16](#a1).',
        '',
        '[[h1]] Grace',
        '[[2]]',
        '[Grace](#a2) is a gift.',
      ].join('\n'),
    );
    expect(missing).toEqual([]);
    expect(translated[0]).toMatchObject({
      paragraphId: 'p1',
      text: 'Today we read John 3:16.',
      annotations: [
        {
          annotationId: 'bible-1',
          startWord: 3,
          endWord: 5,
          kind: 'BIBLE',
          sourceStartWord: 2,
          sourceEndWord: 4,
        },
      ],
    });
    expect(translated[0]?.words[0]?.start).toBe(10);
    expect(translated[0]?.words.at(-1)?.end).toBe(14);
    expect(translated[1]).toMatchObject({
      paragraphId: 'p2',
      text: 'Grace is a gift.',
      annotations: [
        { annotationId: 'keyword-1', startWord: 0, endWord: 1 },
        {
          annotationId: 'outline-1',
          startWord: null,
          endWord: null,
          title: 'Grace',
        },
      ],
    });
  });

  test('reports paragraphs the model dropped, and ignores unknown links', () => {
    const { translated, missing } = parseTranslationChunk(
      chunk!,
      '```\n[[1]]\nToday we read [John 3:16](#a9).\n```',
    );
    expect(translated).toHaveLength(1);
    expect(translated[0]?.annotations).toEqual([]);
    expect(missing.map((p) => p.id)).toEqual(['p2']);
  });

  test('reads a paragraph that starts on its marker line', () => {
    const { translated, missing } = parseTranslationChunk(
      chunk!,
      '[[1]] Today we read [John 3:16](#a1).\n[[2]] Grace is a gift.',
    );
    expect(missing).toEqual([]);
    expect(translated.map((t) => t.text)).toEqual([
      'Today we read John 3:16.',
      'Grace is a gift.',
    ]);
    expect(translated[0]?.annotations[0]).toMatchObject({
      startWord: 3,
      endWord: 5,
    });
  });
});

test('leaves paragraphs without words out of the chunks', () => {
  const empty = paragraph('p0', 0, '', 0, 1);
  empty.words = [];
  const [chunk] = buildTranslationChunks([empty, p1], []);
  expect(chunk?.paragraphs.map((p) => p.id)).toEqual(['p1']);
});

test('languageName names ISO codes in English', () => {
  expect(languageName('sv')).toBe('Swedish');
  expect(languageName('el')).toBe('Greek');
});

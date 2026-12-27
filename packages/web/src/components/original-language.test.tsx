import { parseOriginal } from '@letschurch/util/original-words';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';

import { $currentTime } from '@/stores/player';

import {
  type TranscriptAnnotation,
  TranscriptParagraphs,
} from './transcript-paragraphs';

vi.mock('@/components/ui', () => ({ notifications: { show: vi.fn() } }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

const greek = {
  language: 'el',
  text: 'καὶ θεὸς ἦν ὁ λόγος',
  words: [
    {
      word: 'καὶ',
      transliteration: 'kai',
      strongs: 'G2532',
      lemma: 'καί',
      meaning: 'and',
    },
  ],
};
const annotation = (
  kind: TranscriptAnnotation['kind'],
  startWord: number,
  endWord: number,
  metadata: TranscriptAnnotation['metadata'] = {},
) => ({ kind, startWord, endWord, metadata });

const render = (
  annotations: TranscriptAnnotation[],
  text = 'It says, “kai theos ain halagos,” and the Word was God.',
  highlightQuery?: string,
) =>
  renderToStaticMarkup(
    <TranscriptParagraphs
      linkPath="/media/x"
      highlightQuery={highlightQuery}
      paragraphs={[
        {
          order: 0,
          start: 0,
          end: 20,
          speaker: null,
          speakerName: null,
          text,
          words: text
            .split(' ')
            .map((word, i) => ({ word, start: i, end: i + 1 })),
          annotations,
        },
      ]}
    />,
  );
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('a passage in its original language', () => {
  test('shows in its own letters, inside the punctuation around it', () => {
    const html = render([annotation('ORIGINAL', 2, 6, greek)]);
    expect(textOf(html)).toContain(
      'It says, “καὶ θεὸς ἦν ὁ λόγος,” and the Word was God.',
    );
    expect(html).toContain('lang="el" dir="ltr"');
    expect(html).not.toContain('halagos');
  });

  test('is right to left in Hebrew', () => {
    expect(
      render([
        annotation('ORIGINAL', 2, 6, {
          language: 'he',
          text: 'יְהוָה אֶחָד',
          words: [],
        }),
      ]),
    ).toContain('lang="he" dir="rtl"');
  });

  test('is whole in a Bible quotation and with a keyword inside', () => {
    const passage = annotation('ORIGINAL', 2, 6, greek);
    for (const other of [
      annotation('KEYWORD', 5, 6),
      annotation('BIBLE', 4, 11, { book: 'John', chapter: 1, verse: 1 }),
    ]) {
      const text = textOf(render([other, passage]));
      expect(text.split('καὶ θεὸς ἦν ὁ λόγος')).toHaveLength(2);
      expect(text).toContain('and the Word was God.');
      expect(text).not.toContain('halagos');
    }
  });

  test('is found by the words as heard and by what they are', () => {
    const passage = annotation('ORIGINAL', 2, 6, greek);
    const isMarked = (query: string) =>
      /bg-orange[^>]*><span lang="el"/.test(
        render([passage], undefined, query),
      );
    expect(isMarked('theos')).toBe(true);
    expect(isMarked('Word')).toBe(false);
    // By what it is, too: the passage has only "kai" for its words here.
    expect(isMarked('καί')).toBe(true);
    expect(isMarked('G2532')).toBe(true);
    expect(isMarked('G2531')).toBe(false);
  });

  test('highlights the word being said, in one passage to hover', () => {
    const spoken = ['kai', 'theos', 'ēn', 'ho', 'logos'];
    const words = greek.text.split(' ').map((word, i) => ({
      ...greek.words[0],
      word,
      transliteration: spoken[i],
    }));
    const playing = (time: number) => {
      $currentTime.set(time);
      const html = render([annotation('ORIGINAL', 2, 6, { ...greek, words })]);
      $currentTime.set(0);
      expect(textOf(html)).toContain(greek.text);
      expect(html.split('decoration-dotted')).toHaveLength(2);
      return [...html.matchAll(/bg-brand\/20[^>]*>([^<]*)/g)].map((m) => m[1]);
    };
    // Heard as "kai theos ain halagos", a second each from 2.
    expect(playing(2.5)).toEqual(['καὶ']);
    expect(playing(3.5)).toEqual(['θεὸς']);
    expect(playing(5)).toEqual(['ὁ']);
    expect(playing(5.9)).toEqual(['λόγος']);
    expect(playing(7)).not.toContain('λόγος');
  });

  test("leaves the words when it can't be read", () => {
    expect(
      textOf(render([annotation('ORIGINAL', 2, 6, { language: 'xx' })])),
    ).toContain('kai theos ain halagos');
    expect(
      parseOriginal({ language: 'toString', text: 'x', words: [] }),
    ).toBeNull();
  });

  test('keeps every reference and whole keywords under the paragraph', () => {
    const john = (verse: number) => ({ book: 'John', chapter: 1, verse });
    const two = textOf(
      render(
        [
          annotation('ORIGINAL', 0, 4, greek),
          annotation('BIBLE', 0, 2, john(1)),
          annotation('BIBLE', 2, 4, john(2)),
        ],
        'en arche ain halagos',
      ),
    );
    expect(two).toContain('John 1:1');
    expect(two).toContain('John 1:2');
    expect(
      textOf(
        render(
          [annotation('ORIGINAL', 2, 4, greek), annotation('KEYWORD', 0, 3)],
          'doctrine of Shema Yisrael',
        ),
      ),
    ).toContain('doctrine of Shema');
  });
});

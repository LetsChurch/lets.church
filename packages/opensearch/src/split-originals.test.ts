import { expect, test } from 'vitest';

import {
  joinOriginals,
  originalsField,
  splitOriginals,
} from './original-words';

const text = 'He says, “halagos,” and halagos. Grace.';
const words = text.split(' ').map((word) => ({ word }));
const logos = {
  language: 'el',
  text: 'ὁ λόγος',
  words: [
    ['ὁ', 'ho', 'G3588'],
    ['λόγος', 'logos', 'G3056'],
  ].map(([word, transliteration, strongs]) => ({
    word,
    transliteration,
    strongs,
    lemma: word,
    meaning: '',
  })),
};
const said = (startWord: number, metadata: unknown = logos) => ({
  startWord,
  endWord: startWord + 1,
  metadata,
  words,
});

test('indexes a phrase by its words, in place of what was heard', () => {
  const parts = splitOriginals(text, [said(2)]) ?? [];
  expect(originalsField(parts).split(' ')).toEqual(
    expect.arrayContaining(['λογοσ', '=logos', 'G3056']),
  );
  expect(parts?.map((part) => part.text)).toEqual([
    'He says, “',
    'ὁ λόγος',
    ',” and halagos. Grace.',
  ]);
});

test('takes the right one of a phrase heard twice', () => {
  const parts = splitOriginals(text, [said(4)]);
  expect(parts?.map((part) => part.text)).toEqual([
    'He says, “halagos,” and ',
    'ὁ λόγος',
    '. Grace.',
  ]);
});

test('adds nothing without a phrase it can place', () => {
  expect(splitOriginals(text, [])).toBeNull();
  expect(splitOriginals(text, [said(2, {}), said(99)])).toBeNull();
  expect(splitOriginals('Other text.', [said(2)])).toBeNull();
});

test('shows the paragraph with it in its own letters', () => {
  expect(joinOriginals(splitOriginals(text, [said(2)]))).toBe(
    'He says, “ὁ λόγος,” and halagos. Grace.',
  );
  expect(joinOriginals(null)).toBeNull();
});

import { describe, expect, test } from 'vitest';

import { endsSentence } from './reword';
import { applyTouchUp, cutParagraphs } from './touch-up';

const timed = (text: string) =>
  text.split(' ').map((word, i) => ({ word, start: i, end: i + 1 }));
const apply = (from: string, to: string) => {
  const { words, matched } = applyTouchUp(timed(from), to);
  return { text: words.map((w) => w.word).join(' '), words, matched };
};

test.each([
  // Punctuation and capitals change.
  [
    "rebuked. I'm. In regular contact",
    "rebuked. I'm in regular contact",
    "rebuked. I'm in regular contact",
  ],
  ['if They do not we', 'if they do not, we', 'if they do not, we'],
  ['so he came He saw', 'So he came. He saw', 'So he came. He saw'],
  // Words don't.
  ['he he went', 'he went', 'he he went'],
  ['they was here', 'They were here.', 'They was here.'],
  ['we are free', "we're free.", 'we are free.'],
  ['were free', "we're free", 'were free'],
  ['its good', "It's good", 'its good'],
  // Citations are joined, never taken apart.
  ['Galatians 3 28 says', 'Galatians 3:28 says', 'Galatians 3:28 says'],
  ['Mark 3, 28.', 'Mark 3:28.', 'Mark 3:28.'],
  ['John 3 16-18 says', 'John 3:16-18 says', 'John 3:16-18 says'],
  ['John 3:16 says', 'John 3 16 says', 'John 3:16 says'],
  ['verses 3 to 5', 'verses 3:5', 'verses 3 to 5'],
  // Quotation marks and symbols are the transcript's.
  ['he said come', 'he said, "Come.', 'he said, Come.'],
  ['said "come" now', 'said, come, now', 'said, "come," now'],
  ['paid $5 now', 'Paid 5, now', 'Paid $5, now'],
  ['don’t go', "Don't go.", 'Don’t go.'],
  ['well - yes', 'Well, yes', 'Well, - yes'],
  // A dash between words becomes a comma.
  [
    'is God, the Father, who',
    'is God — the Father — who',
    'is God, the Father, who',
  ],
  [
    'He came. And so. We went',
    'He came — and so, we went',
    'He came, and so, we went',
  ],
  ['in 3 28 says', 'in 3:28 – says', 'in 3:28, says'],
  ['“I— well', '“I — well', '“I— well'],
  ['he asked why', 'He asked why ?', 'He asked why?'],
  ['about 50% maybe', 'about 50%, maybe', 'about 50%, maybe'],
  ['it is 100%. of', 'it is 100% of', 'it is 100% of'],
  ['the (few) who', 'the (few), who', 'the (few), who'],
  ['ក។ ខ គ។', 'ក ខ គ។', 'ក ខ គ។'],
  ["the disciples' boat", "the disciples', boat", "the disciples', boat"],
])('%s + %s', (from, to, expected) => {
  expect(apply(from, to).text).toBe(expected);
});

test.each([
  'It is 100%. Amen.',
  'about 50%, maybe',
  "the disciples'. Then",
  'the Jews’, and',
  "keep on goin'. Then",
  '(he said). Then (so.) And',
  'C++, and',
  'He said, "Come." She said "go", then',
  '“Why?” he asked... “I—” well - yes',
  'Mark 3:16-18, $5.50; J.C. Ryle [sic]: 9:30?!',
])('an unchanged passage stays as it was: %s', (text) => {
  expect(apply(text, text)).toMatchObject({ text, matched: 1 });
});

test('keeps timings, and a joined citation spans its words', () => {
  const { words } = apply('in Mark 3 28 today', 'In Mark 3:28 today.');
  expect(words).toEqual([
    { word: 'In', start: 0, end: 1 },
    { word: 'Mark', start: 1, end: 2 },
    { word: '3:28', start: 2, end: 4 },
    { word: 'today.', start: 4, end: 5 },
  ]);
});

test('reports how much of the passage the edit kept', () => {
  expect(apply('a b c d', 'A b c d.').matched).toBe(1);
  expect(apply('a b c d', 'A b').matched).toBe(0.5);
  expect(apply('a b c d', '')).toMatchObject({ text: 'a b c d', matched: 0 });
});

test('cuts paragraphs at sentence ends once they are long enough', () => {
  const long = `${'word '.repeat(45)}Dr. Sproul Jr. said so at 9 a.m. today.`;
  const cut = cutParagraphs(timed(`Short. ${long} Next one. End`));
  expect(cut.map((p) => p.map((w) => w.word).join(' '))).toEqual([
    `Short. ${long}`,
    'Next one. End',
  ]);
  const pronoun = `${'word '.repeat(45)}so am I.`;
  expect(cutParagraphs(timed(`${pronoun} Next`))).toHaveLength(2);
});

describe('other languages', () => {
  test('joins a French word Whisper cut at its apostrophe', () => {
    const { text, words, matched } = apply(
      "en mesure d 'apprendre une langue",
      "En mesure d'apprendre une langue.",
    );
    expect(text).toBe("En mesure d'apprendre une langue.");
    expect(words[2]).toEqual({ word: "d'apprendre", start: 2, end: 4 });
    expect(matched).toBe(1);
  });

  test.each([
    ['Hindi', 'वह आया फिर गया', 'वह आया। फिर गया।'],
    ['Arabic', 'ما هذا هذا ماء', 'ما هذا؟ هذا ماء.'],
    ['Amharic', 'ሰላም ነው እሺ', 'ሰላም ነው። እሺ።'],
  ])('uses the marks of %s', (_, before, after) => {
    expect(apply(before, after).text).toBe(after);
  });

  test('ends a paragraph at a danda', () => {
    const long = timed(`${'शब्द '.repeat(50)}अंत। नया`);
    expect(cutParagraphs(long).map((p) => p.length)).toEqual([51, 1]);
  });
});

// So paragraphs can end where the worker ends a sentence
// (services/transcribe/src/segmentation.py).
test.each([...'.?!…。？！｡।॥؟۔።፧։။។៕'])('%s ends a sentence', (mark) => {
  expect(endsSentence(`a${mark}`)).toBe(true);
});

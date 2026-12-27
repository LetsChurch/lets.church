import { describe, expect, test } from 'vitest';

import { correctMisheard, type Evidence, splitAnswer } from './misheard';

const timed = (text: string, from = 0) =>
  text
    .split(' ')
    .map((word, i) => ({ word, start: from + i, end: from + i + 1 }));
const correct = (
  text: string,
  heard: string,
  said: string,
  evidence: Evidence = null,
) =>
  correctMisheard(timed(text), [{ heard, said }], evidence)
    .words.map((w) => w.word)
    .join(' ');

test.each([
  ['Text.\n\nMISHEARD:\na b -> c\n- "d" → "e."', 'a b>c d>e'],
  ['Text.\nMISHEARD: none', ''],
  ['Text.\n\nMISHEARD:\nnone\nx -> y -> z\n -> q', ''],
  ['Text.', ''],
])('splits the answer: %j', (answer, expected) => {
  const { passage, misheard } = splitAnswer(answer);
  expect(passage.trim()).toBe('Text.');
  expect(misheard.map((m) => `${m.heard}>${m.said}`).join(' ')).toBe(expected);
});

test('splits off the original-language list, wherever it comes', () => {
  expect(
    splitAnswer('Text.\n\nMISHEARD:\na -> b\n\nORIGINAL:\nLogos -> λόγος'),
  ).toMatchObject({
    misheard: [{ heard: 'a', said: 'b' }],
    originals: expect.stringMatching(/^\n?Logos -> λόγος$/),
  });
  expect(splitAnswer('Text.\nORIGINAL:\nLogos -> λόγος')).toMatchObject({
    misheard: [],
    originals: expect.stringMatching(/^\n?Logos -> λόγος$/),
  });
});

describe('replaces the words', () => {
  test.each([
    [
      'of Ergen Canner, who',
      'Ergen Canner',
      'Ergun Caner',
      'of Ergun Caner, who',
    ],
    [
      'the "Turret and Fan" said',
      'Turret and Fan',
      'TurretinFan',
      'the "TurretinFan" said',
    ],
    // A capital that opens a sentence stays.
    ['Course of mine', 'course', 'courts', 'Courts of mine'],
    ['so. Course of', 'course', 'courts', 'so. Courts of'],
    ['the Course of', 'course', 'courts', 'the courts of'],
    // Every time it was said, and split words are joined.
    ['skäl och skäl.', 'skäl', 'stjäl', 'stjäl och stjäl.'],
    ['ska väl signa dig', 'väl signa', 'välsigna', 'ska välsigna dig'],
  ])('%s: %s -> %s', (text, heard, said, expected) => {
    expect(correct(text, heard, said)).toBe(expected);
  });

  test('over the time they were said', () => {
    const words = timed('in Aaron Canner today');
    const fix = (heard: string, said: string) =>
      correctMisheard(words, [{ heard, said }], null).words;
    expect(fix('Aaron Canner', 'Ergun Caner')).toEqual(
      timed('in Ergun Caner today'),
    );
    expect(fix('Canner', 'Can Ners')).toEqual([
      { word: 'in', start: 0, end: 1 },
      { word: 'Aaron', start: 1, end: 2 },
      { word: 'Can', start: 2, end: 2 + 3 / 7 },
      { word: 'Ners', start: 2 + 3 / 7, end: 3 },
      { word: 'today', start: 3, end: 4 },
    ]);
  });

  test('the longest correction first', () => {
    const fixes = [
      { heard: 'Renahan', said: 'Renihan' },
      { heard: 'Jim Renahan', said: 'Tim Renihan' },
    ];
    const { words, used } = correctMisheard(timed('Jim Renahan'), fixes, null);
    expect(words.map((w) => w.word)).toEqual(['Tim', 'Renihan']);
    expect([...used]).toEqual([fixes[1]]);
  });
});

test.each([
  ['sounds different', 'the covenant is', 'covenant', 'dispensation'],
  ['is only grammar', 'och det är', 'det', 'de'],
  ['changes a number', 'in verse 13 now', 'verse 13', 'verse 30'],
  ['only changes marks', 'the he goats', 'he goats', 'he-goats'],
  ['holds a sentence end', 'andra. Punkt nu', 'andra', 'Ande. Punkt'],
  [
    'crosses a sentence end',
    'with Ergen. Canner was',
    'Ergen Canner',
    'Ergun Caner',
  ],
  ["isn't in the passage", 'nothing here', 'Ergen Canner', 'Ergun Caner'],
  ['is part of a word', 'discourses here', 'course', 'courts'],
  // The search page shows paragraphs as HTML.
  ['has markup', 'by Ergen Canner', 'Ergen Canner', 'Ergun<img src=x>Caner'],
])('leaves alone what %s', (_, text, heard, said) => {
  expect(correct(text, heard, said)).toBe(text);
});

describe('with evidence to check', () => {
  const evidence = (program: string, other = '', at = 0) => ({
    program,
    otherWords: other ? timed(other, at) : [],
  });
  const text = 'he is an Armenian. Yes';
  const fix = (e: Evidence) => correct(text, 'Armenian', 'Arminian', e);
  const fixed = 'he is an Arminian. Yes';

  test('a name in the title is enough, an ordinary word there is not', () => {
    expect(fix(evidence('Is He an Arminian?'))).toBe(fixed);
    expect(
      correct(text, 'Armenian', '<b>Arminian</b>', evidence('<b>Arminian</b>')),
    ).toBe(text);
    expect(fix(evidence('Arminianism'))).toBe(text);
    expect(fix(evidence('Other'))).toBe(text);
    expect(
      correct(
        'are you ignorant',
        'ignorant',
        'arrogant',
        evidence('The Arrogant'),
      ),
    ).toBe('are you ignorant');
    expect(
      correct("Canner's book", "Canner's", "Caner's", evidence('Ergun Caner')),
    ).toBe("Caner's book");
  });

  test('another transcript has to have it, there, and not the old word', () => {
    expect(fix(evidence('', 'an Arminian', 2))).toBe(fixed);
    expect(fix(evidence('', 'an Arminian', 60))).toBe(text);
    expect(fix(evidence('', 'an Armenian', 2))).toBe(text);
    expect(fix(evidence('', 'Armenian or Arminian', 2))).toBe(text);
    expect(
      correct(
        'the stop track',
        'track',
        'track record',
        evidence('', 'track record'),
      ),
    ).toBe('the stop track record');
  });

  test("the title doesn't change a word that is also said rightly", () => {
    const grace = (text: string) =>
      correct(text, 'race', 'Grace', evidence('Amazing Grace', ''));
    expect(grace('Saved by race alone.')).toBe('Saved by Grace alone.');
    const both = 'Saved by race alone. Paul ran the race.';
    expect(grace(both)).toBe(both);
    const point = 'Race is not the point. Race is a sport.';
    expect(grace(point)).toBe(point);
    const mark = 'Karl Mark taught this. The Gospel of Mark says otherwise.';
    expect(
      correct(
        mark,
        'Mark',
        'Marx',
        evidence('Marx and the Gospel of Mark', ''),
      ),
    ).toBe(mark);
    // A name it doesn't know, each time.
    expect(
      correct(
        'Brenahan said so. Ask Brenahan.',
        'Brenahan',
        'Renahan',
        evidence('Jim Renahan', ''),
      ),
    ).toBe('Renahan said so. Ask Renahan.');
  });

  test('a word after others that are left out is no sentence start', () => {
    const [first, ...rest] = timed('logos Profitt Naham');
    const list = [{ heard: 'Profitt', said: 'prophet' }];
    const after = (previous?: typeof first) =>
      correctMisheard(rest, list, null, rest, previous).words[0]?.word;
    expect(after(first)).toBe('prophet');
    expect(after()).toBe('Prophet');
  });

  test('two answers for one word are none', () => {
    const { words } = correctMisheard(
      timed('sade Farol och Farol'),
      [
        { heard: 'Farol', said: 'Farao' },
        { heard: 'Farol', said: 'Faros' },
      ],
      null,
    );
    expect(words.map((w) => w.word).join(' ')).toBe('sade Farol och Farol');
  });

  test('each place is checked by itself', () => {
    const words = [...timed('of lambs'), ...timed('of lambs', 30)];
    const { words: out } = correctMisheard(
      words,
      [{ heard: 'lambs', said: 'rams' }],
      evidence('', 'of rams'),
    );
    expect(out.map((w) => w.word).join(' ')).toBe('of rams of lambs');
  });
});

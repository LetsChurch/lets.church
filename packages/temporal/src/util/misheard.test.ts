import { describe, expect, test } from 'vitest';

import {
  consonants,
  correctMisheard,
  type Evidence,
  splitAnswer,
} from './misheard';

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

test('hears the consonants', () => {
  for (const [a, b] of [
    ['Armenian', 'Arminian'],
    ['triscodecophobia', 'triskaidekaphobia'],
    ['circuit writer', 'circuit rider'],
    ['Philip', 'Filip'],
    ['knight', 'night'],
  ] as const) {
    expect(consonants(a)).toBe(consonants(b));
  }
  expect(consonants('covenant')).not.toBe(consonants('dispensation'));
});

describe('in English', () => {
  const evidence = (program: string) => ({ program });
  const fix = (text: string, heard: string, said: string, program = '') =>
    correct(text, heard, said, evidence(program));

  test.each([
    // Not a word, and sounds like the correction.
    ['a propitiary sacrifice', 'propitiary', 'propitiatory'],
    ['has triscodecophobia, so', 'triscodecophobia', 'triskaidekaphobia'],
    ['through Haggad the prophet', 'Haggad', 'Haggai'],
    // Two words that sound the same.
    ['he is an Armenian. Yes', 'Armenian', 'Arminian'],
    ['a flesh in the pan', 'flesh', 'flash'],
    // Completes a verse.
    [
      'philosophy and empty to seed according to',
      'empty to seed',
      'empty deceit',
    ],
    [
      'eyes from looking at worth of things',
      'worth of things',
      'worthless things',
    ],
    [
      'Christ came to save sinners, among whom I am for most.',
      'for most',
      'foremost',
    ],
  ])('%s: %s -> %s', (text, heard, said) => {
    expect(fix(text, heard, said)).toBe(text.replace(heard, said));
  });

  test.each([
    ['is another word', 'are you ignorant today', 'ignorant', 'arrogant'],
    ['is nonsense too', 'has mitotophobia', 'mitotophobia', 'nucleomitophobia'],
    [
      'sounds different',
      'like mud whompers full',
      'mud whompers',
      'wine bumpers',
    ],
    ['is a name', 'survive on Kraft macaroni', 'Kraft', 'craft'],
    [
      'completes a name cut short',
      'and Jack Poso has',
      'Jack Poso',
      'Jack Posobiec',
    ],
    [
      'is an English compound',
      'religious understructure',
      'understructure',
      'infrastructure',
    ],
    [
      'turns it around',
      'with my sexual morality',
      'sexual morality',
      'sexual immorality',
    ],
    ['is only grammar', 'the virgin sin', 'virgin sin', "virgin's sin"],
    // "Ray" is too short for the dictionary, and stays.
    [
      'is about other words',
      'with the Ray Comfort calls',
      'the Ray Comfort',
      'Ray Comfort',
    ],
  ])('leaves alone what %s', (_, text, heard, said) => {
    expect(fix(text, heard, said)).toBe(text);
  });

  test.each([
    // The verse has it, though the two share few letters.
    ['called the place of the school, which', 'school', 'skull'],
    ['Zechariah the son of Edo. And', 'Edo', 'Iddo'],
    // What preachers say, and not what was heard.
    ['not there for a fiery guard to', 'fiery guard', 'fiery dart'],
    ['out into the Gentile word and', 'Gentile word', 'Gentile world'],
    [
      'hold the West Venture Confession of Faith',
      'West Venture',
      'Westminster',
    ],
    ['Calvinism or Minyanism issue', 'Minyanism', 'Arminianism'],
  ])('goes by the words around it: %s: %s -> %s', (text, heard, said) => {
    expect(fix(text, heard, said)).toBe(text.replace(heard, said));
  });

  test.each([
    // Usual there as heard, too.
    ['the problem with being safe, you', 'safe', 'saved'],
    // As usual, but another word.
    ['of the whole church in his herd. He', 'herd', 'church'],
    // Usual anywhere.
    ['Paul dearly loved them and was', 'them', 'him'],
    ["so don't panic Justin when the", 'Justin', 'just'],
  ])(
    'leaves what the words around it settle nothing about: %s',
    (text, heard, said) => {
      expect(fix(text, heard, said)).toBe(text);
    },
  );

  test('a word that sounds the same is changed only if it is always wrong', () => {
    const text = 'I got to the part about weather. God rules the weather.';
    expect(fix(text, 'weather', 'whether')).toBe(text);
  });

  test("a guest's name doesn't replace the host's", () => {
    expect(
      fix(
        'Here is Pastor Mike Abendroth. We welcome Dr. Abendroth to the show.',
        'Abendroth',
        'Abner',
        'Abner Chou Interview',
      ),
    ).toBe('Here is Pastor Mike Abendroth. We welcome Dr. Abner to the show.');
    // A misspelling the sermons share.
    expect(fix('As Greg Bonson said', 'Bonson', 'Bahnsen')).toBe(
      'As Greg Bahnsen said',
    );
  });

  test('a verse decides for each place by itself', () => {
    expect(
      fix(
        'the prophet said, What prophet is it that we have kept his charge',
        'prophet',
        'profit',
      ),
    ).toBe('the prophet said, What profit is it that we have kept his charge');
  });

  test('a name in the title is enough, an ordinary word there is not', () => {
    const text = 'ask Walker about it';
    expect(fix(text, 'Walker', 'Waltke', 'With Bruce Waltke')).toBe(
      'ask Waltke about it',
    );
    expect(fix(text, 'Walker', 'Waltke', 'Waltkean')).toBe(text);
    expect(fix(text, 'Walker', '<b>Waltke</b>', '<b>Waltke</b>')).toBe(text);
    expect(
      fix('are you ignorant', 'ignorant', 'arrogant', 'The Arrogant'),
    ).toBe('are you ignorant');
    expect(fix("Canner's book", "Canner's", "Caner's", 'Ergun Caner')).toBe(
      "Caner's book",
    );
  });

  test("the title doesn't change a word that is also said rightly", () => {
    const grace = (text: string) =>
      correct(text, 'race', 'Grace', evidence('Amazing Grace'));
    expect(grace('Saved by race alone.')).toBe('Saved by Grace alone.');
    // Only where preachers say "grace".
    expect(grace('Saved by race alone. Paul ran the race.')).toBe(
      'Saved by Grace alone. Paul ran the race.',
    );
    const both = 'They race boats. Paul ran the race.';
    expect(grace(both)).toBe(both);
    const point = 'Race is not the point. Race is a sport.';
    expect(grace(point)).toBe(point);
    const mark = 'Karl Mark taught this. The Gospel of Mark says otherwise.';
    expect(
      correct(mark, 'Mark', 'Marx', evidence('Marx and the Gospel of Mark')),
    ).toBe(mark);
    // A name it doesn't know, each time.
    expect(
      correct(
        'Brenahan said so. Ask Brenahan.',
        'Brenahan',
        'Renahan',
        evidence('Jim Renahan'),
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
});

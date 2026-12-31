import { expect, test } from 'vitest';

import { paragraphsToVtt } from './captions-vtt';

test('cuts cues at sentence ends and paragraph breaks', () => {
  expect(
    paragraphsToVtt([
      {
        words: [
          { word: 'Hello', start: 0, end: 0.5 },
          { word: 'there.', start: 0.5, end: 1 },
          { word: 'Welcome', start: 1.2, end: 1.6 },
        ],
      },
      { words: [{ word: 'Amen.', start: 3661, end: 3662.25 }] },
    ]),
  ).toBe(
    [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.000',
      'Hello there.',
      '',
      '00:00:01.200 --> 00:00:01.600',
      'Welcome',
      '',
      '01:01:01.000 --> 01:01:02.250',
      'Amen.',
      '',
    ].join('\n'),
  );
});

test('caps long sentences and keeps "-->" out of cue text', () => {
  const words = Array.from({ length: 15 }, (_, i) => ({
    word: i === 0 ? '-->' : `w${i}`,
    start: i,
    end: i + 0.5,
  }));
  const cues = paragraphsToVtt([{ words }]).split('\n\n').slice(1);
  expect(cues).toHaveLength(2);
  expect(cues[0]).toContain('\n→ w1');
  expect(cues[1]).toBe('00:00:14.000 --> 00:00:14.500\nw14\n');
});

test('ends cues at Greek and CJK sentence marks', () => {
  const cues = paragraphsToVtt([
    {
      words: [
        { word: 'Τι', start: 0, end: 0.5 },
        { word: 'είναι;', start: 0.5, end: 1 },
        { word: '你好。', start: 1, end: 1.5 },
        { word: 'Amen', start: 2, end: 2.5 },
      ],
    },
  ])
    .split('\n\n')
    .slice(1)
    .map((cue) => cue.split('\n')[1]);
  expect(cues).toEqual(['Τι είναι;', '你好。', 'Amen']);
});

test('ends cues at the marks of Hindi and Urdu', () => {
  const words = ['वह', 'है।', 'ہے۔', 'Amen'].map((word, i) => ({
    word,
    start: i,
    end: i + 1,
  }));
  const cues = paragraphsToVtt([{ words }]).split('\n\n').slice(1);
  expect(cues.map((cue) => cue.split('\n')[1]?.trim())).toEqual([
    'वह है।',
    'ہے۔',
    'Amen',
  ]);
});

test('writes Chinese without spaces', () => {
  const words = ['神', '愛', '世人,', '甚至', 'Amen.'].map((word, i) => ({
    word,
    start: i,
    end: i + 1,
  }));
  expect(paragraphsToVtt([{ words }])).toContain('\n神愛世人, 甚至 Amen.\n');
});

test('escapes cue tag and entity characters', () => {
  const vtt = paragraphsToVtt([
    {
      words: [
        { word: 'Q&A:', start: 0, end: 0.5 },
        { word: '<3', start: 0.5, end: 1 },
        { word: '<v', start: 1, end: 1.5 },
        { word: 'x>', start: 1.5, end: 2 },
      ],
    },
  ]);
  expect(vtt.split('\n')[3]).toBe('Q&amp;A: &lt;3 &lt;v x&gt;');
});

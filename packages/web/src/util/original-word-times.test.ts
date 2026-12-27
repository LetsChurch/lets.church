import { expect, test } from 'vitest';

import { originalWordTimes } from './original-word-times';

/** Words of a second each. */
const heard = (text: string) =>
  text.split(' ').map((word, i) => ({ word, start: 10 + i, end: 11 + i }));
/** The second each word starts in. */
const secondsOf = (said: string, text: string) =>
  originalWordTimes(said.split(' '), heard(text)).map((at) =>
    Math.floor(at - 10),
  );

test.each([
  ['the same words', 'heis kurios', 'Heis kurios.', [0, 1]],
  ['one heard as two', 'heis theos', 'heis the off.', [0, 1]],
  ['two heard as one', 'ho logos sarx', 'halagos sarks', [0, 0, 1]],
  [
    'three heard as one',
    'ēn pros ton theon',
    'ain prastantheon,',
    [0, 1, 1, 1],
  ],
  ['another name read', 'shema yahweh echad', 'Shema Adonai Echad', [0, 1, 2]],
])('%s', (_, said, text, expected) => {
  expect(secondsOf(said, text)).toEqual(expected);
});

test('starts with the passage and never goes back', () => {
  for (const [said, text] of [
    ['en archē ēn ho logos', 'NRK ein halagos'],
    ['zzz ho logos', 'halagos'],
    ['ho logos', '...'],
    ['ho', 'a b c'],
    // The end wasn't heard.
    ['kai theos ēn ho logos', 'kai theos ain ho'],
    ['ho logos sarx', 'halagos'],
    ['en archē ēn ho logos', 'en arche en'],
  ] as const) {
    const times = originalWordTimes(said.split(' '), heard(text));
    expect(times).toHaveLength(said.split(' ').length);
    expect(times[0]).toBe(10);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  }
});

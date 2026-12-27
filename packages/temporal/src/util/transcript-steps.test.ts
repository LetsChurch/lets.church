import { describe, expect, test } from 'vitest';

import { splitWords, traceSteps } from './transcript-steps';

const trace = (...texts: string[]) => {
  const { paragraphs, counts } = traceSteps(
    texts.slice(0, -1).map(splitWords),
    (texts.at(-1) ?? '').split('|').map((text) => ({ text })),
  );
  return {
    counts,
    /** "from>to@step" after each changed word; "_" for a removal. */
    text: paragraphs.map((p) =>
      p.words
        .map((w) =>
          [
            w.text || '_',
            ...w.changes.map((c) => `{${c.from}>${c.to}@${c.step}}`),
          ].join(''),
        )
        .join(' '),
    ),
  };
};

describe('traceSteps', () => {
  test('shows each step by itself, and every step of one word', () => {
    expect(
      trace(
        "I'm. In Galatians 3 28 today",
        "I'm in Galatians 3 28 today",
        "I'm in Galatians 3:28 today",
        "I'm, in Galatians 3:28, today.",
      ),
    ).toEqual({
      text: [
        "I'm,{I'm.>I'm@0}{I'm>I'm,@2} in{In>in@0} Galatians 3:28,{3 28>3:28@1}{3:28>3:28,@2} today.{today>today.@2}",
      ],
      counts: [2, 1, 3],
    });
  });

  test('shows words replaced, removed and added', () => {
    expect(trace('so he red the the book', 'so he read the book now')).toEqual({
      text: ['so he _{red>@0} read{>read@0} the _{the>@0} book now{>now@0}'],
      counts: [3],
    });
  });

  test('keeps an earlier removal where it was', () => {
    expect(trace('a b c d', 'a c d', 'a c. d')).toEqual({
      text: ['a _{b>@0} c.{c>c.@1} d'],
      counts: [1, 1],
    });
  });

  test('puts changes in the paragraph of their words', () => {
    expect(trace('um one two three four um', 'One two.|Three four.')).toEqual({
      text: [
        '_{um>@0} One{one>One@0} two.{two>two.@0}',
        'Three{three>Three@0} four.{four>four.@0} _{um>@0}',
      ],
      counts: [6],
    });
  });

  test('one word that became two, and two that became one', () => {
    expect(trace('all-right then for ever', 'all right then forever')).toEqual({
      text: [
        'all{all-right>all right@0} right then forever{for ever>forever@0}',
      ],
      counts: [2],
    });
  });

  test('without earlier texts nothing has changed', () => {
    expect(trace('One two.')).toEqual({ text: ['One two.'], counts: [] });
    expect(trace('', 'One')).toEqual({ text: ['One{>One@0}'], counts: [1] });
  });

  test('every word of the final transcript is there once, in order', () => {
    const words = (seed: number) =>
      Array.from(
        { length: 300 },
        (_, i) =>
          ['the', 'Lord.', '3', '28', 'said,', '—', 'so'][
            (i * seed + (i % 5)) % 7
          ],
      ).join(' ');
    const final = words(3);
    const { paragraphs } = traceSteps(
      [splitWords(words(1)), splitWords(words(2))],
      [{ text: final.slice(0, 500) }, { text: final.slice(500) }],
    );
    expect(
      paragraphs.flatMap((p) => p.words.map((w) => w.text)).filter(Boolean),
    ).toEqual(splitWords(`${final.slice(0, 500)} ${final.slice(500)}`));
  });
});

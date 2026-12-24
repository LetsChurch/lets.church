import { describe, expect, test } from 'vitest';

import {
  buildSeriesSuggestionRequest,
  type CandidateSeries,
  passagesCited,
  pickSuggestedSeries,
  seriesTitleForPrompt,
} from './series-suggestion';

const upload = {
  date: '2026-12-13',
  title: 'The Great Contrast',
  description: null,
  passagesCited: ['Eph 2', 'Rom 3'],
  outline: ['Dead in sin', 'Alive in Christ'],
  transcriptOpening: 'Turn with me to Ephesians 2.',
};

const series = (id: string, title: string, count: number): CandidateSeries => ({
  id,
  title,
  uploadCount: count,
  recentUploads: Array.from({ length: count }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`,
    title: `Sermon ${i + 1}`,
    passagesCited: ['Eph 1', 'Eph 2', 'Col 1', 'Col 2', 'Rom 8'],
  })),
});

describe('seriesTitleForPrompt', () => {
  test('drops a trailing year or year range', () => {
    expect(seriesTitleForPrompt('Luke (2023–2026)')).toBe('Luke');
    expect(seriesTitleForPrompt('Systematic Theology (2023)')).toBe(
      'Systematic Theology',
    );
    expect(seriesTitleForPrompt('1 John (2016-2017)')).toBe('1 John');
    expect(seriesTitleForPrompt('Psalm 23 (part 2)')).toBe('Psalm 23 (part 2)');
  });
});

describe('passagesCited', () => {
  test('lists each chapter once, most cited first', () => {
    expect(
      passagesCited([
        { book: 'Rom', chapter: 3 },
        { book: 'Eph', chapter: 2 },
        { book: 'Eph', chapter: 2 },
        { book: 'Rom', chapter: 3 },
        { book: 'Eph', chapter: 2 },
        { book: 'Gen', chapter: 1 },
      ]),
    ).toEqual(['Eph 2', 'Rom 3', 'Gen 1']);
  });
});

describe('buildSeriesSuggestionRequest', () => {
  test('keys candidates in the order given, with a criterion each and none', () => {
    const { state, questions, keys } = buildSeriesSuggestionRequest(upload, [
      series('eph', 'Ephesians (2026)', 7),
      series('pray', 'Prayer', 2),
    ]);
    expect([...keys]).toEqual([
      ['s1', 'eph'],
      ['s2', 'pray'],
    ]);
    expect(Object.keys(questions.series!.criteria as object)).toEqual([
      's1',
      's2',
      'none',
    ]);
    expect(state.candidateSeries).toMatchObject({
      s1: { title: 'Ephesians', sermonsSoFar: 7 },
      s2: { title: 'Prayer', sermonsSoFar: 2 },
    });
  });

  test('sends only the latest five sermons, with four passages each', () => {
    const { state } = buildSeriesSuggestionRequest(upload, [
      series('eph', 'Ephesians', 7),
    ]);
    const s1 = (
      state.candidateSeries as Record<
        string,
        { recentSermons: { title: string; passagesCited: string[] }[] }
      >
    ).s1!;
    expect(s1.recentSermons.map((s) => s.title)).toEqual([
      'Sermon 3',
      'Sermon 4',
      'Sermon 5',
      'Sermon 6',
      'Sermon 7',
    ]);
    expect(s1.recentSermons[0]!.passagesCited).toHaveLength(4);
  });

  test('caps the number of candidates', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      series(`id${i}`, `Series ${i}`, 1),
    );
    expect(buildSeriesSuggestionRequest(upload, many).keys.size).toBe(25);
  });
});

describe('pickSuggestedSeries', () => {
  const keys = new Map([['s1', 'eph']]);

  test('returns a confident pick', () => {
    expect(
      pickSuggestedSeries(
        { choice: 's1', probabilities: { s1: 0.93, none: 0.07 } },
        keys,
      ),
    ).toEqual({ uploadListId: 'eph', probability: 0.93 });
  });

  test('ignores none, unknown keys and unsure picks', () => {
    expect(
      pickSuggestedSeries({ choice: 'none', probabilities: { none: 1 } }, keys),
    ).toBeNull();
    expect(
      pickSuggestedSeries({ choice: 's9', probabilities: { s9: 1 } }, keys),
    ).toBeNull();
    expect(
      pickSuggestedSeries(
        { choice: 's1', probabilities: { s1: 0.55, none: 0.45 } },
        keys,
      ),
    ).toBeNull();
  });
});

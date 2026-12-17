import { expect, it } from 'vitest';

import type { AnswerSource } from './answer-stream';
import { pickCitedSources } from './cited-sources';

const sources = ['a', 'b', 'c', 'd'].map(
  (id, i) => ({ id, startSeconds: i * 10 }) as AnswerSource,
);
const cited = (answer: string) =>
  pickCitedSources(answer, sources).map(({ id }) => id);

it('leaves out sources the answer never cites', () => {
  expect(cited('Grace is free [1]. It is a gift [3, 4][9].')).toEqual([
    'a',
    'c',
    'd',
  ]);
  expect(cited('I could not find that.')).toEqual([]);
});

it('matches moments cited by id', () => {
  expect(cited('He says so [upload:b@10] but not [upload:b@11].')).toEqual([
    'b',
  ]);
});

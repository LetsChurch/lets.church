import { expect, test } from 'vitest';

import {
  closeUp,
  findUnspaced,
  joinWords,
  wordsJoinWithoutSpace,
} from './word-spacing';

test.each([
  [['神', '愛', '世', '人。', '他們'], '神愛世人。他們'],
  [['当', '神', '恢复', '的时候,', '这', '些'], '当神恢复的时候, 这些'],
  [['神', 'の', '愛'], '神の愛'],
  [['พระเจ้า', 'ทรง', 'รัก'], 'พระเจ้า ทรง รัก'],
  [['第', '23', '節', 'Amen.', '主', '啊'], '第 23 節 Amen. 主啊'],
  [['For', 'God', 'so', 'loved'], 'For God so loved'],
  [['하나님이', '세상을'], '하나님이 세상을'],
  [[], ''],
])('joins words as they are written: %j', (words, text) => {
  expect(joinWords(words)).toBe(text);
});

test('line breaks stay', () => {
  expect(closeUp('神 愛\n\n世 人')).toBe('神愛\n\n世人');
});

test('a split hyphenated word joins', () => {
  expect(wordsJoinWithoutSpace('co', '-labor')).toBe(true);
  expect(wordsJoinWithoutSpace('主', '啊')).toBe(true);
  expect(wordsJoinWithoutSpace('the', '主')).toBe(false);
});

test('finds what is said across several words', () => {
  const words = ['我們', '主', '耶', '穌,', '基督。', 'Amen'].map((word) => ({
    word,
  }));
  expect(findUnspaced(words, '主耶穌')).toEqual([1, 2, 3]);
  expect(findUnspaced(words, '耶穌基督')).toEqual([2, 3, 4]);
  expect(findUnspaced(words, '們主')).toEqual([0, 1]);
  expect(findUnspaced(words, '聖靈')).toEqual([]);
  expect(findUnspaced(words, '。')).toBeNull();
  expect(findUnspaced(words, 'amen')).toBeNull();
  expect(findUnspaced(words, 'amen，')).toBeNull();
});

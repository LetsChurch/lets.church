import { describe, expect, it } from 'vitest';

import { buildKeywordIndex } from './keyword-index';

describe('buildKeywordIndex', () => {
  it('lists a keyword once whatever its number or case', () => {
    const words = ['False', "teacher's", 'teach;', 'a', 'false', 'teachers.'];
    const keyword = (startWord: number, endWord: number) => ({
      id: String(startWord),
      kind: 'KEYWORD',
      startWord,
      endWord,
      metadata: {},
    });
    const paragraph = {
      words: words.map((word) => ({ word, start: 0, end: 0 })),
      annotations: [keyword(0, 2), keyword(4, 6)],
    };
    expect(
      buildKeywordIndex([paragraph] as unknown as Parameters<
        typeof buildKeywordIndex
      >[0]),
    ).toEqual([{ key: 'false teacher', text: 'False teacher' }]);
  });

  it('leaves out a part of a passage in Greek or Hebrew', () => {
    const at = (kind: string, startWord: number, endWord: number) => ({
      kind,
      startWord,
      endWord,
      metadata: { language: 'el', text: 'καὶ θεὸς ἦν ὁ λόγος', words: [] },
    });
    const paragraph = {
      words: ['kai', 'theas', 'ein', 'halagas', 'grace'].map((word) => ({
        word,
        start: 0,
        end: 0,
      })),
      annotations: [
        at('ORIGINAL', 0, 4),
        at('KEYWORD', 3, 4),
        at('KEYWORD', 4, 5),
      ],
    };
    expect(
      buildKeywordIndex([paragraph] as unknown as Parameters<
        typeof buildKeywordIndex
      >[0]).map((k) => k.text),
    ).toEqual(['grace']);
  });
});

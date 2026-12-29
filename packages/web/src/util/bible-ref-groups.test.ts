import { describe, expect, it } from 'vitest';

import { countShown, findRepeats, groupBibleRefs } from './bible-ref-groups';
import { type BibleMetadata, formatBibleRef } from './bible-url';

function group(...metas: Array<BibleMetadata>) {
  return groupBibleRefs(metas.map((meta, i) => ({ key: String(i), meta }))).map(
    (runs) =>
      runs.map(({ meta, keys }) => [
        formatBibleRef(meta),
        keys.toSorted().join(''),
      ]),
  );
}

const tim = (verse?: number, endVerse?: number): BibleMetadata => ({
  book: '1Tim',
  chapter: 3,
  verse,
  endVerse,
});

describe('groupBibleRefs', () => {
  it('merges a chapter with its overlapping and adjacent verses', () => {
    expect(group(tim(), tim(4), tim(3, 5), tim(4, 5), tim(6, 7))).toEqual([
      [['1 Timothy 3:3-7', '01234']],
    ]);
  });

  it('keeps separate verses of a chapter as runs, in verse order', () => {
    expect(group(tim(8, 10), tim(4))).toEqual([
      [
        ['1 Timothy 3:4', '1'],
        ['1 Timothy 3:8-10', '0'],
      ],
    ]);
  });

  it('keeps chapters and books apart, in the order mentioned', () => {
    expect(
      group({ book: 'Titus', chapter: 1, verse: 6 }, tim(4), {
        book: '1Tim',
        chapter: 2,
        verse: 4,
      }),
    ).toEqual([
      [['Titus 1:6', '0']],
      [['1 Timothy 3:4', '1']],
      [['1 Timothy 2:4', '2']],
    ]);
  });

  it.each([
    ['before', [{ book: '1Tim' }, { book: 'Titus' }, tim(4)], '02', '1'],
    ['after', [tim(4), { book: '1Tim' }, { book: 'Titus' }], '01', '2'],
  ])('joins a book named %s a passage from it', (_, metas, timothy, titus) => {
    expect(group(...metas)).toEqual([
      [['1 Timothy 3:4', timothy]],
      [['Titus', titus]],
    ]);
  });

  it('keeps a range across chapters in its own group', () => {
    expect(
      group(
        tim(16),
        { ...tim(16, 2), endChapter: 4 },
        { ...tim(), endChapter: 4 },
      ),
    ).toEqual([
      [['1 Timothy 3:16', '0']],
      [['1 Timothy 3:16-4:2', '1']],
      [['1 Timothy 3-4', '2']],
    ]);
  });

  it('takes a range into a chapter with no end verse as its first verse', () => {
    expect(group({ ...tim(16), endChapter: 4 }, tim(16))).toEqual([
      [['1 Timothy 3:16', '01']],
    ]);
  });

  it('keeps a chapter or book mentioned alone', () => {
    expect(group(tim(), { book: 'Jude' })).toEqual([
      [['1 Timothy 3', '0']],
      [['Jude', '1']],
    ]);
  });
});

describe('findRepeats', () => {
  const phil = { book: 'Phil', chapter: 2, verse: 15 };
  const repeats = (...paragraphs: Array<Array<BibleMetadata> | 'section'>) =>
    findRepeats(
      paragraphs.map((metas) => ({
        startsSection: metas === 'section',
        groups: metas === 'section' ? [] : metas.map((meta) => [{ meta }]),
      })),
    );

  it('finds what the last references shown cover', () => {
    expect(
      repeats([tim(3, 7)], [tim(4)], [], [tim(6, 7)], [tim()], [tim(7, 8)]),
    ).toEqual([['new'], ['short'], [], ['short'], ['short'], ['new']]);
  });

  it('shows a reference again after a different one', () => {
    expect(repeats([tim(6)], [phil], [tim(6)])).toEqual([
      ['new'],
      ['new'],
      ['new'],
    ]);
  });

  it('shows a reference again in a new section', () => {
    expect(repeats([tim(6)], 'section', [tim(6)])).toEqual([
      ['new'],
      [],
      ['new'],
    ]);
  });

  it('judges each reference in a paragraph on its own', () => {
    expect(repeats([tim(6)], [tim(6), phil], [tim(6)])).toEqual([
      ['new'],
      ['named', 'new'],
      ['named'],
    ]);
  });

  it('takes a single-chapter book and its chapter as the same', () => {
    expect(repeats([{ book: 'Jude' }], [{ book: 'Jude', chapter: 1 }])).toEqual(
      [['new'], ['short']],
    );
  });

  it('names both books when a paragraph repeats two', () => {
    expect(repeats([tim(6)], [tim(6), phil], [tim(6), phil])).toEqual([
      ['new'],
      ['named', 'new'],
      ['named', 'named'],
    ]);
  });

  it('names the book after a repeat from another', () => {
    expect(repeats([tim(6)], [tim(6), phil], [tim(6)], [phil])).toEqual([
      ['new'],
      ['named', 'new'],
      ['named'],
      ['named'],
    ]);
  });

  it('looks inside a range across chapters', () => {
    const chapters = { ...tim(), endChapter: 4 };
    const verses = { ...tim(16, 2), endChapter: 4 };
    const four = (verse?: number) => ({ ...tim(verse), chapter: 4 });
    expect(repeats([chapters], [tim()], [four()], [chapters])).toEqual([
      ['new'],
      ['short'],
      ['short'],
      ['short'],
    ]);
    expect(repeats([verses], [four(1)], [tim(16)], [four(3)])).toEqual([
      ['new'],
      ['short'],
      ['short'],
      ['new'],
    ]);
    expect(repeats([chapters], [four(1)])).toEqual([['new'], ['new']]);
  });

  it('names the book when the pills above are for more than one', () => {
    expect(repeats([tim(6), phil], [tim(6)], [phil])).toEqual([
      ['new', 'new'],
      ['named'],
      ['named'],
    ]);
  });

  it('shows a verse after only its chapter, and an unlike range', () => {
    expect(
      repeats([tim()], [tim(4)], [{ ...tim(4, 2), endChapter: 4 }]),
    ).toEqual([['new'], ['new'], ['new']]);
  });
});

describe('countShown', () => {
  it.each([
    ['one', ['1 Timothy 3:4'], 1],
    ['four', ['Hebrews 12:1', '3', '5', '8'], 4],
    ['three of five', ['1 Thessalonians 5:1', '3', '5', '8', '10'], 3],
    ['fewer than four long ones', ['1 Thessalonians 5:12-13', '15', '18'], 1],
    [
      'fewer long ones',
      ['Psalm 119:105-106', '110-112', '130-132', '140-142'],
      2,
    ],
    ['one that is long by itself', ['A very long name of a book 10:12-13'], 1],
  ])('shows %s', (_, texts, shown) => {
    expect(countShown(texts)).toBe(shown);
  });
});

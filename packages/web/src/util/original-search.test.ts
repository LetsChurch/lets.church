import {
  type OriginalPassage,
  searchTerms,
} from '@letschurch/util/original-words';
import { describe, expect, it } from 'vitest';

import { isTypedAs, searchable, searchExample } from './original-search';

const passage = (
  language: OriginalPassage['language'],
  ...[word, lemma, transliteration, meaning, strongs]: [
    string,
    string,
    string,
    string,
    string | null,
  ]
) =>
  searchable({
    language,
    text: word,
    words: [{ word, lemma, transliteration, meaning, strongs }],
  });

const logou = passage('el', 'λόγου', 'λόγος', 'logou', 'of word', 'G3056');
const kurios = passage('el', 'κύριος', 'κύριος', 'kurios', 'lord', 'G2962');
const splanchna = passage(
  'el',
  'σπλάγχνα',
  'σπλάγχνον',
  'splagchna',
  'compassion',
  'G4698',
);
const sarx = passage('el', 'σάρξ', 'σάρξ', 'sarx', 'flesh', 'G4561');
const theos = passage('el', 'θεός', 'θεός', 'theos', 'God', 'G2316');
const me = passage('el', 'μή', 'μή', 'mē', 'not', 'G3361');
const hesed = passage('he', 'חֶסֶד', 'חֶסֶד', 'chesed', 'kindness', 'H2617');
const shema = passage('he', 'שְׁמַע', 'שָׁמַע', 'shema', 'hear', 'H8085');
const eloheinu = passage(
  'he',
  'אֱלֹהֵינוּ',
  'אֱלֹהִים',
  'eloheinu',
  'God + our',
  'H430',
);
const yisrael = passage('he', 'יִשְׂרָאֵל', 'יִשְׂרָאֵל', 'yisrael', 'Israel', 'H3478');
const torah = passage('he', 'תּוֹרָה', 'תּוֹרָה', 'torah', 'instruction', 'H8451');
const yahweh = passage('he', 'יְהוָה', 'יהוה', 'yahweh', 'LORD', 'H3068');
const melekh = passage('he', 'מֶלֶךְ', 'מֶלֶךְ', 'melekh', 'king', 'H4428');
const abba = passage('arc', 'אַבָּא', 'אַבָּא', 'abba', 'father', 'G5');

describe('isTypedAs', () => {
  it.each([
    ['its own letters', logou, ['λόγου', 'λογου', 'ΛΟΓΟΥ', 'λογ']],
    ['the dictionary form', logou, ['λόγος', 'λογοσ', 'logos', 'Logos']],
    ['a transliteration', logou, ['logou', 'logu', 'logo']],
    ['upsilon as u or y', kurios, ['kurios', 'kyrios', 'Kyrios,']],
    ['xi as x or ks', sarx, ['sarx', 'sarks']],
    ['gamma as n or g', splanchna, ['splanchna', 'splagchna', 'splankna']],
    ['Hebrew without points', hesed, ['חסד', 'חֶסֶד', 'חס']],
    ['chet in each spelling', hesed, ['chesed', 'hesed', 'khesed', 'ḥesed']],
    ['a sheva or none', shema, ['shema', 'shma', "sh'ma", 'Sh’ma']],
    ['a Hebrew dictionary form', eloheinu, ['elohim', 'אלהים', 'eloheynu']],
    ['yod', yisrael, ['yisrael', 'israel', 'yisra’el']],
    ['a silent last letter', torah, ['torah', 'tora', 'Thorah']],
    ['the name of God', yahweh, ['YHWH', 'yhvh', 'Jehovah', 'Yahweh', 'יהוה']],
    ['a final form', melekh, ['מלך', 'מלכ', 'melek', 'melech']],
    ['the meaning', hesed, ['kindness', 'kind']],
    ['the Strong’s number', hesed, ['H2617', 'h2617', 'H02617']],
    ['the language', abba, ['Aramaic', 'aram']],
  ])('finds %s', (_, target, typed) => {
    expect(typed.filter((term) => !isTypedAs(target, term))).toEqual([]);
  });

  it.each([
    ['another Strong’s number', logou, ['G305', 'G30560', 'H3056', '3056']],
    ['common English', theos, ['the', 'he', 'a', 'th', 'of']],
    ['English that sounds like the start', torah, ['too', 'to', 'tour']],
    ['common English', me, ['me', 'not']],
    ['another word', hesed, ['shema', 'חן', 'greek', 'λόγος']],
    ['a verse number', logou, ['3:16', '2nd']],
  ])('leaves out %s', (_, target, typed) => {
    expect(typed.filter((term) => isTypedAs(target, term))).toEqual([]);
  });
});

it('splits a search into words', () => {
  expect(searchTerms('  John - logos  עַל־פְּנֵי ')).toEqual([
    'John',
    'logos',
    'עַל',
    'פְּנֵי',
  ]);
  expect(searchTerms('耶穌，恩典、logos')).toEqual(['耶穌', '恩典', 'logos']);
  expect(searchTerms(' ... ')).toEqual([]);
});

describe('searchExample', () => {
  const said = (
    language: OriginalPassage['language'],
    ...words: Array<[string, string, string, string, string | null]>
  ): OriginalPassage => ({
    language,
    text: words.map(([word]) => word).join(' '),
    words: words.map(([word, lemma, transliteration, meaning, strongs]) => ({
      word,
      lemma,
      transliteration,
      meaning,
      strongs,
    })),
  });
  const the = ['ὁ', 'ὁ', 'ho', 'the', 'G3588'] as const;
  const word = ['λόγου', 'λόγος', 'logou', 'of word', 'G3056'] as const;
  const flesh = ['σὰρξ', 'σάρξ', 'sarx', 'flesh', 'G4561'] as const;

  it('is the clear word said most, by its dictionary form', () => {
    expect(
      searchExample([
        said('el', [...the], [...flesh]),
        said('el', [...the], [...word]),
        said('el', [...the], [...word]),
      ]),
    ).toEqual({
      language: 'el',
      letters: 'λόγος',
      spelling: 'logos',
      meaning: 'word',
      strongs: 'G3056',
    });
  });

  it('is spelled the usual way when it was said in its dictionary form', () => {
    const talitha = [
      'טְלִיתָא',
      'טְלִיתָא',
      'talitha',
      'little girl',
      'G5008',
    ] as const;
    expect(searchExample([said('arc', [...talitha])])).toMatchObject({
      spelling: 'talitha',
      meaning: 'girl',
    });
  });

  it('is nothing without a clear word', () => {
    expect(searchExample([])).toBeNull();
    expect(
      searchExample([
        said('el', [...the]),
        said('el', ['Ἰσραήλ', 'Ἰσραήλ', 'israel', 'Israel', 'G2474']),
        said('he', ['לוֹ', 'ל', 'lo', 'to him', null]),
      ]),
    ).toBeNull();
  });
});

describe('a dictionary form of two words', () => {
  const passage: OriginalPassage = {
    language: 'he',
    text: 'קִרְיַת',
    words: [
      {
        word: 'קִרְיַת',
        transliteration: 'kiryat',
        lemma: 'קִרְיַת יְעָרִים',
        meaning: 'village of woods',
        strongs: 'H7157',
      },
    ],
  };

  it('is found by each of them, as the hint says', () => {
    const target = searchable(passage);
    const example = searchExample([passage]);
    expect(example?.letters).toBe('קִרְיַת יְעָרִים');
    for (const typed of [example?.letters, example?.spelling, 'yearim']) {
      for (const term of searchTerms(typed ?? '')) {
        expect(isTypedAs(target, term)).toBe(true);
      }
    }
  });
});

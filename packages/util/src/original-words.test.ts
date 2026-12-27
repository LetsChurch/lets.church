import { describe, expect, it } from 'vitest';

import {
  originalIndexKeys,
  originalQueryTerms,
  romanize,
  searchTerms,
  strongsOf,
} from './original-words';

const logou = originalIndexKeys('el', {
  word: 'λόγου',
  lemma: 'λόγος',
  transliteration: 'logou',
  meaning: 'of word',
  strongs: 'G3056',
});
const kurios = originalIndexKeys('el', {
  word: 'κύριος',
  lemma: 'κύριος',
  transliteration: 'kurios',
  meaning: 'lord',
  strongs: 'G2962',
});
const hesed = originalIndexKeys('he', {
  word: 'חֶסֶד',
  lemma: 'חֶסֶד',
  transliteration: 'chesed',
  meaning: 'kindness',
  strongs: 'H2617',
});
const yahweh = originalIndexKeys('he', {
  word: 'יְהוָה',
  lemma: 'יהוה',
  transliteration: 'yahweh',
  meaning: 'LORD',
  strongs: 'H3068',
});
const ruach = originalIndexKeys('he', {
  word: 'רוּחַ',
  lemma: 'רוּחַ',
  transliteration: 'ruach',
  meaning: 'spirit',
  strongs: 'H7307',
});
const mashiach = originalIndexKeys('he', {
  word: 'מָשִׁיחַ',
  lemma: 'מָשִׁיחַ',
  transliteration: 'mashiach',
  meaning: 'anointed',
  strongs: 'H4899',
});
const shema = originalIndexKeys('he', {
  word: 'שְׁמַע',
  lemma: 'שָׁמַע',
  transliteration: 'shema',
  meaning: 'hear',
  strongs: 'H8085',
});
// Read aloud as another word, or with a prefix.
const adonai = originalIndexKeys('he', {
  word: 'יְהוָה',
  lemma: 'יהוה',
  transliteration: 'adonai',
  meaning: 'LORD',
  strongs: 'H3068',
});
const beersheba = originalIndexKeys('he', {
  word: 'מִבְּאֵר',
  lemma: 'בְּאֵר שֶׁבַע',
  transliteration: 'mibeer',
  meaning: 'Beersheba',
  strongs: 'H884',
});
const jerusalem = originalIndexKeys('he', {
  word: 'יְרוּשָׁלִַם',
  lemma: 'יְרוּשָׁלִַם',
  transliteration: 'yerushalim',
  meaning: 'Jerusalem',
  strongs: 'H3389',
});
const finds = (keys: string[], query: string) =>
  originalQueryTerms(query).some(
    (term) =>
      term.isOriginal !== 'no' && term.keys.some((key) => keys.includes(key)),
  );

describe('a site search for an original-language word', () => {
  it.each([
    ['its letters, accented or not', logou, ['λόγου', 'λογου', 'ΛΟΓΟΥ']],
    ['its dictionary form', logou, ['λόγος', 'logos', 'Logos']],
    ['its Strong’s number', logou, ['G3056', 'g03056']],
    ['any usual spelling', kurios, ['kyrios', 'kurios', 'Kúrios']],
    ['any usual spelling', hesed, ['chesed', 'hesed', 'khesed', 'חסד']],
    ['any usual spelling', ruach, ['ruach', 'ruah', 'ruakh']],
    ['any usual spelling', mashiach, ['mashiach', 'mashiah']],
    ['any usual spelling', shema, ['shema', "sh'ma", 'shma']],
    ['a name of two words', beersheba, ['באר', 'שבע', 'sheva']],
    ['Jerusalem', jerusalem, ['Yerushalayim', 'yerushalaim']],
    ['the name of God', adonai, ['Adonai', 'Yahweh', 'YHWH', 'Jehovah']],
    ['the name of God', yahweh, ['YHWH', 'Yahweh', 'Jehovah', 'יהוה']],
  ])('finds it by %s', (_, keys, queries) => {
    expect(queries.filter((query) => !finds(keys, query))).toEqual([]);
  });

  it('needs the whole word, and more than its meaning', () => {
    const queries = ['log', 'logo', 'word', 'lord', '3056', 'greek', 'there'];
    expect(queries.filter((query) => finds(logou, query))).toEqual([]);
  });

  it('is surer of letters and numbers than of spellings', () => {
    expect(
      originalQueryTerms('en λόγος G3056 logos').map((t) => t.isOriginal),
    ).toEqual(['no', 'certain', 'certain', 'likely']);
  });

  it.each([
    ['ῥῆμα', 'rhēma'],
    ['ὁ', 'ho'],
    ['חׇכְמָה', 'chokhmah'],
    ['קׇרְבָּן', 'qorban'],
    ['עָוֺן', 'avon'],
    ['שָׁלוֹם', 'shalom'],
  ])('spells %s as %s', (word, spelling) => {
    expect(romanize(word)).toBe(spelling);
  });

  it('refuses a long made-up number quickly', () => {
    const start = performance.now();
    for (let i = 0; i < 100; i++) strongsOf(`g${'0'.repeat(5000)}x!x`);
    expect(performance.now() - start).toBeLessThan(500);
    expect(strongsOf('G000')).toBe('G0');
    expect(strongsOf('H0430')).toBe('H430');
  });

  it('splits words joined by a hyphen or a slash', () => {
    expect(searchTerms('ὁ-λόγος λόγος/word El-Shaddai G3056/G3057')).toEqual([
      'ὁ',
      'λόγος',
      'λόγος',
      'word',
      'El',
      'Shaddai',
      'G3056',
      'G3057',
    ]);
    expect(searchTerms('H3068,H3069 logos;agape 1,000')).toEqual([
      'H3068',
      'H3069',
      'logos',
      'agape',
      '1,000',
    ]);
    expect(searchTerms('John 1:1-14')).toEqual(['John', '1:1-14']);
  });

  it('tells a Strong’s number from other names', () => {
    const kinds = (query: string) =>
      originalQueryTerms(query).map((t) => t.isOriginal);
    expect(kinds('G20 summit')[0]).toBe('no');
    expect(kinds('H2O')).toEqual(['no']);
    expect(kinds('H1')).toEqual(['certain']);
    expect(kinds('H0001 father')[0]).toBe('certain');
    for (const query of [
      '"G3056"',
      '(G3056),',
      'Strong’s G3056',
      "Strong's number G3056?",
    ]) {
      expect(originalQueryTerms(query)).toMatchObject([
        { keys: ['G3056'], isOriginal: 'certain' },
      ]);
    }
    expect(kinds('(G20) summit')[0]).toBe('no');
    expect(kinds('strong G20 summit')).not.toContain('certain');
    expect(kinds('Strong’s G25 love')[0]).toBe('certain');
    expect(kinds('G26 G25')).toEqual(['certain', 'certain']);
    expect(originalQueryTerms('strong faith')).toHaveLength(2);
  });

  it('leaves out common English words and a long search’s end', () => {
    expect(originalQueryTerms('the and with')).toEqual([]);
    expect(originalQueryTerms('logos '.repeat(500))).toHaveLength(16);
  });
});

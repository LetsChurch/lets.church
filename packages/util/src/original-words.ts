// Ways to write Greek, Hebrew and Aramaic words, shared by the search on a
// transcript (in the browser), the media index and its queries.

export type OriginalLanguage = 'el' | 'he' | 'arc';

const GREEK_LETTERS: Record<string, string> = {
  α: 'a',
  β: 'b',
  γ: 'g',
  δ: 'd',
  ε: 'e',
  ζ: 'z',
  η: 'ē',
  θ: 'th',
  ι: 'i',
  κ: 'k',
  λ: 'l',
  μ: 'm',
  ν: 'n',
  ξ: 'x',
  ο: 'o',
  π: 'p',
  ρ: 'r',
  σ: 's',
  ς: 's',
  τ: 't',
  υ: 'y',
  φ: 'ph',
  χ: 'ch',
  ψ: 'ps',
  ω: 'ō',
};
const HEBREW_LETTERS: Record<string, string> = {
  א: '',
  ב: 'b',
  ג: 'g',
  ד: 'd',
  ה: 'h',
  ו: 'v',
  ז: 'z',
  ח: 'ch',
  ט: 't',
  י: 'y',
  כ: 'k',
  ל: 'l',
  מ: 'm',
  ם: 'm',
  נ: 'n',
  ן: 'n',
  ס: 's',
  ע: '',
  פ: 'p',
  צ: 'ts',
  ץ: 'ts',
  ק: 'q',
  ר: 'r',
  ש: 'sh',
  ת: 't',
  '\u05B0': 'e',
  '\u05B1': 'e',
  '\u05B2': 'a',
  '\u05B3': 'o',
  '\u05B4': 'i',
  '\u05B5': 'e',
  '\u05B6': 'e',
  '\u05B7': 'a',
  '\u05B8': 'a',
  '\u05B9': 'o',
  '\u05BB': 'u',
};

/**
 * A Greek or pointed Hebrew word in English letters. Only for dictionary forms:
 * the words of a passage have a transliteration. Pure, for the browser too.
 */
export function romanize(word: string): string {
  const letters = word
    .normalize('NFD')
    .toLowerCase()
    // The short "o" of "chokhmah", which has a sign of its own in some texts,
    // and the one of a vav that is a letter: "avon".
    .replace(/\u05C7/g, '\u05B3')
    .replace(/ו\u05BA/g, 'v\u05B9');
  const rough = /\p{Script=Greek}/u.test(word) && letters.includes('\u0314');
  const spelled = letters
    .replace(/γ(?=[γκξχ])/g, 'n')
    // Vav and yod that only write a vowel, and letters that a dot changes.
    .replace(/ו\u05BC/g, 'u')
    .replace(/(?<![\u05B0-\u05BB][\u05BC\u05C1\u05C2]*)ו\u05B9/g, 'o')
    .replace(
      /(?<=[\u05B5\u05B6][\u05BC\u05C1\u05C2]*)י(?![\u05B0-\u05BC])|(?<=[\u05B7\u05B8][\u05BC\u05C1\u05C2]*)י$/g,
      'i',
    )
    .replace(/(?<=\u05B4[\u05BC\u05C1\u05C2]*)י(?![\u05B0-\u05BC])/g, '')
    .replace(/(?<=\u05B8[\u05BC\u05C1\u05C2]*)י(?=ו$)/g, '')
    // A sheva is heard on the first letter, after another one or a long vowel,
    // and in a doubled letter, but not at the end: "almah", "shema", "barakh".
    .replace(
      /(?<!^u?[א-ת]|[\u05B0\u05B8\u05B9][\u05BC\u05C1\u05C2]*[א-ת])\u05B0(?!\u05BC)|\u05B0(?=[\u05BC\u05C1\u05C2]*$)/g,
      '',
    )
    // "ruach": the last vowel comes before its letter.
    .replace(/([חע]|ה(?=\u05B7\u05BC))\u05B7(\u05BC?)$/g, '\u05B7$1$2')
    .replace(/ש(?=[\u05B0-\u05BC]*\u05C2)/g, 's')
    .replace(/ב(?![\u05B0-\u05BB]*\u05BC)/g, 'v')
    .replace(/כ(?![\u05B0-\u05BB]*\u05BC)|ך/g, 'kh')
    .replace(/פ(?![\u05B0-\u05BB]*\u05BC)|ף/g, 'ph')
    .replace(/(?<=[αεοη][\u0300-\u0345]*)υ/g, 'u');
  return (
    (rough && !letters.startsWith('ρ') ? 'h' : '') +
    [...spelled]
      .map((c) => GREEK_LETTERS[c] ?? HEBREW_LETTERS[c] ?? c)
      .join('')
      .replace(/[^a-zēō]/g, '')
      // "rhēma", not "hrēma".
      .replace(/^r/, rough && letters.startsWith('ρ') ? 'rh' : 'r')
  );
}

const FINAL_FORMS: Record<string, string> = {
  ς: 'σ',
  ך: 'כ',
  ם: 'מ',
  ן: 'נ',
  ף: 'פ',
  ץ: 'צ',
};
/** Its letters alone: no accents, points, final forms or punctuation. */
export const lettersOf = (text: string) =>
  text
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, '')
    .replace(/[ςךםןףץ]/g, (letter) => FINAL_FORMS[letter] ?? letter);

// Spellings that differ from one book to the next, made the same.
const SAME_SOUNDS: Record<
  'greek' | 'hebrew',
  ReadonlyArray<readonly [RegExp, string]>
> = {
  greek: [
    [/th/g, 'θ'],
    [/ph/g, 'f'],
    [/[ck]h|[cq]/g, 'k'],
    [/x/g, 'ks'],
    // "splanchna" or "splagchna", "angelos" or "aggelos".
    [/g(?=[gk])/g, 'n'],
    // "hamartia" or "amartia".
    [/h/g, ''],
    [/y/g, 'u'],
    [/ou/g, 'u'],
  ],
  hebrew: [
    [/sh/g, 'ʃ'],
    [/t[sz]/g, 'z'],
    [/th/g, 't'],
    [/ph|f/g, 'p'],
    [/[bw]/g, 'v'],
    // "torah" or "tora", but not the end of "ruach".
    [/(?<![ck])h$/, ''],
    // "chesed", "hesed" or "khesed"; "melek" or "melech".
    [/[ck]h|[ckq]/g, 'h'],
    [/y/g, 'i'],
    [/ei/g, 'e'],
    // "shema" or "sh'ma".
    [/^([^aeiou])e/, '$1'],
  ],
};
export function soundsOf(spelling: string, language: OriginalLanguage): string {
  const rules = SAME_SOUNDS[language === 'el' ? 'greek' : 'hebrew'];
  return rules
    .reduce(
      (text, [pattern, sound]) => text.replace(pattern, sound),
      lettersOf(spelling),
    )
    .replace(/(.)\1+/g, '$1');
}

/**
 * "G3056" in any punctuation, but not "H2O". The number can't start with a zero
 * that `0*` takes too: many of them would take very long to refuse.
 */
export const strongsOf = (text: string) => {
  const [, letter, number] =
    /^[^\p{L}\p{N}]*([gh])0*([1-9]\d*|0)[a-np-z]?[^\p{L}\p{N}]*$/iu.exec(
      text,
    ) ?? [];
  return letter && number ? letter.toUpperCase() + number : null;
};

// Typed for the English around a passage, where they'd light up θεός and μή.
export const COMMON_ENGLISH = new Set(
  'the and for his her him our you your are was not but all with that this they their from into have out who whom me he'.split(
    ' ',
  ),
);

/** The words of a search, without the "Strong's" of "Strong's G3056". */
export function searchTerms(query: string): string[] {
  const terms = query
    // Also "El-Shaddai", "λόγος/word" and "H3068,H3069", but not "1:1-14".
    .split(
      /[\s\u05BE、，。！？；：]+|(?<=[\p{L}\p{M}\p{N}])[-‐-―/,;]+(?=\p{L})/u,
    )
    .filter((term) => /[\p{L}\p{N}]/u.test(term));
  return terms.some(strongsOf)
    ? terms.filter(
        (term) => !/^\P{L}*(strong['’]?s?|numbers?)\P{L}*$/iu.test(term),
      )
    : terms;
}

/** A word said in Greek, Hebrew or Aramaic, as an ORIGINAL annotation has it. */
export type OriginalWord = {
  word: string;
  transliteration: string;
  strongs: string | null;
  lemma: string;
  meaning: string;
};

/** The dictionary form, and the words of one that has two: "בֵּית לֶחֶם". */
export const lemmasOf = ({ lemma }: OriginalWord): string[] => [
  ...new Set([lemma, ...lemma.split(/[\s\u05BE]+/u)]),
];

/** Names that are spelled in ways the rules above don't cover, by number. */
const USUAL_SPELLINGS: Record<string, string[]> = {
  H3068: ['yahweh', 'yhwh', 'jehovah'],
  H3069: ['yahweh', 'yhwh', 'jehovah'],
  H3389: ['yerushalayim', 'yerushalaim'],
  H3390: ['yerushalayim', 'yerushalaim'],
};
export const usualSpellings = ({ strongs }: OriginalWord): string[] =>
  USUAL_SPELLINGS[strongsOf(strongs ?? '') ?? ''] ?? [];

/** The English spellings of a word: as it was said, and its dictionary form. */
export const spellingsOf = (w: OriginalWord): string[] =>
  [w.transliteration, ...lemmasOf(w).map(romanize), ...usualSpellings(w)].map(
    lettersOf,
  );

// Marks for the search keys, which are single words in one index field.
const SPELLED = '=';
const SOUNDS = { greek: '~g', hebrew: '~h' } as const;

/**
 * Hebrew spellings that a site search, which needs whole keys, would miss:
 * "ruah" for "ruach", and "shma" for "shema".
 */
const shorterSpellings = (spelling: string): string[] =>
  [
    spelling.replace(/ch$/, 'h'),
    spelling.replace(/^([^aeiou]{1,2})e/, '$1'),
  ].filter((s) => s !== spelling);

/** What the media index finds a word by. `originalQueryTerms` makes the same. */
export function originalIndexKeys(
  language: OriginalLanguage,
  word: OriginalWord,
): string[] {
  const usual = spellingsOf(word);
  const spellings =
    language === 'el' ? usual : [...usual, ...usual.flatMap(shorterSpellings)];
  const strongs = strongsOf(word.strongs ?? '');
  const mark = SOUNDS[language === 'el' ? 'greek' : 'hebrew'];
  return [
    ...new Set([
      ...[word.word, ...lemmasOf(word)].map(lettersOf).filter(Boolean),
      ...spellings.filter(Boolean).map((s) => SPELLED + s),
      ...spellings
        .map((s) => soundsOf(s, language))
        .filter((s) => s.length >= 3)
        .map((s) => mark + s),
      ...(strongs ? [strongs] : []),
    ]),
  ];
}

/** The most words of a search looked at: longer ones are sentences. */
const MAX_TERMS = 16;

export type OriginalQueryTerm = {
  term: string;
  /** Any of these is the word, as `originalIndexKeys` has it. */
  keys: string[];
  /**
   * How surely it's meant as one: 'certain' in its own letters or by Strong's
   * number, 'likely' for a spelling, and 'no' for a word too short or common to
   * look for alone ("en", "ho"), which only counts beside the others.
   */
  isOriginal: 'certain' | 'likely' | 'no';
};

/** The words of a site search, and what each would be in the original. */
export function originalQueryTerms(query: string): OriginalQueryTerm[] {
  const typed = searchTerms(query).slice(0, MAX_TERMS);
  const areNumbers =
    /(?<!\p{L})strong['’]?s(?!\p{L})/iu.test(query) || typed.every(strongsOf);
  return typed.flatMap((term): OriginalQueryTerm[] => {
    const strongs = strongsOf(term);
    if (strongs) {
      // "G20 summit" isn't about a Greek word.
      const isOther = !areNumbers && /^\P{L}*.\d{1,2}(?!\d)/iu.test(term);
      const isOriginal = isOther ? 'no' : 'certain';
      return [{ term, keys: [strongs], isOriginal }];
    }
    const letters = lettersOf(term);
    if (/[\p{Script=Greek}\p{Script=Hebrew}]/u.test(letters)) {
      return [{ term, keys: [letters], isOriginal: 'certain' }];
    }
    if (COMMON_ENGLISH.has(letters)) return [];
    if (/\p{N}/u.test(term) || !letters) {
      return [{ term, keys: [], isOriginal: 'no' }];
    }
    const sounds = (['el', 'he'] as const).flatMap((language) => {
      const heard = soundsOf(letters, language);
      // Shorter ones sound like too many English words: "there", "much".
      return heard.length >= 4
        ? [SOUNDS[language === 'el' ? 'greek' : 'hebrew'] + heard]
        : [];
    });
    return [
      {
        term,
        keys: [SPELLED + letters, ...sounds],
        isOriginal: letters.length >= 4 ? 'likely' : 'no',
      },
    ];
  });
}

/** The `metadata` of an ORIGINAL annotation (see the db schema). */
export type OriginalPassage = {
  language: OriginalLanguage;
  text: string;
  words: OriginalWord[];
};

const LANGUAGES: readonly string[] = [
  'el',
  'he',
  'arc',
] satisfies OriginalLanguage[];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Null unless it has everything the page shows. */
export function parseOriginal(metadata: unknown): OriginalPassage | null {
  if (!isObject(metadata)) return null;
  const { language, text, words } = metadata;
  if (
    typeof language !== 'string' ||
    !LANGUAGES.includes(language) ||
    typeof text !== 'string' ||
    !Array.isArray(words)
  ) {
    return null;
  }
  return {
    language: language as OriginalLanguage,
    text,
    words: words.filter(isObject).map((w) => ({
      word: String(w.word ?? ''),
      transliteration: String(w.transliteration ?? ''),
      strongs: typeof w.strongs === 'string' ? w.strongs : null,
      lemma: String(w.lemma ?? ''),
      meaning: String(w.meaning ?? ''),
    })),
  };
}

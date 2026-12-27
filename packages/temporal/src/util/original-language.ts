import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import {
  type OriginalLanguage,
  romanize,
} from '@letschurch/util/original-words';
import { diffChars } from 'diff';
import { z } from 'zod';

import type { Misheard } from './misheard';
import { endsSentence, type Word } from './reword';
import { readVerseTextTsv } from './scripture/verse-text';

// Greek, Hebrew and Aramaic said in an English transcript. The speech models
// spell it by ear ("hafayastu ionos ionas tutu" is ὁ θεὸς τοῦ αἰῶνος τούτου),
// and the touch-up model works out what it was from what the speaker is reading.
// It only counts when every word of it is one the Bible has and it sounds like
// what was heard. The transcript keeps the heard words; the page shows the
// original over them. Pure; touch-up-transcript.ts makes the calls.

const ORIGINAL_LANGUAGES = [
  'el',
  'he',
  'arc',
] as const satisfies OriginalLanguage[];

export const originalSchema = z.object({
  language: z.enum(ORIGINAL_LANGUAGES),
  /** In its own script. */
  text: z.string(),
  /** With what a search index would need: Strong's number and dictionary form. */
  words: z.array(
    z.object({
      word: z.string(),
      transliteration: z.string(),
      /** Null for the few words Strong's doesn't number. */
      strongs: z.string().nullable(),
      lemma: z.string(),
      meaning: z.string(),
    }),
  ),
});
export type Original = z.infer<typeof originalSchema>;
type OriginalWord = Original['words'][number];

/** A word that opens an original-language passage of `length` words. */
export type OriginalMark = Original & { length: number };
export type MarkedWord = Word & { original?: OriginalMark };

export const ORIGINALS_PROMPT = `After that list, write a line "ORIGINAL:" and under it each word or phrase the speaker says in Biblical Greek, Hebrew or Aramaic, one per line, in the order they come, as "heard -> original" with the original in its own letters, accented or pointed (Aramaic in Hebrew letters, not Syriac ones). The recognizer writes them as nonsense English or a rough spelling ("en arcane ho log us -> ἐν ἀρχῇ ὁ λόγος"; "burr a sheet -> בְּרֵאשִׁית"). Speakers mostly quote the Bible or name one word of it: use the passage they are discussing and the English they give for it to work out which words they said. Give the form that was said, not the dictionary form, and nothing they didn't say. Keep what was said in one go on one line, and copy "heard" exactly, every time it comes. List them when they are spelled right and when they are well known ("chesed -> חֶסֶד", "agape -> ἀγάπη"), and list Jesus' Aramaic ("talitha koum -> טְלִיתָא קוּם", "Eloi, Eloi, lama sabachthani -> אֱלָהִי אֱלָהִי לְמָא שְׁבַקְתַּנִי", but "Eli, Eli -> אֵלִי אֵלִי"). Never list the English translation of a phrase ("Hear, O Israel"). Leave out what English speakers say as English ("amen", "the Logos", "Abba, Father", Yahweh, Jehovah or Elohim as a name for God) unless the speaker is quoting it or talking about the word itself, and leave out names of manuscripts, Latin, Arabic and anything you can't identify. Most passages have none; then write "none". In the passage itself keep the words as heard, and don't list them under MISHEARD.`;

/** The lines of the model's list: what was heard and what it was. */
export function parseOriginals(list: string): Misheard[] {
  return list.split('\n').flatMap((line) => {
    const [heard = '', said = '', ...rest] = line
      .split(/->|→/)
      .map((side) =>
        side.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ''),
      );
    return heard && said && rest.length === 0 ? [{ heard, said }] : [];
  });
}

const letters = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

const GREEK = /\p{Script=Greek}/u;
const HEBREW = /\p{Script=Hebrew}/u;

/** Letters only: no accents, points or final forms. */
const bare = (word: string) =>
  word
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^α-ωא-ת]+/g, '')
    .replace(/ς/g, 'σ');
/** With the accent a word has on its own: before another, it can be grave. */
const alone = (word: string) =>
  word
    .normalize('NFD')
    .replace(/\u0300/g, '\u0301')
    .normalize('NFC');
/** As written, less what the word list doesn't have. */
const exact = (word: string) =>
  alone(word)
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^\p{L}\u0301-\u0345\u05B0-\u05BC\u05C1\u05C2\u05C7]+/gu, '');

// Vowel points that differ between editions and in careless copies count as one.
const VOWELS: Record<string, string> = {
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
  '\u05C7': 'a',
};
/** The vowels of a pointed Hebrew word; empty for one without points. */
const vowels = (word: string) =>
  [...word.normalize('NFD').replace(/ו\u05BC/g, '\u05BB')]
    .map((c) => VOWELS[c] ?? '')
    .join('');

// Words preachers quote that the Hebrew Bible doesn't have: what the New
// Testament spells in Greek letters, and the Targums' "word".
const MORE: ReadonlyArray<
  [OriginalLanguage, string, string, string | null, string]
> = [
  // Strong's has them among the Greek words.
  ['arc', 'טְלִיתָא', 'talitha', 'G5008', 'little girl'],
  ['arc', 'קוּם', 'koum', 'G2891', 'arise'],
  ['arc', 'קוּמִי', 'koumi', 'G2891', 'arise'],
  ['arc', 'אֱלָהִי', 'elohi', 'G1682', 'my God'],
  ['arc', 'לְמָא', 'lema', 'G2982', 'why'],
  ['arc', 'לְמָה', 'lama', 'G2982', 'why'],
  ['arc', 'שְׁבַקְתַּנִי', 'sabachthani', 'G4518', 'you have forsaken me'],
  // The word list has another בַּר ("field") as well.
  ['arc', 'בַּר', 'bar', 'H1247', 'son'],
  ['arc', 'אַבָּא', 'abba', 'G5', 'father'],
  ['arc', 'אֶתְפְּתַח', 'ephphatha', 'G2188', 'be opened'],
  ['arc', 'אֶתְפַּתַּח', 'ephphatha', 'G2188', 'be opened'],
  ['arc', 'מָרַנָא', 'marana', 'G3134', 'our Lord'],
  ['arc', 'מָרַן', 'maran', 'G3134', 'our Lord'],
  ['arc', 'תָּא', 'tha', 'G3134', 'come'],
  ['arc', 'אֲתָא', 'atha', 'G3134', 'has come'],
  ['arc', 'רַבּוּנִי', 'rabbouni', 'G4462', 'my teacher'],
  ['arc', 'רַבִּי', 'rabbi', 'G4461', 'my teacher'],
  ['arc', 'גּוּלְגָּלְתָּא', 'golgotha', 'G1115', 'skull'],
  ['arc', 'מֵימְרָא', 'memra', null, 'word'],
];

type Entry = OriginalWord & { language: OriginalLanguage };
/** By spelling and by letters alone, the most frequent first. */
type Lexicon = { exact: Map<string, Entry[]>; bare: Map<string, Entry[]> };

let lexicon: Lexicon | undefined;
/** data/original-words.tsv.gz, from `just lb-export-original-words`. */
function readLexicon(): Lexicon {
  if (lexicon) return lexicon;
  const made: Lexicon = { exact: new Map(), bare: new Map() };
  const add = (entry: Entry) => {
    for (const [index, key] of [
      [made.exact, exact(entry.word)],
      [made.bare, bare(entry.word)],
    ] as const) {
      const same = index.get(key);
      if (same) same.push(entry);
      else index.set(key, [entry]);
    }
  };
  // Before the Bible's own, whose meaning can be the word's general one.
  for (const [language, word, transliteration, strongs, meaning] of MORE) {
    add({ language, word, transliteration, strongs, lemma: word, meaning });
  }
  const tsv = gunzipSync(
    readFileSync(
      new URL('./scripture/data/original-words.tsv.gz', import.meta.url),
    ),
  )
    .toString('utf8')
    .normalize('NFC');
  const forms = tsv.split('\n').flatMap((line): Entry[] => {
    const [language, word, transliteration, strongs, lemma, meaning] =
      line.split('\t');
    return language && word && meaning
      ? [
          {
            language: language as OriginalLanguage,
            word,
            // יהוה without points has none, and isn't read as it's written.
            transliteration:
              transliteration || romanize(word).replace(/yhvh$/, 'yahweh'),
            strongs: strongs || null,
            lemma: lemma || word,
            meaning,
          },
        ]
      : [];
  });
  for (const form of forms) add(form);
  lexicon = made;
  return made;
}

/**
 * The consonants of a spelling, where people and speech models agree most: one
 * letter for each sound, and one for any run of vowels.
 */
function skeleton(spelling: string): string {
  return spelling
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^a-z]+/g, '')
    .replace(/ph/g, 'f')
    .replace(/ch|ck|kh|qu|[cq]/g, 'k')
    .replace(/tz|ts|z/g, 's')
    .replace(/th/g, 'θ')
    .replace(/x/g, 'ks')
    .replace(/[aeiouyvw]+/g, 'a')
    .replace(/h/g, '')
    .replace(/(.)\1+/g, '$1');
}

function likeness(a: string, b: string): number {
  const same = diffChars(a, b)
    .filter((change) => !change.added && !change.removed)
    .reduce((sum, change) => sum + change.value.length, 0);
  return (2 * same) / (a.length + b.length || 1);
}
const alike = (heard: string, transliteration: string) => {
  const [a, b] = [skeleton(heard), skeleton(transliteration)];
  // Many say a soft bet as "b" (nabi, tohu vabohu), where the word list has a
  // "v". That's no consonant here, so then "b" isn't one either.
  const soft = (text: string) => text.replace(/[ab]+/g, 'a');
  return Math.max(
    likeness(a, b),
    /v/.test(transliteration) ? likeness(soft(a), soft(b)) : 0,
  );
};

// What's read aloud for יהוה, which the word list has as "yahweh" ("layahweh"
// with a prefix).
const NAME_READINGS = ['adonai', 'elohim', 'hashem'];
/** The word with the reading of יהוה that was heard, if it is that. */
function asRead(entry: Entry, heard: string): Entry {
  const { transliteration } = entry;
  if (!transliteration.endsWith('yahweh')) return entry;
  const said = letters(heard);
  const reading = NAME_READINGS.find((name) => said.includes(name));
  return reading && !/ya[hw]|yeho|jeho/.test(said)
    ? {
        ...entry,
        transliteration: transliteration.replace(/a?yahweh$/, reading),
      }
    : entry;
}

// Least likeness of the two. On 25 excerpts every right answer was above it,
// and about 1 in 25 pairs of unrelated ones.
const MIN_ALIKE = 0.7;

// How many words can be written as one: "NRK" is ἐν ἀρχῇ, "prastantheon" πρὸς
// τὸν θεόν.
const MAX_JOINED = 4;
// Least likeness for a heard word to be taken for an original one.
const MIN_WORD_ALIKE = 0.45;

/** Without the long marks of "ēn", which nobody hears. */
const plain = (spelling: string) =>
  letters(spelling)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');

/** Whether what was heard spells a word other than `entry`. */
function isAlsoAnother(entry: Entry, heard: string): boolean {
  for (const entries of readLexicon().exact.values()) {
    for (const other of entries) {
      if (
        other.strongs !== entry.strongs &&
        (other.language === 'el') === (entry.language === 'el') &&
        plain(other.transliteration) === plain(heard)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Puts back a word the model skipped. In a long quotation it can lose one of
 * several that sound the same: "ein, NRK, ein halagos" as ἦν ἐν ἀρχῇ ὁ λόγος,
 * without the second ἦν. A heard word that nothing in `found` accounts for is
 * the one it's written the same as elsewhere in the phrase. Said twice in a row,
 * it's a stammer. "en" is ἐν or ἦν, so a word like that isn't put back.
 */
function restoreSkipped(found: Entry[], heard: string): void {
  const spoken = heard
    .split(/[\s–—-]+/)
    .map(letters)
    .filter(Boolean);
  if (new Set(spoken).size === spoken.length) return;
  const likenessOf = (a: string, b: string) =>
    alike(a, b) * 0.7 + likeness(a, b) * 0.3;
  // The best way to pair them up in order, one with one or one with a few.
  type Step = { score: number; from?: [number, number] };
  const best: Step[][] = Array.from({ length: spoken.length + 1 }, () =>
    Array.from({ length: found.length + 1 }, () => ({ score: -Infinity })),
  );
  const at = (i: number, j: number) => best[i]?.[j];
  const start = at(0, 0);
  if (start) start.score = 0;
  for (let i = 0; i <= spoken.length; i++) {
    for (let j = 0; j <= found.length; j++) {
      const reach = (di: number, dj: number, gain: number) => {
        const [here, there] = [at(i, j), at(i + di, j + dj)];
        if (!here || !there || here.score + gain <= there.score) return;
        there.score = here.score + gain;
        there.from = [i, j];
      };
      reach(1, 0, 0);
      // The words were checked, so leaving one out is the worse reading.
      reach(0, 1, -1);
      for (let n = 1; n <= MAX_JOINED; n++) {
        for (const [di, dj] of n === 1
          ? [[1, 1]]
          : [
              [1, n],
              [n, 1],
            ]) {
          if (!di || !dj || !at(i + di, j + dj)) continue;
          const a = spoken.slice(i, i + di).join('');
          const b = found
            .slice(j, j + dj)
            .map((entry) => entry.transliteration)
            .join('');
          const same = likenessOf(a, b);
          if (same < MIN_WORD_ALIKE) continue;
          // "ho logos" isn't λόγος: that's "logos", and "ho" is skipped.
          const isOneEnough =
            di > 1 &&
            spoken.slice(i, i + di).some((word) => likenessOf(word, b) >= same);
          if (isOneEnough) continue;
          reach(di, dj, (same - 0.3) * (a.length + b.length));
        }
      }
    }
  }
  // Null for one that's two different words in the phrase.
  const pairs = new Map<string, Entry | null>();
  // The words left out in a row, by the place of the found one after them.
  const skipped = new Map<number, string[]>();
  let [i, j] = [spoken.length, found.length];
  while (i > 0 || j > 0) {
    const from = at(i, j)?.from;
    if (!from) return;
    const word = spoken[from[0]];
    const entry = found[from[1]];
    if (word && i - from[0] === 1) {
      if (j === from[1]) {
        skipped.set(j, [word, ...(skipped.get(j) ?? [])]);
      } else if (entry && j - from[1] === 1) {
        const other = pairs.get(word);
        const isSame = other === undefined || other?.strongs === entry.strongs;
        pairs.set(word, isSame ? entry : null);
      }
    }
    [i, j] = from;
  }
  // From the last, so the places of the others stay right.
  for (const [before, words] of skipped) {
    // All of them or none: half of a phrase started again is worse.
    const entries = words.flatMap((word) => {
      const entry = pairs.get(word);
      return entry && !isAlsoAnother(entry, word) ? [entry] : [];
    });
    if (entries.length < words.length) continue;
    const isBeside = (from: number) =>
      entries.every((entry, n) => found[from + n]?.word === entry.word);
    if (isBeside(before) || isBeside(before - entries.length)) continue;
    found.splice(before, 0, ...entries);
  }
}

/** What the model says was said, if the Bible has the words and they fit. */
export function resolveOriginal({ heard, said }: Misheard): Original | null {
  const tokens = said.split(/[\s\u05BE,;·.—–-]+/).filter((t) => bare(t));
  const isGreek = GREEK.test(said);
  if (tokens.length === 0 || isGreek === HEBREW.test(said)) return null;
  const { exact: bySpelling, bare: byLetters } = readLexicon();
  const candidates = tokens.map((token) => {
    const same = bySpelling.get(exact(token));
    if (same) return same;
    // Accented or pointed a little differently, or not pointed. With other
    // vowels it's another word: כִּפּוּר (atonement) isn't כְּפוֹר (frost). Of
    // several, the one that sounds most like it: אדני is "Lord" and "my lord".
    const own = vowels(token);
    return (
      (byLetters.get(bare(token)) ?? [])
        .filter((entry) => !own || vowels(entry.word) === own)
        .map((entry) => ({
          entry,
          score:
            alike(heard, entry.transliteration) +
            // Then the vowels, which are all that tells these two apart.
            likeness(letters(heard), entry.transliteration) / 100,
        }))
        .sort((a, b) => b.score - a.score)
        // All that tie: one may be Hebrew and one Aramaic.
        .filter(({ score }, _, [best]) => score === best?.score)
        .map(({ entry }) => entry)
    );
  });
  if (candidates.some((entries) => entries.length === 0)) return null;
  // Aramaic has many words in common with Hebrew: a phrase is Aramaic if it has
  // one that Hebrew doesn't.
  const language = isGreek
    ? 'el'
    : candidates.every((entries) => entries.some((e) => e.language === 'he'))
      ? 'he'
      : 'arc';
  const found = candidates.flatMap((entries, i) => {
    const entry = entries.find((e) => e.language === language) ?? entries[0];
    if (!entry) return [];
    // Its meaning may be under the dictionary form, which has another accent
    // than the word has in a phrase: θεός for θεὸς.
    const token = tokens[i]?.normalize('NFC').toLowerCase();
    const written = entries.find(
      (e) => e.strongs === entry.strongs && e.word.toLowerCase() === token,
    );
    return [{ ...asRead(entry, heard), word: written?.word ?? entry.word }];
  });
  const sound = found.map((entry) => entry.transliteration).join('');
  if (alike(heard, sound) < MIN_ALIKE) return null;
  restoreSkipped(found, heard);
  return {
    language,
    text: found
      .map(({ word }, i) => (i === found.length - 1 ? alone(word) : word))
      .join(' '),
    words: found.map(({ language: _, word, ...entry }) => ({
      word: alone(word),
      ...entry,
    })),
  };
}

/** A word and the paragraph it's in, which a passage can't cross. */
type Placed = Word & { at?: number };

/** How many words from `start` spell `target`. */
function lengthAt(
  list: readonly Placed[],
  start: number,
  target: string,
): number | null {
  let spelled = '';
  for (let i = start; i < list.length; i++) {
    const own = letters(list[i]?.word ?? '');
    if (!own && i === start) return null;
    if (list[i]?.at !== list[start]?.at) return null;
    spelled += own;
    if (spelled === target) return i + 1 - start;
    if (!target.startsWith(spelled)) return null;
  }
  return null;
}

const ABOUT_WORDS =
  /^\P{L}*(greek|hebrew|aramaic|words?|terms?|nouns?|verbs?|means?|meaning|translated?)\P{L}*$/iu;
// "ein" can be ἦν in one sentence and something else in the next.
const MIN_REPEATED_LETTERS = 5;
// Said as English, and in neither an English Bible nor the dictionary.
const LOANWORDS =
  'agape kairos koinonia ekklesia shema chesed messianic yahweh elohim adonai christos eschaton shekinah';
type English = { all: Set<string>; ordinary: Set<string> };
let english: English | undefined;
/**
 * The words English speakers use (`all`), and those of the Bible that aren't
 * names (`ordinary`). The dictionary is Webster's of 1934, now in the public
 * domain: words of five letters and up from BSD's /usr/share/dict/web2.
 */
function readEnglish(): English {
  if (english) return english;
  const bible = readVerseTextTsv();
  const dictionary = gunzipSync(
    readFileSync(
      new URL('./scripture/data/english-words.txt.gz', import.meta.url),
    ),
  ).toString('utf8');
  english = {
    all: new Set(
      `${LOANWORDS} ${dictionary} ${bible}`.toLowerCase().match(/\p{L}+/gu),
    ),
    // Nor the second half of one: "Ben-hesed".
    ordinary: new Set(bible.match(/(?<!\p{L}|\p{L}[-–])\p{Ll}+/gu)),
  };
  return english;
}
/** Whether every word is in `vocabulary`, or is with its "s" taken off. */
const allIn = (vocabulary: ReadonlySet<string>, text: string) =>
  text
    .split(/[\s–—-]+/)
    .map(letters)
    .every(
      (word) =>
        !word || vocabulary.has(word) || vocabulary.has(word.replace(/s$/, '')),
    );

/**
 * The words the model was given, with a mark where each original-language
 * passage starts. The list is in the order they were said, so each is looked
 * for after the one before it, and then anywhere. The model often lists once
 * what is said five times. The other times are marked if it can't be a word of
 * the transcript's own language, or is part of a phrase.
 */
export function markOriginals<T extends Placed>(
  list: readonly T[],
  originals: readonly Misheard[],
  transcriptLanguage = 'en',
): { words: Array<T & MarkedWord>; used: Set<Misheard> } {
  const out: Array<T & MarkedWord> = list.map((word) => ({ ...word }));
  const taken = new Set<number>();
  const used = new Set<Misheard>();
  const ends = (i: number) => endsSentence(out[i]?.word ?? '');
  /** Whether the words touch another mark in their sentence. */
  const isBeside = (start: number, end: number) =>
    (taken.has(start - 1) &&
      list[start - 1]?.at === list[start]?.at &&
      !ends(start - 1)) ||
    (taken.has(end) && list[end]?.at === list[start]?.at && !ends(end - 1));
  /** Whether their sentence is about a word: "the Greek word is logos". */
  const isExplained = (start: number, end: number) => {
    let [first, last] = [start, end];
    while (first > 0 && !ends(first - 1)) first -= 1;
    while (last < out.length && !ends(last - 1)) last += 1;
    return out.slice(first, last).some((w) => ABOUT_WORDS.test(w.word));
  };
  /**
   * Mark the first place from `start` that spells `target` and is `right`; its
   * end.
   */
  const place = (
    original: Original,
    target: string,
    start: number,
    end = list.length,
    right = (_start: number, _end: number) => true,
  ) => {
    for (let i = start; i < end; i++) {
      const length = lengthAt(list, i, target);
      const word = out[i];
      if (length === null || !word) continue;
      const span = Array.from({ length }, (_, k) => i + k);
      if (span.some((k) => taken.has(k))) continue;
      if (!right(i, i + length)) continue;
      for (const k of span) {
        taken.add(k);
        const inside = k < i + length - 1 ? out[k] : undefined;
        // Paragraphs are cut at sentence ends, and a mark is in one of them.
        // The recognizer puts them anywhere in words it doesn't know.
        if (inside && endsSentence(inside.word)) {
          inside.word = inside.word.replace(/[^\p{L}\p{M}\p{N}]+$/u, ',');
        }
      }
      word.original = { ...original, length };
      return i + length;
    }
    return null;
  };
  let from = 0;
  const vocabulary = transcriptLanguage === 'en' ? readEnglish() : null;
  const repeated = new Map<string, Original>();
  const doubtful = new Map<string, { original: Original; item: Misheard }>();
  for (const item of originals) {
    const original = resolveOriginal(item);
    const target = letters(item.heard);
    if (!original || !target) continue;
    // "men" is μέν in one place and men in the rest: there's no telling where,
    // unless every one is listed.
    const isOrdinary = !vocabulary || allIn(vocabulary.ordinary, item.heard);
    const isEnglish = !vocabulary || allIn(vocabulary.all, item.heard);
    const said = list.filter((_, i) => lengthAt(list, i, target)).length;
    const listed = originals.filter((o) => letters(o.heard) === target).length;
    if (isOrdinary && said > listed) {
      doubtful.set(target, { original, item });
      continue;
    }
    // "Logos" can be a name before the speaker says what λόγος means.
    const end =
      (isEnglish && said > listed
        ? place(original, target, from, list.length, isExplained)
        : null) ?? place(original, target, from);
    if (end !== null) from = end;
    else if (place(original, target, 0, from) === null) continue;
    used.add(item);
    if (!isEnglish && target.length >= MIN_REPEATED_LETTERS) {
      repeated.set(target, original);
    } else {
      doubtful.set(target, { original, item });
    }
  }
  for (const [target, original] of repeated) {
    for (let at: number | null = 0; at !== null;) {
      at = place(original, target, at);
    }
  }
  // The rest only in a phrase: "Bereshit bara Elohim", said again. Each one
  // marked can be what the next one touches.
  const inPhrase = () =>
    [...doubtful].some(([target, { original, item }]) => {
      const found = place(original, target, 0, list.length, isBeside) !== null;
      if (found) used.add(item);
      return found;
    });
  while (inPhrase());
  return { words: out, used };
}

/** The rows for the marks on a paragraph's words. */
export function originalAnnotations(
  list: ReadonlyArray<{ word: string; original?: OriginalMark }>,
): Array<{
  startWord: number;
  endWord: number;
  rawSpan: string;
  metadata: Original;
}> {
  return list.flatMap(({ original }, startWord) => {
    if (!original) return [];
    const { length, ...metadata } = original;
    const endWord = Math.min(list.length, startWord + length);
    return [
      {
        startWord,
        endWord,
        rawSpan: list
          .slice(startWord, endWord)
          .map((w) => w.word)
          .join(' '),
        metadata,
      },
    ];
  });
}

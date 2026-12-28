import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { readVerseTextTsv, TRANSLATIONS } from './scripture/verse-text';

// What English has: its words, and the wording of its Bibles.

const letters = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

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
export function readEnglish(): English {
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
export const allIn = (vocabulary: ReadonlySet<string>, text: string) =>
  text
    .split(/[\s–—-]+/)
    .map(letters)
    .every(
      (word) =>
        !word || vocabulary.has(word) || vocabulary.has(word.replace(/s$/, '')),
    );

/** Words with single spaces between and around them, to look for phrases in. */
export const phrase = (text: string) =>
  ` ${text
    .toLowerCase()
    .replace(/['’]/g, '')
    // The KJV's "shewed" is read "showed".
    .replace(/\bshew/g, 'show')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

let bibles: string[] | undefined;
/** Whether a Bible has the words of `text`, a `phrase`, in a row. */
export function isInBible(text: string): boolean {
  if (!bibles) {
    const verses = readVerseTextTsv()
      .split('\n')
      .map((line) => line.split('\t'));
    bibles = TRANSLATIONS.map((_, i) =>
      phrase(verses.map((fields) => fields[i + 1] ?? '').join(' ')),
    );
  }
  return bibles.some((bible) => bible.includes(text));
}

// data/sermon-phrases.tsv.gz: the words, and runs of two and three, said in at
// least 20 of a sample of 21,000 of our sermons, on three channels or more, with
// how many sermons. From
// `just export-sermon-phrases`. Sorted, a phrase and its count on
// a line. Kept as bytes: as strings in a Map it's ten times the size.
let phrases: Buffer | undefined;
const NEWLINE = 10;
const TAB = 9;
function countOf(run: string): number {
  phrases ??= gunzipSync(
    readFileSync(
      new URL('./scripture/data/sermon-phrases.tsv.gz', import.meta.url),
    ),
  );
  const target = Buffer.from(`${run}\t`);
  let [low, high] = [0, phrases.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    // Back to where the line starts. -1, before the first one, works too.
    const start =
      middle === 0 ? 0 : phrases.lastIndexOf(NEWLINE, middle - 1) + 1;
    const end = phrases.indexOf(NEWLINE, start);
    const tab = phrases.indexOf(TAB, start);
    const order = Buffer.compare(phrases.subarray(start, tab + 1), target);
    if (order === 0) return Number(phrases.toString('latin1', tab + 1, end));
    if (order < 0) low = end + 1;
    else high = start;
  }
  return 0;
}
/**
 * In about how many sermons of the sample the words of `text`, a `phrase`, are
 * said in a row; 0 for a few. More than three words count as their rarest three.
 */
export function sermonsWith(text: string): number {
  const words = text.trim().split(' ');
  const size = Math.min(3, words.length);
  let least = Infinity;
  for (let i = 0; i + size <= words.length && least > 0; i++) {
    least = Math.min(least, countOf(words.slice(i, i + size).join(' ')));
  }
  return least;
}

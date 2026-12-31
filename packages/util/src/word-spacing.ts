// Joining a transcript's words in text that people read.
//
// Whisper times Chinese and Japanese by the character, and a stored
// paragraph's text keeps a space between those as between other words, because
// annotations are placed by counting them. Text for reading and searching goes
// through here. Thai, Lao, Burmese and Khmer keep their spaces: OpenSearch takes a
// run of them for one word, where it splits Chinese and Japanese by itself. services/transcribe/src/spacing.py has the same rule.

// Han and kana, and the marks of Chinese and Japanese, which have room of their
// own.
const UNSPACED =
  '\\u3001-\\u30ff\\u31f0-\\u31ff' +
  '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff9f' +
  '\\u{20000}-\\u{3ffff}';
const SPACE = new RegExp(`(?<=[${UNSPACED}]) +(?=[${UNSPACED}])`, 'gu');
const ENDS_UNSPACED = new RegExp(`[${UNSPACED}]$`, 'u');
const STARTS_UNSPACED = new RegExp(`^[${UNSPACED}]`, 'u');
// Letters only: a Chinese or Japanese keyboard gives "grace，" its comma too.
const HAS_UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Whether some of it is in letters written without spaces. */
export const hasUnspaced = (text: string) => HAS_UNSPACED.test(text);

/** The text without the spaces between characters written without them. */
export const closeUp = (text: string) => text.replace(SPACE, '');

export const startsUnspaced = (text: string) => STARTS_UNSPACED.test(text);
export const endsUnspaced = (text: string) => ENDS_UNSPACED.test(text);

export const areUnspaced = (prev: string, next: string) =>
  endsUnspaced(prev) && startsUnspaced(next);

// faster-whisper sometimes splits a hyphenated word into two timed tokens
// ("co" + "-labor"); they're stored verbatim, so naively joining words
// with spaces strands the hyphen ("co -labor"). Treat a token that starts
// with a hyphen+letter (or a previous token ending in letter+hyphen) as a
// continuation, so the pair renders glued ("co-labor").
export const isHyphenated = (prev: string, next: string) =>
  /\p{L}-$/u.test(prev) || /^-\p{L}/u.test(next);

export const wordsJoinWithoutSpace = (prev: string, next: string) =>
  isHyphenated(prev, next) || areUnspaced(prev, next);

export const joinWords = (words: readonly string[]) => closeUp(words.join(' '));

/**
 * The indexes of the words where `term` is said, when it's written without
 * spaces: it can start and end in the middle of what Whisper calls a word. Null
 * for other terms, which are matched word by word.
 */
export function findUnspaced(
  words: ReadonlyArray<{ word: string }>,
  term: string,
): number[] | null {
  if (!hasUnspaced(term)) return null;
  const bare = (text: string) =>
    text.toLowerCase().replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, '');
  const wanted = bare(term);
  if (!wanted) return [];
  let text = '';
  const wordAt: number[] = [];
  for (const [i, { word }] of words.entries()) {
    const own = bare(word);
    text += own;
    for (let at = 0; at < own.length; at++) wordAt.push(i);
  }
  const found = new Set<number>();
  for (
    let at = text.indexOf(wanted);
    at !== -1;
    at = text.indexOf(wanted, at + 1)
  ) {
    for (const i of wordAt.slice(at, at + wanted.length)) found.add(i);
  }
  return [...found];
}

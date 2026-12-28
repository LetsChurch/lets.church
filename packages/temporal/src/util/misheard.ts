import { diffChars } from 'diff';

import { allIn, isInBible, phrase, readEnglish, sermonsWith } from './english';
import { endsSentence, type Word } from './reword';

// Words the speech model misheard, as the touch-up model lists them. It only
// reads, so a likelier word can be the wrong one ("are you ignorant" became
// "are you arrogant"). In English these rules decide which are used: the title
// has the name, what was heard isn't a word and sounds like the correction, the
// two sound the same, or with the words around it the correction is in a Bible
// or is what preachers say. Pure;
// touch-up-transcript.ts makes the calls.

export type Misheard = { heard: string; said: string };

/**
 * What a correction in English is checked against besides the language itself:
 * the channel, title and description. Null takes the model's word for it, for
 * languages where it was right often enough.
 */
export type Evidence = { program: string } | null;

const HEADING = /(?:^|\n)\s*MISHEARD:[^\S\n]*/;
const ORIGINALS_HEADING = /(?:^|\n)\s*ORIGINAL:[^\S\n]*/;
const EDGES = /^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu;
// Least share of letters in common, set on 8 Swedish excerpts: it dropped 17 of
// 22 corrections that two other speech models both contradict, and 9 of 200
// that one of them backs.
const MIN_ALIKE = 0.5;
// Shorter ones are grammar ("det" for "de") more often than mishearings.
const MIN_LETTERS = 4;
// All a word needs. The answer is free text and the search page shows paragraphs
// as HTML, so an upload's description must not get a tag in through it.
const PLAIN = /^[\p{L}\p{M}\p{N}\s'’.,:&-]+$/u;
// Least share of consonants in common for a word that isn't one, and for one
// corrected to another that isn't. Among graded corrections,
// "mud whompers" for "wine bumpers" has 0.62 and "mitotophobia" for
// "nucleomitophobia" 0.73.
const MIN_SOUND = 0.7;
const MIN_SOUND_UNKNOWN = 0.8;
// Least for one that the words around it back up as well.
const MIN_SOUND_PHRASE = 0.67;
const MIN_SOUND_VERSE = 0.5;
const MIN_LETTERS_CHECKED = 3;
// Sermons of the sample with a word, for it to replace one that isn't a word.
const MIN_SERMONS_ALONE = 100;
// How many times more sermons have the phrase corrected than as heard.
const MIN_TIMES_USUAL = 10;
// More than this many consonants added or lost is another word, or the rest of
// a name the speaker cut short ("Jack Poso").
const MAX_ADDED_CONSONANTS = 1;
// The dictionary has no shorter words, so one it lacks can still be English.
const DICTIONARY_LETTERS = 5;
// Words in a row that make it a quotation.
const QUOTED_WORDS = 4;

/** The parts of the model's answer: the passage, and what it lists after it. */
export function splitAnswer(answer: string): {
  passage: string;
  misheard: Misheard[];
  /** As written: see original-language.ts. */
  originals: string;
} {
  const last = ORIGINALS_HEADING.exec(answer);
  const originals = last ? answer.slice(last.index + last[0].length) : '';
  const rest = last ? answer.slice(0, last.index) : answer;
  const heading = HEADING.exec(rest);
  if (!heading) return { passage: rest, misheard: [], originals };
  const misheard = rest
    .slice(heading.index + heading[0].length)
    .split('\n')
    .flatMap((line) => {
      const [heard = '', said = '', ...more] = line
        .split(/->|→/)
        .map((side) => side.replace(EDGES, ''));
      return heard && said && more.length === 0 ? [{ heard, said }] : [];
    });
  return { passage: rest.slice(0, heading.index), misheard, originals };
}

const letters = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const wordsOf = (text: string) => text.split(/[\s–—-]+/).map(letters);
const spaced = (texts: readonly string[]) =>
  ` ${texts.flatMap(wordsOf).filter(Boolean).join(' ')} `;
const digits = (text: string) => text.replace(/\D+/g, '');

function alike(a: string, b: string): number {
  const same = diffChars(a, b)
    .filter((change) => !change.added && !change.removed)
    .reduce((sum, change) => sum + change.value.length, 0);
  return (2 * same) / (a.length + b.length);
}

/**
 * The consonants of an English spelling, a letter for each sound. Speech models
 * get those right far more often than the vowels, and voiced ones ("rider") are
 * easily taken for the others ("writer").
 */
export function consonants(spelling: string): string {
  return (
    spelling
      .normalize('NFD')
      .toLowerCase()
      .replace(/[^a-z]+/g, '')
      .replace(/^[kg]n/, 'n')
      .replace(/^wr/, 'r')
      .replace(/gh(?=t)/g, '')
      .replace(/ph|v/g, 'f')
      .replace(/sch/g, 'sk')
      .replace(/tch|sh|ch/g, 'x')
      .replace(/ck|qu?|c(?![eiy])/g, 'k')
      .replace(/[cz]/g, 's')
      .replace(/th/g, 'θ')
      .replace(/g(?=[eiy])/g, 'j')
      .replace(/g/g, 'k')
      .replace(/d/g, 't')
      .replace(/b/g, 'p')
      // That there is a vowel in front is heard, but not which.
      .replace(/^[aeiou]+/, 'a')
      .replace(/(?!^)[aeiouyhw]+/g, '')
      .replace(/(.)\1+/g, '$1')
  );
}

const withoutPossessive = (text: string) => text.replace(/['’]s?(?=\s|$)/g, '');
/** English has the word, or it's two English ones ("understructure"). */
function isKnown(word: string): boolean {
  const { all } = readEnglish();
  if (allIn(all, word)) return true;
  const own = letters(word);
  for (let i = 4; i <= own.length - 4; i++) {
    if (all.has(own.slice(0, i)) && all.has(own.slice(i))) return true;
  }
  return false;
}
const unknownWords = (text: string) =>
  withoutPossessive(text)
    .split(/[\s–—-]+/)
    .filter((word) => !/\d/.test(word) && !isKnown(word))
    .map(letters);

const isAlikeInLetters = ({ heard, said }: Misheard) => {
  const [from, to] = [letters(heard), letters(said)];
  return (
    Math.min(from.length, to.length) >= MIN_LETTERS &&
    alike(from, to) >= MIN_ALIKE
  );
};

const NEGATING = /^(?:i[mnlr]|un|non|dis)/;
/** Whether one is the other with a word turned into its opposite. */
function isOpposite(a: string, b: string): boolean {
  const [from, to] = [a, b].map((text) => text.split(/[\s–—-]+/).map(letters));
  const negates = (some: string[] = [], other: string[] = []) =>
    some.some(
      (word) =>
        NEGATING.test(word) &&
        !other.includes(word) &&
        other.includes(word.replace(NEGATING, '')),
    );
  return negates(from, to) || negates(to, from);
}

/** Whether a correction is right by its sound and spelling. */
function soundsRight(
  { heard, said }: Misheard,
  { isAlways, isName }: { isAlways: boolean; isName: boolean },
): boolean {
  if (isOpposite(heard, said) || !isAlikeInLetters({ heard, said }))
    return false;
  const [from, to] = [consonants(heard), consonants(said)];
  const isNonsense = unknownWords(heard).some(
    (word) =>
      word.length >= DICTIONARY_LETTERS && !letters(said).includes(word),
  );
  if (isNonsense) {
    return (
      Math.abs(from.length - to.length) <= MAX_ADDED_CONSONANTS &&
      alike(from, to) >=
        (unknownWords(said).length === 0 ? MIN_SOUND : MIN_SOUND_UNKNOWN)
    );
  }
  // Two that sound the same ("Armenian", "Arminian"): only what is said around
  // them tells which, and the model has read that. "Kraft" isn't "craft".
  return from === to && isAlways && !(isName && !/\p{Lu}/u.test(said));
}

/** Whether it turns the words around it into ones a Bible has. */
function completesQuotation(
  { heard, said }: Misheard,
  words: readonly Word[],
  start: number,
  end: number,
): boolean {
  const own = phrase(said).trim().split(' ').length;
  const around = Math.max(2, QUOTED_WORDS - own);
  const text = (from: number, to: number) =>
    words
      .slice(from, to)
      .map((w) => w.word)
      .join(' ');
  for (let before = 0; before <= around; before++) {
    const [from, to] = [start - before, end + around - before];
    if (from < 0 || to > words.length) continue;
    const quote = (middle: string) =>
      phrase(`${text(from, start)} ${middle} ${text(end, to)}`);
    if (isInBible(quote(said)) && !isInBible(quote(heard))) return true;
  }
  return false;
}

type Usage = { size: number; asHeard: number; asSaid: number };
/**
 * In how many sermons the words around it are said as heard and as corrected:
 * by itself, and with up to two words beside it.
 */
function usage(
  { heard, said }: Misheard,
  words: readonly Word[],
  start: number,
  end: number,
): Usage[] {
  const split = (text: string) =>
    phrase(text).trim().split(' ').filter(Boolean);
  // Of its own sentence: "about weather. God" isn't "about whether God".
  const before: string[] = [];
  for (let i = start - 1; i >= 0 && before.length < 2; i--) {
    const word = words[i]?.word ?? '';
    if (endsSentence(word)) break;
    before.unshift(...split(word));
  }
  const after: string[] = [];
  for (let i = end; i < words.length && after.length < 2; i++) {
    if (endsSentence(words[i - 1]?.word ?? '')) break;
    after.push(...split(words[i]?.word ?? ''));
  }
  const own = split(said).length;
  return [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [2, 0],
    [0, 2],
  ].flatMap(([left = 0, right = 0]) => {
    if (before.length < left || after.length < right) return [];
    const count = (middle: string) =>
      sermonsWith(
        [
          ...before.slice(before.length - left),
          ...split(middle),
          ...after.slice(0, right),
        ].join(' '),
      );
    return [
      {
        size: own + left + right,
        asHeard: count(heard),
        asSaid: count(said),
      },
    ];
  });
}

/** Whether it only leaves words out ("the Ray Comfort"), which is grammar. */
function isOnlyShorter({ heard, said }: Misheard): boolean {
  const kept = phrase(said).trim().split(' ');
  const all = phrase(heard).trim().split(' ');
  return kept.length < all.length && kept.every((word) => all.includes(word));
}

/** Whether preachers say it as corrected with the words around it, and not as heard. */
function isUsualPhrase(fix: Misheard, usages: readonly Usage[]): boolean {
  if (
    isOpposite(fix.heard, fix.said) ||
    isOnlyShorter(fix) ||
    // "Them" or "him": both are usual anywhere.
    Math.min(letters(fix.heard).length, letters(fix.said).length) <
      MIN_LETTERS ||
    alike(consonants(fix.heard), consonants(fix.said)) < MIN_SOUND_PHRASE
  ) {
    return false;
  }
  const [alone] = usages;
  if (
    alone?.size === 1 &&
    alone.asHeard === 0 &&
    alone.asSaid >= MIN_SERMONS_ALONE &&
    unknownWords(fix.heard).length > 0
  ) {
    return true;
  }
  // Two words say too little, unless they are the correction itself.
  const telling = usages.filter(
    ({ size }, i) => size >= 3 || (i === 0 && size === 2),
  );
  return (
    telling.every(({ asHeard, asSaid }) => asHeard * 3 <= asSaid) &&
    telling.some(
      ({ asHeard, asSaid }) => asSaid >= MIN_TIMES_USUAL * Math.max(1, asHeard),
    )
  );
}

function isPlausible({ heard, said }: Misheard, isChecked: boolean): boolean {
  const [from, to] = [letters(heard), letters(said)];
  return (
    PLAIN.test(said) &&
    // "väl signa" and "välsigna" have the same letters.
    spaced([heard]) !== spaced([said]) &&
    Math.min(from.length, to.length) >=
      (isChecked ? MIN_LETTERS_CHECKED : MIN_LETTERS) &&
    // A wrong chapter or verse would look right.
    digits(from) === digits(to) &&
    !said.split(/\s+/).slice(0, -1).some(endsSentence) &&
    (alike(from, to) >= MIN_ALIKE ||
      (isChecked &&
        alike(consonants(heard), consonants(said)) >= MIN_SOUND_VERSE)) &&
    // Only a possessive.
    (from === to ||
      letters(withoutPossessive(heard)) !== letters(withoutPossessive(said)))
  );
}

/**
 * Whether every place that spells the word is that mishearing. "race" for the
 * title's "Grace" is one of them, and the race Paul ran isn't. Names it doesn't
 * know the model writes with a capital, and lists once.
 */
function isAlwaysMisheard(
  heard: string,
  listed: number,
  passage: readonly Word[],
): boolean {
  const target = letters(heard);
  const places = passage.flatMap((_, i) => {
    const run = runAt(passage, i, target);
    if (!run) return [];
    const before = passage[i - 1];
    return [
      {
        isName: run.some((w) => /\p{Lu}/u.test(w.word)),
        // Where any word has a capital.
        opens: !before || endsSentence(before.word),
      },
    ];
  });
  return (
    places.length <= listed ||
    (places.every((p) => p.isName) && places.some((p) => !p.opens))
  );
}

/**
 * Whether it's the rest of a full name preachers say: "Mike Abendroth" stays,
 * though his guest Abner was called "Abendroth" too.
 * One that sounds nearly the same can be a mistake the sermons share ("Greg
 * Bonson" for Bahnsen).
 */
function isKnownName(
  { heard, said }: Misheard,
  words: readonly Word[],
  start: number,
): boolean {
  const first = words[start - 1]?.word ?? '';
  const isFull = [first, words[start]?.word ?? ''].every((word) =>
    /^\P{L}*\p{Lu}/u.test(word),
  );
  const [from, to] = [consonants(heard), consonants(said)];
  const soundsSame =
    Math.abs(from.length - to.length) <= MAX_ADDED_CONSONANTS &&
    alike(from, to) >= MIN_SOUND_UNKNOWN;
  return (
    isFull &&
    !soundsSame &&
    !endsSentence(first) &&
    sermonsWith(phrase(`${first} ${heard}`)) > 0 &&
    sermonsWith(phrase(`${first} ${said}`)) === 0
  );
}

/** Whether the correction can be trusted for the words from `start` to `end`. */
function isRight(
  fix: Misheard,
  { program }: NonNullable<Evidence>,
  words: readonly Word[],
  start: number,
  end: number,
  isAlways: boolean,
  opens: boolean,
): boolean {
  if (isKnownName(fix, words, start)) return false;
  // Titles have ordinary words as well, but the names are what they settle.
  const name = fix.said.replace(/['’]s$/, '');
  if (
    isAlways &&
    // "Marx and the Gospel of Mark" doesn't say which.
    !spaced([program]).includes(spaced([fix.heard])) &&
    /\p{Lu}/u.test(name) &&
    spaced([program]).includes(spaced([name]))
  ) {
    return true;
  }
  const usages = usage(fix, words, start, end);
  const isName = !opens && /^\P{L}*\p{Lu}/u.test(words[start]?.word ?? '');
  return (
    soundsRight(fix, { isAlways, isName }) ||
    completesQuotation(fix, words, start, end) ||
    (!(isName && !/\p{Lu}/u.test(fix.said)) && isUsualPhrase(fix, usages))
  );
}

/** The `said` words over the time of the ones they replace. */
function replacement(old: readonly Word[], said: string, opens: boolean) {
  const [first, last] = [old[0], old.at(-1)];
  if (!first || !last) return [];
  const texts = said.split(/\s+/);
  if (opens && /^\p{Lu}/u.test(first.word.replace(EDGES, ''))) {
    texts[0] = (texts[0] ?? '').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
  }
  texts[0] = `${first.word.match(/^[^\p{L}\p{N}]+/u)?.[0] ?? ''}${texts[0]}`;
  texts.push(
    `${texts.pop()}${last.word.match(/[^\p{L}\p{M}\p{N}]+$/u)?.[0] ?? ''}`,
  );
  if (texts.length === old.length) {
    return old.map((w, i) => ({ ...w, word: texts[i] ?? w.word }));
  }
  const total = texts.join('').length;
  let done = 0;
  const at = () => first.start + ((last.end - first.start) * done) / total;
  return texts.map((word) => {
    const start = at();
    done += word.length;
    return { word, start, end: done === total ? last.end : at() };
  });
}

/**
 * One speaker's `words` with the corrections that can be trusted, each checked
 * where it was said. `used` are those that changed something.
 */
export function correctMisheard(
  words: readonly Word[],
  misheard: readonly Misheard[],
  evidence: Evidence,
  /** All the words the list was made from. */
  passage: readonly Word[] = words,
  /** The word before them, if they aren't the start of a paragraph. */
  previous?: Word,
): { words: Word[]; used: Set<Misheard> } {
  const plausible = misheard
    .filter((fix) => isPlausible(fix, evidence !== null))
    // Nothing tells which of two answers for one word goes where.
    .filter(({ heard, said }, _, all) =>
      all.every(
        (other) =>
          letters(other.heard) !== letters(heard) ||
          letters(other.said) === letters(said),
      ),
    )
    // "Jim Renahan" before "Renahan".
    .sort((a, b) => b.heard.length - a.heard.length)
    .map((fix, _, all) => ({
      fix,
      isAlways: isAlwaysMisheard(
        fix.heard,
        all.filter((other) => letters(other.heard) === letters(fix.heard))
          .length,
        passage,
      ),
    }));
  const used = new Set<Misheard>();
  const out: Word[] = [];
  for (let i = 0; i < words.length;) {
    const before = words[i - 1] ?? previous;
    const opens = !before || endsSentence(before.word);
    const match = plausible
      .map(({ fix, isAlways }) => ({
        fix,
        isAlways,
        old: runAt(words, i, letters(fix.heard)),
      }))
      .find(
        ({ fix, isAlways, old }) =>
          old &&
          (!evidence ||
            isRight(fix, evidence, words, i, i + old.length, isAlways, opens)),
      );
    const word = words[i];
    if (match?.old) {
      out.push(...replacement(match.old, match.fix.said, opens));
      used.add(match.fix);
      i += match.old.length;
    } else {
      if (word) out.push(word);
      i += 1;
    }
  }
  return { words: out, used };
}

/** The words from `start` that spell `target`, if they're in one sentence. */
function runAt(
  words: readonly Word[],
  start: number,
  target: string,
): Word[] | null {
  let spelled = '';
  for (let i = start; i < words.length; i++) {
    const word = words[i]?.word ?? '';
    const own = letters(word);
    // A dash that stands alone isn't a place to start.
    if (!own && i === start) return null;
    spelled += own;
    if (spelled === target) return words.slice(start, i + 1);
    if (!target.startsWith(spelled) || endsSentence(word)) return null;
  }
  return null;
}

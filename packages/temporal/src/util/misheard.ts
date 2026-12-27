import { diffChars } from 'diff';

import { endsSentence, type Word } from './reword';

// Words the speech model misheard, as the touch-up model lists them. It only
// reads, so a likelier word can be the wrong one ("are you ignorant" became
// "are you arrogant"): `Evidence` decides which are used. Pure;
// touch-up-transcript.ts makes the calls.

export type Misheard = { heard: string; said: string };

/**
 * What a correction needs besides sounding like what it replaces. With
 * `program` (the channel, title and description) or `otherWords` (another
 * speech model's transcript), one of them has to have it too. Null takes the
 * model's word for it, for languages where it was right often enough.
 */
export type Evidence = { program: string; otherWords: readonly Word[] } | null;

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
// How far apart two models can put the same word.
const TIMING_SLACK_SECONDS = 2;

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

function isPlausible({ heard, said }: Misheard): boolean {
  const [from, to] = [letters(heard), letters(said)];
  return (
    PLAIN.test(said) &&
    // "väl signa" and "välsigna" have the same letters.
    spaced([heard]) !== spaced([said]) &&
    Math.min(from.length, to.length) >= MIN_LETTERS &&
    // A wrong chapter or verse would look right.
    digits(from) === digits(to) &&
    !said.split(/\s+/).slice(0, -1).some(endsSentence) &&
    alike(from, to) >= MIN_ALIKE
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

function hasEvidence(
  { heard, said }: Misheard,
  { program, otherWords }: NonNullable<Evidence>,
  start: number,
  end: number,
  isAlways: boolean,
): boolean {
  // Titles have ordinary words as well, but the names are what they settle.
  const name = said.replace(/['’]s$/, '');
  if (
    isAlways &&
    // "Marx and the Gospel of Mark" doesn't say which.
    !spaced([program]).includes(spaced([heard])) &&
    /\p{Lu}/u.test(name) &&
    spaced([program]).includes(spaced([name]))
  ) {
    return true;
  }
  const near = spaced(
    otherWords
      .filter(
        (w) =>
          w.end >= start - TIMING_SLACK_SECONDS &&
          w.start <= end + TIMING_SLACK_SECONDS,
      )
      .map((w) => w.word),
  );
  return (
    near.includes(spaced([said])) &&
    // Both nearby settles nothing, unless one is part of the other.
    (!near.includes(spaced([heard])) ||
      spaced([said]).includes(spaced([heard])))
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
    .filter(isPlausible)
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
            hasEvidence(
              fix,
              evidence,
              old[0]?.start ?? 0,
              old.at(-1)?.end ?? 0,
              isAlways,
            )),
      );
    const word = words[i];
    if (match?.old) {
      const before = words[i - 1] ?? previous;
      const opens = !before || endsSentence(before.word);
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

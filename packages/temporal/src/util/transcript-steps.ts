import { diffArrays } from 'diff';

// What each step of the pipeline changed in a transcript, for the dashboard's
// Transcript Steps page. Pure: the steps' texts come from the files they left.

/** `step` turned `from` into `to`; either is empty for an insertion or removal. */
export type StepChange = { step: number; from: string; to: string };

/** One word of the final transcript, or where words were removed (`text: ''`). */
export type StepWord = { text: string; changes: StepChange[] };

export type StepParagraph<P> = P & { words: StepWord[] };

// Most words one side of a respelling can have ("3 28" and "3:28").
const MAX_JOINED = 4;
// Two unrelated texts would take minutes to line up.
const DIFF_TIMEOUT_MS = 3000;

/** A word as compared: only its letters and digits, unless it has none. */
function key(word: string): string {
  const letters = word
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
  return letters || word;
}

/** How many words of each list spell the same, from their starts. */
function sameLetters(a: readonly string[], b: readonly string[]) {
  for (let size = 2; size <= 2 * MAX_JOINED; size++) {
    for (let i = 1; i < size; i++) {
      const j = size - i;
      if (i > Math.min(MAX_JOINED, a.length)) break;
      if (j > Math.min(MAX_JOINED, b.length)) continue;
      if (a.slice(0, i).join('') === b.slice(0, j).join('')) return { i, j };
    }
  }
  return null;
}

/** `words` after a step that left `next`, and how many places it changed. */
function applyStep(
  words: readonly StepWord[],
  next: readonly string[],
  step: number,
): { words: StepWord[]; count: number } {
  const out: StepWord[] = [];
  let count = 0;
  let at = 0;
  /** The next `n` words, with the removals of earlier steps left in place. */
  const take = (n: number) => {
    const taken: StepWord[] = [];
    while (taken.length < n) {
      const word = words[at++];
      if (!word) break;
      (word.text ? taken : out).push(word);
    }
    return taken;
  };
  const respell = (old: StepWord[], spelled: readonly string[]) => {
    const from = old.map((w) => w.text).join(' ');
    const to = spelled.join(' ');
    const changes = old.flatMap((w) => w.changes);
    if (from !== to) {
      changes.push({ step, from, to });
      count += 1;
    }
    out.push({ text: spelled[0] ?? '', changes });
    // One word that became several: only the first shows the change.
    for (const text of spelled.slice(1)) out.push({ text, changes: [] });
  };

  let position = 0;
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    let i = 0;
    let j = 0;
    for (;;) {
      const same = sameLetters(removed.slice(i), added.slice(j).map(key));
      if (!same) break;
      respell(take(same.i), added.slice(j, j + same.j));
      i += same.i;
      j += same.j;
    }
    const from = take(removed.length - i)
      .map((w) => w.text)
      .join(' ');
    const rest = added.slice(j);
    if (from || rest.length > 0) count += 1;
    if (from) out.push({ text: '', changes: [{ step, from, to: '' }] });
    for (const text of rest) {
      out.push({ text, changes: [{ step, from: '', to: text }] });
    }
    removed = [];
    added = [];
  };

  const live = words.filter((w) => w.text).map((w) => key(w.text));
  const diff = diffArrays(live, next.map(key), {
    timeout: DIFF_TIMEOUT_MS,
  }) ?? [
    { value: live, removed: true, added: false, count: live.length },
    { value: next.map(key), removed: false, added: true, count: next.length },
  ];
  for (const change of diff) {
    if (change.removed) {
      removed.push(...change.value);
    } else if (change.added) {
      added.push(...next.slice(position, position + change.value.length));
      position += change.value.length;
    } else {
      flush();
      for (const _ of change.value) {
        respell(take(1), [next[position++] ?? '']);
      }
    }
  }
  flush();
  out.push(...words.slice(at));
  return { words: out, count };
}

export const splitWords = (text: string) => text.split(/\s+/).filter(Boolean);

/**
 * The final `paragraphs` with every change that led to them. `texts` are the
 * words before each step, in order; `counts` has the changes each one made.
 */
export function traceSteps<P extends { text: string }>(
  texts: ReadonlyArray<readonly string[]>,
  paragraphs: readonly P[],
): { paragraphs: Array<StepParagraph<P>>; counts: number[] } {
  const final = paragraphs.map((p) => splitWords(p.text));
  const [first = final.flat(), ...later] = texts;
  let words: StepWord[] = first.map((text) => ({ text, changes: [] }));
  const counts: number[] = [];
  if (texts.length > 0) {
    for (const [step, next] of [...later, final.flat()].entries()) {
      const result = applyStep(words, next, step);
      words = result.words;
      counts.push(result.count);
    }
  }

  let at = 0;
  const out = paragraphs.map((paragraph, i) => {
    const own: StepWord[] = [];
    let left = final[i]?.length ?? 0;
    while (at < words.length && left > 0) {
      const word = words[at++];
      if (!word) break;
      own.push(word);
      if (word.text) left -= 1;
    }
    // What was removed after the last word belongs to the last paragraph.
    if (i === paragraphs.length - 1) own.push(...words.slice(at));
    return { ...paragraph, words: own };
  });
  return { paragraphs: out, counts };
}

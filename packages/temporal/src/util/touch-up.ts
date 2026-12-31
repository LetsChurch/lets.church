import { diffArrays } from 'diff';

import { endsSentence, type Word } from './reword';

// Take a model's copyedit of a transcript passage without trusting it with the
// words: only punctuation, capitals and the colon in "3:28" can change. Pure;
// touch-up-transcript.ts makes the calls and stores the result.

// As PARAGRAPH_TARGET_CHARS in services/transcribe, whose
// split_punctuated_segments makes paragraphs the same way.
const PARAGRAPH_TARGET_CHARS = 200;

const EDGE_MARKS = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
// Marks the model may put at the end of a word. Quotation marks aren't among
// them: it only sees one passage, so it can open one that never closes.
const EDITABLE = /[.,;:?!…–—।॥۔؟،؛።፧፣፤։။၊។៕。｡！？、，-]+/gu;
const marksOf = (text: string) => (text.match(EDITABLE) ?? []).join('');
// Also "l'hébreu", which Whisper gives as "l" and "'hébreu".
const JOINED = /(?<=\d):(?=\d)|(?<=\p{L})'(?=\p{L})/u;

/** A word as compared: without the marks around it, "3:28" and "it's" in two. */
function parts(word: string): string[] {
  return word
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .split(JOINED)
    .map((part) => part.replace(EDGE_MARKS, ''))
    .filter(Boolean);
}

/**
 * The edited spelling of `old`, which has the same letters: its capitals and
 * closing marks, with any other marks (quotes, brackets, "$") as they were.
 */
function edit(old: string, edited: string): string {
  const core = (word: string) => word.replace(EDGE_MARKS, '');
  const [oldCore, newCore] = [core(old), core(edited)];
  const at = old.indexOf(oldCore);
  const before = old.slice(0, at);
  const after = old.slice(at + oldCore.length);
  const editedAfter = edited.slice(edited.indexOf(newCore) + newCore.length);
  const marks = marksOf(editedAfter);
  const kept = after.replace(EDITABLE, '');
  // A mark stays on its side of what's kept: "100%." and "(so)." but "so.)".
  // A new one goes inside a closing quotation mark and after anything else.
  const inside = marksOf(after)
    ? after.search(EDITABLE) === 0
    : /^["”]/.test(kept);
  const ending =
    marks === marksOf(after) ? after : inside ? marks + kept : kept + marks;
  // A straight or curly apostrophe is the transcript's choice.
  const letters = [...newCore]
    .map((c, i) => (/['‘’]/.test(c) ? ([...oldCore][i] ?? c) : c))
    .join('');
  return before + letters + ending;
}

/**
 * The words of the edit, without marks that stand alone. Where the transcript
 * has none, `loose` tells what they were: "God — the" has a dash after "God".
 */
function splitEdit(edited: string): { newWords: string[]; loose: string[] } {
  const newWords: string[] = [];
  const loose: string[] = [];
  for (const token of edited.split(/\s+/)) {
    if (parts(token).length > 0) {
      newWords.push(token);
      loose.push('');
    } else if (newWords.length > 0) {
      loose[newWords.length - 1] += marksOf(token);
    }
  }
  return { newWords, loose };
}

/**
 * `spelling` with the mark that stands alone after it. Transcripts have no
 * dashes between words, so a comma stands in for one, unless `old` ends in it.
 */
function attach(spelling: string, mark: string, old: string): string {
  const closing = (word: string) =>
    marksOf(word.match(/[\p{P}\p{S}]+$/u)?.[0] ?? '');
  if (!mark || closing(spelling)) return spelling;
  if (!/^[–—-]+$/.test(mark)) return spelling + mark;
  return spelling + (/[–—-]/.test(closing(old)) ? closing(old) : ',');
}

/**
 * `words` with the punctuation and capitals of `edited`. A word the edit
 * changed, dropped or added is left as it was. `matched` is the share of words
 * the edit still has.
 */
export function applyTouchUp<T extends Word>(
  words: readonly T[],
  edited: string,
): { words: T[]; matched: number } {
  const { newWords, loose } = splitEdit(edited);
  const flatten = (list: readonly string[]) =>
    list.flatMap((word, at) => parts(word).map((part) => ({ part, at })));
  const from = flatten(words.map((w) => w.word));
  const to = flatten(newWords);

  // For each part of the edit, the part of the transcript it is.
  const source = new Map<number, number>();
  let i = 0;
  let j = 0;
  for (const change of diffArrays(
    from.map((p) => p.part),
    to.map((p) => p.part),
  )) {
    const count = change.value.length;
    if (!change.added && !change.removed) {
      for (let k = 0; k < count; k++) source.set(j + k, i + k);
    }
    if (!change.added) i += count;
    if (!change.removed) j += count;
  }

  /** The positions of each word's parts. */
  const partsOf = (list: typeof from) => {
    const out = new Map<number, number[]>();
    for (const [k, { at }] of list.entries()) {
      out.set(at, [...(out.get(at) ?? []), k]);
    }
    return out;
  };
  const oldParts = partsOf(from);
  const out: Array<T | null> = [...words];
  for (const [at, keys] of partsOf(to)) {
    const sources = keys.map((k) => source.get(k));
    const first = sources[0];
    if (first === undefined) continue;
    if (sources.some((s, k) => s !== first + k)) continue;
    const start = from[first]?.at ?? 0;
    const end = from[first + keys.length - 1]?.at ?? 0;
    // Only whole words: not the "3" of a "3:28" the edit took apart.
    let covered = 0;
    for (let w = start; w <= end; w++) covered += oldParts.get(w)?.length ?? 0;
    if (covered !== keys.length) continue;
    const [head, last] = [words[start], words[end]];
    if (!head || !last || !newWords[at]) continue;
    const next = words[end + 1];
    const alone = next !== undefined && parts(next.word).length === 0;
    const spelling = attach(
      newWords[at],
      alone ? '' : (loose[at] ?? ''),
      last.word,
    );
    if (start === end) {
      out[start] = { ...head, word: edit(head.word, spelling) };
    } else {
      // "3 28" became "3:28": one word, said over both.
      out[start] = {
        ...head,
        word: spelling.replace(/^[^\p{L}\p{N}]+|["”’)\]*_]+$/gu, ''),
        end: last.end,
      };
      out.fill(null, start + 1, end + 1);
    }
  }
  return {
    words: out.filter((w) => w !== null),
    matched: from.length === 0 ? 1 : source.size / from.length,
  };
}

/** Cut one speaker's words into paragraphs, at sentence ends. */
export function cutParagraphs<T extends Word>(words: readonly T[]): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let length = 0;
  for (const word of words) {
    current.push(word);
    length += word.word.length + 1;
    if (length > PARAGRAPH_TARGET_CHARS && endsSentence(word.word)) {
      out.push(current);
      current = [];
      length = 0;
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

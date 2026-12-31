import { randomUUID } from 'node:crypto';

import { diffArrays } from 'diff';
import { groupBy } from 'es-toolkit';

import { MAX_PARAGRAPH_CHARS } from './paragraphs';

// Put a new transcription's words into an upload's existing paragraphs, so
// everything attached to those paragraphs (annotations, speaker labels) stays.
// Pure: retranscribe-upload.ts reads and writes the database.

export type Word = { word: string; start: number; end: number };

export type RewordParagraph = {
  /** Null for a paragraph this adds, where the old transcript had a gap. */
  id: string | null;
  start: number;
  end: number;
  speaker: string | null;
  speakerEmbedding: number[] | null;
  words: Word[];
};

export type RewordAnnotation = {
  id: string;
  paragraphId: string;
  /** Null for annotations on a whole paragraph (OUTLINE). */
  startWord: number | null;
  endWord: number | null;
  /** BIBLE is only kept on words with the same book and numbers. */
  kind?: string;
};

/** Old words that aren't in the new transcript, and when they were said. */
export type LostSpeech = { words: string[]; start: number; end: number };

// Array's own needs lib es2023, which not every package that compiles this has.
function findLastIndex<T>(items: readonly T[], matches: (item: T) => boolean) {
  let i = items.length - 1;
  while (i >= 0 && !matches(items[i] as T)) i--;
  return i;
}

export type RewordStats = {
  oldWords: number;
  newWords: number;
  /** Share of the old words that are also in the new transcript. */
  matched: number;
  annotations: number;
  lost: number;
  droppedPassages: number;
  addedParagraphs: number;
  removedParagraphs: number;
};

export type RewordResult = {
  paragraphs: RewordParagraph[];
  annotations: RewordAnnotation[];
  /** What each annotation that couldn't be moved covered. */
  lost: LostSpeech[];
  /** Whole passages and paragraphs the new transcript leaves out. */
  dropped: LostSpeech[];
  /** New paragraphs with the end of an old one, cut off by speech it lacked. */
  parts: Array<{ id: string; of: string }>;
  stats: RewordStats;
};

/** The two transcripts can't be lined up; nothing should be replaced. */
export class RewordError extends Error {}

const UNITS =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const ORDINALS =
  'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth'.split(
    ' ',
  );
const NUMBERS = new Map<string, string>([
  ...UNITS.map((w, i) => [w, String(i)] as const),
  ...ORDINALS.map((w, i) => [w, String(i + 1)] as const),
  ...TENS.flatMap((w, i) => [
    [w, String((i + 2) * 10)] as const,
    [w.replace(/y$/, 'ieth'), String((i + 2) * 10)] as const,
    // "thirty-three" is one word without its hyphen.
    ...UNITS.slice(1, 10).map(
      (u, j) => [w + u, String((i + 2) * 10 + j + 1)] as const,
    ),
  ]),
]);

/**
 * A word as compared: lowercase, no punctuation, numbers as digits, because
 * one model writes "2 Timothy 3:16" and the other "Second Timothy three".
 */
export function normalizeWord(word: string): string {
  const bare = word
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
  return NUMBERS.get(bare) ?? bare.replace(/^(\d+)(?:st|nd|rd|th)$/, '$1');
}

/** Normalized words with "3:16" split and "thirty three" joined. */
export function normalizeWords(words: readonly string[]): string[] {
  const out: string[] = [];
  for (const word of words) {
    for (const part of word.split(/(?<=\d)\s*[.:]\s*(?=\d)/)) {
      const token = normalizeWord(part);
      const previous = out.at(-1);
      if (!token) continue;
      if (previous && /^[2-9]0$/.test(previous) && /^[1-9]$/.test(token)) {
        out[out.length - 1] = String(Number(previous) + Number(token));
      } else {
        out.push(token);
      }
    }
  }
  return out;
}

/**
 * The numbers in some words, in the parts they're said in, so that "119:28",
 * "one hundred and nineteen twenty-eight" and "one nineteen verse 28" are the
 * same: 1, 19, 20, 8. Numbers with other words between them are in separate
 * runs.
 */
function spokenNumbers(words: readonly string[]): number[][] {
  const runs: number[][] = [[]];
  // The run that "hundred" just ended, until a number after it or another word.
  let round: number[] | null = null;
  for (const part of words.flatMap((w) =>
    // Whisper can run the two together, as in "John 1010".
    w.split(/(?<=\d)\D+(?=\d)|-|(?<=^\d\d)(?=\d\d\D*$)/),
  )) {
    const token = normalizeWord(part);
    const run = runs.at(-1) as number[];
    if (token === 'hundred') {
      const count = run.at(-1) ?? 0;
      if (count >= 1 && count <= 9) run[run.length - 1] = count * 100;
      else run.push(100);
      round = run;
    } else if (/^\d+$/.test(token)) {
      let rest = Number(token);
      if (round && rest < 100) {
        round[round.length - 1] = (round.at(-1) ?? 0) / 100;
      }
      round = null;
      if (rest > 100 && rest < 1000 && rest % 100 > 0) {
        run.push(Math.floor(rest / 100));
        rest %= 100;
      }
      if (rest > 20 && rest < 100) {
        run.push(rest - (rest % 10));
        rest %= 10;
      }
      if (rest > 0) run.push(rest);
    } else if (token) {
      if (token !== 'and') round = null;
      runs.push([]);
    }
  }
  return runs;
}

/** Whether `after` has the numbers in `before`, and not as part of others. */
function keepsNumbers(before: readonly string[], after: readonly string[]) {
  const wanted = spokenNumbers(before).flat().join();
  const runs = spokenNumbers(after);
  return runs.some((_, from) =>
    runs.some(
      (_, to) =>
        runs
          .slice(from, to + 1)
          .flat()
          .join() === wanted,
    ),
  );
}

const BOOKS = new Set(
  'genesis exodus leviticus numbers deuteronomy joshua judges ruth samuel kings chronicles ezra nehemiah esther job psalm proverb ecclesiastes song isaiah jeremiah lamentations ezekiel daniel hosea joel amos obadiah jonah micah nahum habakkuk zephaniah haggai zechariah malachi matthew mark luke john acts romans corinthians galatians ephesians philippians colossians thessalonians timothy titus philemon hebrews james peter jude revelation'.split(
    ' ',
  ),
);

function booksIn(words: readonly string[]): string[] {
  return normalizeWords(words)
    .map((w) => w.replace(/^(psalm|proverb|revelation)s$/, '$1'))
    .filter((w) => BOOKS.has(w));
}

/**
 * Whether a Bible reference is still to the same verse, as far as the words
 * say. A book that's only spelled differently isn't the name of another one.
 */
function sameReference(before: readonly string[], after: readonly string[]) {
  const [old, now] = [booksIn(before), booksIn(after)];
  const otherBook =
    old.some((b) => !now.includes(b)) && now.some((b) => !old.includes(b));
  return !otherBook && keepsNumbers(before, after);
}

/** Share of `needle`'s words that appear, in order, in `haystack`. */
export function coverage(
  needle: readonly string[],
  haystack: readonly string[],
): number {
  const wanted = normalizeWords(needle);
  if (wanted.length === 0) return 0;
  const kept = diffArrays(wanted, normalizeWords(haystack))
    .filter((c) => !c.added && !c.removed)
    .reduce((n, c) => n + c.value.length, 0);
  return kept / wanted.length;
}

/** 0 to 1: how alike two spellings are, by shared letter pairs. */
function similarity(a: string, b: string): number {
  const pairs = (s: string) =>
    Array.from({ length: Math.max(0, s.length - 1) }, (_, i) =>
      s.slice(i, i + 2),
    );
  const left = pairs(a);
  const right = pairs(b);
  if (left.length === 0 || right.length === 0) return a === b ? 1 : 0;
  const total = left.length + right.length;
  let shared = 0;
  for (const pair of left) {
    const at = right.indexOf(pair);
    if (at === -1) continue;
    right.splice(at, 1);
    shared += 1;
  }
  return (2 * shared) / total;
}

// Share of a span's words the new words must contain.
export const MIN_COVERAGE = 0.6;
// Below that, a respelling of the same sounds ("Colasse" to "Colossae") still
// counts; a different word doesn't.
const MIN_SIMILARITY = 0.4;
// A highlight doesn't stretch over more new words than this in one place.
const MAX_INSERTED_WORDS = 6;
// Below this, the two transcripts aren't of the same speech.
const MIN_MATCHED = 0.5;
// The two models time the same word within this: of 13,041 words that matched by
// text in seven seed sermons, 14 were further apart, most of them mismatches.
const SAME_TIME_SECONDS = 3;
// New words between old ones this far apart fill a hole Whisper left.
const GAP_SECONDS = 10;
// This many old words replaced by almost nothing is a skipped passage, not two
// ways of hearing it.
const DROPPED_WORDS = 8;
const GAP_PARAGRAPH_CHARS = 400;
// Also Hindi's, Urdu's, Arabic's, Amharic's, Armenian's and full-width marks.
// All that the worker ends sentences with (services/transcribe/src/segmentation.py).
const SENTENCE_END = /[.!?…।॥۔؟።፧։။។៕。｡！？][\p{Pe}\p{Pf}"']*$/u;

// "J. C. Ryle", "Dr. Sproul" and "9 a.m."; the same list as in
// services/transcribe/src/punctuation.py. "I." alone is the pronoun.
const ABBREVIATION =
  /^(?:[A-HJ-Z]\.|(?:[A-Za-z]\.){2,}|(?:Dr|Mr|Mrs|Ms|St|Rev|Jr|Sr|vs)\.)$/;

export const endsSentence = (word: string) =>
  SENTENCE_END.test(word) && !ABBREVIATION.test(word);

/** One aligned stretch: old words [i1, i2) became new words [j1, j2). */
type Stretch = {
  equal: boolean;
  i1: number;
  i2: number;
  j1: number;
  j2: number;
};

/**
 * Line up two runs of words by their text. `timed` also asks for the same time:
 * without it, the first "and" after a passage Whisper skipped matches the first
 * one in that passage.
 */
function align(
  before: readonly Word[],
  after: readonly Word[],
  timed: boolean,
): Stretch[] {
  const token = ({ word, start }: Word) => ({
    text: normalizeWord(word),
    start,
  });
  const changes = diffArrays(before.map(token), after.map(token), {
    timeout: 30_000,
    comparator: (a, b) =>
      a.text === b.text &&
      (!timed || Math.abs(a.start - b.start) <= SAME_TIME_SECONDS),
  });
  if (!changes) throw new RewordError('the transcripts are too different');
  const out: Stretch[] = [];
  let i = 0;
  let j = 0;
  for (const change of changes) {
    const n = change.value.length;
    const equal = !change.added && !change.removed;
    const di = change.added ? 0 : n;
    const dj = change.removed ? 0 : n;
    const last = out.at(-1);
    if (last && !equal && !last.equal) {
      last.i2 += di;
      last.j2 += dj;
    } else {
      out.push({ equal, i1: i, i2: i + di, j1: j, j2: j + dj });
    }
    i += di;
    j += dj;
  }
  return out;
}

/**
 * Split a replaced stretch around the holes the old transcript has in it
 * between two pieces, where there's new speech in them. The words at a
 * hole's edges are often heard differently too, and without this they and the
 * speech in the hole would be one replacement.
 */
function cutAtHole(
  stretch: Stretch,
  old: ReadonlyArray<Word & { index: number }>,
  words: readonly Word[],
): Stretch[] {
  const { equal, i1, i2, j1, j2 } = stretch;
  if (equal || j1 === j2) return [stretch];
  const middle = (w: Word) => (w.start + w.end) / 2;
  // The hole with the most speech in it, not the longest: the silence after the
  // last word has no end.
  let hole = { at: -1, from: 0, to: 0, spoken: 0 };
  let from = j1;
  for (let i = i1; i <= i2; i++) {
    const before = old[i - 1];
    const after = old[i];
    if (before && after && before.index === after.index) continue;
    const start = before?.end ?? 0;
    const end = after?.start ?? Number.POSITIVE_INFINITY;
    if (end - start < GAP_SECONDS) continue;
    while (from < j2 && middle(words[from] as Word) < start) from += 1;
    let to = from;
    while (to < j2 && middle(words[to] as Word) < end) to += 1;
    if (from === to) continue;
    const spoken = (words[to - 1]?.end ?? 0) - (words[from]?.start ?? 0);
    if (spoken > hole.spoken) hole = { at: i, from, to, spoken };
  }
  if (hole.spoken < GAP_SECONDS / 2) return [stretch];
  const { at, to } = hole;
  return [
    ...cutAtHole({ equal, i1, i2: at, j1, j2: hole.from }, old, words),
    { equal, i1: at, i2: at, j1: hole.from, j2: to },
    ...cutAtHole({ equal, i1: at, i2, j1: to, j2 }, old, words),
  ].filter((s) => s.i1 < s.i2 || s.j1 < s.j2);
}

/** Line up by text alone what's left on both sides of a stretch. */
function alignRest(
  stretch: Stretch,
  old: readonly Word[],
  words: readonly Word[],
): Stretch[] {
  const { equal, i1, i2, j1, j2 } = stretch;
  if (equal || i1 === i2 || j1 === j2) return [stretch];
  return align(old.slice(i1, i2), words.slice(j1, j2), false).map((s) => ({
    equal: s.equal,
    i1: s.i1 + i1,
    i2: s.i2 + i1,
    j1: s.j1 + j1,
    j2: s.j2 + j1,
  }));
}

/** Cut a run of words into paragraphs at sentence ends. */
function splitGap(words: Word[]): Word[][] {
  const out: Word[][] = [];
  let current: Word[] = [];
  let length = 0;
  for (const word of words) {
    current.push(word);
    length += word.word.length + 1;
    if (
      (length >= GAP_PARAGRAPH_CHARS && endsSentence(word.word)) ||
      length >= MAX_PARAGRAPH_CHARS - 100
    ) {
      out.push(current);
      current = [];
      length = 0;
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

export const wordsText = (words: readonly Word[]) =>
  words.map((w) => w.word).join(' ');

type Piece = RewordParagraph & { id: string };

/**
 * Cut the paragraphs at their long silences, where the old transcript may have
 * skipped someone, or at the `only` ones named. An annotation across a silence
 * keeps its paragraph whole.
 */
function cutAtSilences(
  paragraphs: readonly Piece[],
  annotations: readonly RewordAnnotation[],
  only?: ReadonlySet<string>,
) {
  const pieces: Piece[] = [];
  /** The silence before each piece that isn't its paragraph's first. */
  const silences = new Map<string, string>();
  /** The paragraph each piece is from. */
  const origin = new Map<string, string>();
  const moved: RewordAnnotation[] = [];
  const own = groupBy(annotations, (a) => a.paragraphId);
  for (const paragraph of paragraphs) {
    const inside = own[paragraph.id] ?? [];
    const cuts = [0];
    for (let i = 1; i < paragraph.words.length; i++) {
      const silence =
        (paragraph.words[i]?.start ?? 0) - (paragraph.words[i - 1]?.end ?? 0);
      if (
        silence >= GAP_SECONDS &&
        (!only || only.has(`${paragraph.id}:${i}`)) &&
        !inside.some((a) => (a.startWord ?? i) < i && (a.endWord ?? i) > i)
      ) {
        cuts.push(i);
      }
    }
    const ids = cuts.map((_, n) => (n === 0 ? paragraph.id : randomUUID()));
    for (const [n, from] of cuts.entries()) {
      const id = ids[n] as string;
      const words = paragraph.words.slice(from, cuts[n + 1]);
      origin.set(id, paragraph.id);
      if (n > 0) silences.set(id, `${paragraph.id}:${from}`);
      pieces.push({
        ...paragraph,
        id,
        start: n === 0 ? paragraph.start : (words[0]?.start ?? 0),
        end: n === cuts.length - 1 ? paragraph.end : (words.at(-1)?.end ?? 0),
        words,
      });
    }
    for (const a of inside) {
      const n = findLastIndex(cuts, (from) => from <= (a.startWord ?? 0));
      const from = cuts[n] as number;
      moved.push({
        ...a,
        paragraphId: ids[n] as string,
        startWord: a.startWord === null ? null : a.startWord - from,
        endWord: a.endWord === null ? null : a.endWord - from,
      });
    }
  }
  return { pieces, origin, silences, annotations: moved };
}

/**
 * Replace the paragraphs' words with `words`, keeping the paragraphs, and move
 * each annotation's word range to the same speech. Annotations whose speech
 * isn't in the new words are `lost`. Throws RewordError when the transcripts
 * don't line up.
 */
export function reword(
  paragraphs: readonly Piece[],
  annotations: readonly RewordAnnotation[],
  words: readonly Word[],
): RewordResult {
  const old = paragraphs.flatMap((p) => p.words);
  if (old.length === 0 || words.length === 0) {
    throw new RewordError('a transcript has no words');
  }
  const stretches = align(old, words, true);
  // Cut at every long silence to see which have new speech in them, then only
  // at those: a cut puts a word heard differently on one side of it by its
  // time, which can be the wrong side of an annotation.
  const every = cutAtSilences(paragraphs, annotations);
  const trial = fit(paragraphs, annotations, words, stretches, every);
  const { result } =
    trial.filled.size === every.silences.size
      ? trial
      : fit(
          paragraphs,
          annotations,
          words,
          stretches,
          cutAtSilences(paragraphs, annotations, trial.filled),
        );
  for (const { start, words: content } of result.paragraphs) {
    const { length } = wordsText(content);
    if (length > MAX_PARAGRAPH_CHARS) {
      throw new RewordError(
        `a paragraph at ${Math.round(start)}s would grow to ${length} characters`,
      );
    }
  }
  return result;
}

function fit(
  paragraphs: readonly Piece[],
  annotations: readonly RewordAnnotation[],
  words: readonly Word[],
  stretches: readonly Stretch[],
  cut: ReturnType<typeof cutAtSilences>,
): { result: RewordResult; filled: Set<string> } {
  const fitted = rewordPieces(cut.pieces, cut.annotations, words, stretches);

  // Put a paragraph's pieces back together, unless new speech is between them.
  const out: RewordParagraph[] = [];
  const parts: RewordResult['parts'] = [];
  const homes = new Map<string, { id: string; shift: number }>();
  const used = new Set<string>();
  /** The silences with new speech in them. */
  const filled = new Set(
    fitted.filled.flatMap(
      (index) => cut.silences.get(cut.pieces[index + 1]?.id ?? '') ?? [],
    ),
  );
  let open: string | null = null;
  for (const piece of fitted.paragraphs) {
    const of = piece.id === null ? null : (cut.origin.get(piece.id) as string);
    const last = out.at(-1);
    if (piece.id !== null && of !== null) {
      if (last?.id && of === open) {
        homes.set(piece.id, { id: last.id, shift: last.words.length });
        last.words = [...last.words, ...piece.words];
        last.end = piece.end;
        continue;
      }
      const id: string = used.has(of) ? piece.id : of;
      if (id !== of) parts.push({ id, of });
      used.add(of);
      homes.set(piece.id, { id, shift: 0 });
      out.push({ ...piece, id });
    } else {
      out.push(piece);
    }
    open = of;
  }
  const before = new Map(annotations.map((a) => [a.id, a.paragraphId]));
  const placed = fitted.annotations.map((a): RewordAnnotation => {
    const { id, shift } = homes.get(a.paragraphId) as {
      id: string;
      shift: number;
    };
    return {
      ...a,
      paragraphId: id,
      startWord: a.startWord === null ? null : a.startWord + shift,
      endWord: a.endWord === null ? null : a.endWord + shift,
    };
  });
  // The page shows one heading for a paragraph, so one that moves to another
  // with its own has no place.
  const byId = new Map(paragraphs.map((p) => [p.id, p]));
  const isOwn = (a: RewordAnnotation) => before.get(a.id) === a.paragraphId;
  const headed = new Set(
    placed
      .filter((a) => a.startWord === null && isOwn(a))
      .map((a) => a.paragraphId),
  );
  const lost = [...fitted.lost];
  const kept = placed.filter((a) => {
    if (a.startWord !== null || isOwn(a)) return true;
    if (headed.has(a.paragraphId)) {
      lost.push(speech(byId.get(before.get(a.id) ?? '')?.words ?? []));
      return false;
    }
    headed.add(a.paragraphId);
    return true;
  });
  const result: RewordResult = {
    paragraphs: out,
    annotations: kept,
    lost,
    dropped: fitted.dropped,
    parts,
    stats: {
      ...fitted.stats,
      annotations: annotations.length,
      lost: lost.length,
      droppedPassages: fitted.dropped.length,
      addedParagraphs: parts.length + out.filter((p) => p.id === null).length,
      removedParagraphs: paragraphs.filter((p) => !used.has(p.id)).length,
    },
  };
  return { result, filled };
}

/** `reword` for pieces, which are kept or removed as if they were paragraphs. */
function rewordPieces(
  paragraphs: readonly Piece[],
  annotations: readonly RewordAnnotation[],
  words: readonly Word[],
  timed: readonly Stretch[],
) {
  const old = paragraphs.flatMap((p, index) =>
    p.words.map((word) => ({ ...word, index })),
  );
  const stretches = timed
    .flatMap((s) => cutAtHole(s, old, words))
    .flatMap((s) => alignRest(s, old, words));
  const matchedWords = stretches.reduce(
    (n, s) => n + (s.equal ? s.i2 - s.i1 : 0),
    0,
  );
  const matched = matchedWords / old.length;
  if (matched < MIN_MATCHED) {
    throw new RewordError(
      `only ${Math.round(matched * 100)}% of the old words are in the new transcript`,
    );
  }

  // Where each old word went. A replaced run maps proportionally.
  const target = new Map<
    number,
    { from: number; to: number; equal: boolean }
  >();
  // Which paragraph each new word joins. Matched words follow their old word,
  // so an annotation never leaves its paragraph.
  const joined: Array<Word[]> = paragraphs.map(() => []);
  const position: Array<{ paragraph: number; index: number } | null> = [];
  const gaps = new Map<number, Word[][]>();
  const place = (paragraph: number, word: Word) => {
    const bucket = joined[paragraph] as Word[];
    position.push({ paragraph, index: bucket.length });
    bucket.push(word);
  };

  const dropped: LostSpeech[] = [];

  for (const { equal, i1, i2, j1, j2 } of stretches) {
    const di = i2 - i1;
    const dj = j2 - j1;
    if (!equal && di - dj >= DROPPED_WORDS && dj < di / 2) {
      dropped.push(speech(old.slice(i1, i2)));
    }
    if (equal) {
      for (let k = 0; k < di; k++) {
        target.set(i1 + k, { from: j1 + k, to: j1 + k + 1, equal: true });
        place(old[i1 + k]?.index as number, words[j1 + k] as Word);
      }
      continue;
    }
    if (dj === 0) continue;
    for (let k = 0; k < di; k++) {
      const from = j1 + Math.floor((k * dj) / di);
      target.set(i1 + k, {
        from,
        to: Math.max(from + 1, j1 + Math.floor(((k + 1) * dj) / di)),
        equal: false,
      });
    }

    const before = old[i1 - 1];
    const after = old[i2];
    const first = before?.index ?? 0;
    const last = after?.index ?? paragraphs.length - 1;
    const run = words.slice(j1, j2);
    // Speech with nothing where the old transcript has a hole between two
    // paragraphs, or before the first or after the last.
    const holeStart = before?.end ?? 0;
    const holeEnd = after?.start ?? Number.POSITIVE_INFINITY;
    const spoken = (run.at(-1)?.end ?? 0) - (run[0]?.start ?? 0);
    if (
      di === 0 &&
      (first !== last || !before || !after) &&
      holeEnd - holeStart >= GAP_SECONDS &&
      spoken >= GAP_SECONDS / 2
    ) {
      // One boundary can have more than one run: a word at its edge that
      // matched elsewhere leaves some on either side of the hole.
      const at = before ? first : -1;
      gaps.set(at, [...(gaps.get(at) ?? []), ...splitGap(run)]);
      for (const _ of run) position.push(null);
      continue;
    }
    // Otherwise they join the paragraph being spoken at the time, going only
    // forward.
    let paragraph = first;
    for (const word of run) {
      const middle = (word.start + word.end) / 2;
      while (
        paragraph < last &&
        (paragraphs[paragraph + 1]?.start ?? Number.POSITIVE_INFINITY) <= middle
      ) {
        paragraph += 1;
      }
      place(paragraph, word);
    }
  }

  // A paragraph with nothing left is worth another listen however short it is.
  for (const [index, paragraph] of paragraphs.entries()) {
    if (joined[index]?.length === 0 && paragraph.words.length > 0) {
      dropped.push(speech(paragraph.words));
    }
  }

  // Build the paragraphs, leaving out ones with no words left (speech Whisper
  // made up) and adding the filled gaps.
  const result: RewordParagraph[] = [];
  const build = (base: RewordParagraph, content: Word[]) => {
    // Field by field: callers pass whole rows, and the row's other columns
    // (its text, above all) describe the old words.
    result.push({
      id: base.id,
      speaker: base.speaker,
      speakerEmbedding: base.speakerEmbedding,
      start: content[0]?.start ?? base.start,
      end: content.at(-1)?.end ?? base.end,
      words: content,
    });
  };
  // The same person on both sides doesn't say who is speaking: the old
  // transcript may have skipped someone else's whole turn.
  const [first] = paragraphs;
  const known = paragraphs.every((p) => p.speaker === first?.speaker)
    ? first
    : null;
  const addGap = (after: number) => {
    for (const content of gaps.get(after) ?? []) {
      build(
        {
          id: null,
          start: 0,
          end: 0,
          speaker: known?.speaker ?? null,
          speakerEmbedding: known?.speakerEmbedding ?? null,
          words: [],
        },
        content,
      );
    }
  };
  addGap(-1);
  for (const [index, paragraph] of paragraphs.entries()) {
    const content = joined[index] as Word[];
    if (content.length > 0) build(paragraph, content);
    addGap(index);
  }

  // Move the annotations.
  const indexOf = new Map(paragraphs.map((p, i) => [p.id, i]));
  const offsets: number[] = [];
  let offset = 0;
  for (const paragraph of paragraphs) {
    offsets.push(offset);
    offset += paragraph.words.length;
  }
  const kept: RewordAnnotation[] = [];
  const lost: LostSpeech[] = [];
  for (const annotation of annotations) {
    const index = indexOf.get(annotation.paragraphId);
    if (index === undefined) continue;
    if (annotation.startWord === null || annotation.endWord === null) {
      // A chapter heading on a paragraph that's gone opens the next one.
      const at = joined.findIndex((w, i) => i >= index && w.length > 0);
      const home = at === -1 ? findLastIndex(joined, (w) => w.length > 0) : at;
      kept.push({ ...annotation, paragraphId: paragraphs[home]?.id as string });
      continue;
    }
    const base = offsets[index] as number;
    const span = old.slice(
      base + annotation.startWord,
      base + annotation.endWord,
    );
    const range = mapSpan(
      base + annotation.startWord,
      span,
      index,
      target,
      position,
      words,
    );
    const same =
      range &&
      (annotation.kind !== 'BIBLE' ||
        sameReference(
          span.map((w) => w.word),
          (joined[index] as Word[])
            .slice(range.from, range.to)
            .map((w) => w.word),
        ));
    if (same) {
      kept.push({ ...annotation, startWord: range.from, endWord: range.to });
    } else {
      lost.push(speech(span));
    }
  }

  return {
    paragraphs: result,
    annotations: kept,
    lost,
    dropped,
    /** The pieces that a paragraph was added after. */
    filled: [...gaps.keys()],
    stats: { oldWords: old.length, newWords: words.length, matched },
  };
}

const speech = (words: readonly Word[]): LostSpeech => ({
  words: words.map((w) => w.word),
  start: words[0]?.start ?? 0,
  end: words.at(-1)?.end ?? 0,
});

/**
 * The run of `hits` that stays closest together, when the new transcript has a
 * whole passage in the middle of the span that the old one missed.
 */
function densest<T extends { from: number; to: number }>(hits: T[]): T[] {
  const runs: T[][] = [];
  for (const hit of hits) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run && last && hit.from - last.to <= MAX_INSERTED_WORDS) run.push(hit);
    else runs.push([hit]);
  }
  return runs.reduce((a, b) => (b.length > a.length ? b : a), runs[0] ?? []);
}

/** The span's word range in its paragraph's new words, or null if it's gone. */
function mapSpan(
  first: number,
  span: readonly Word[],
  paragraph: number,
  target: ReadonlyMap<number, { from: number; to: number; equal: boolean }>,
  position: ReadonlyArray<{ paragraph: number; index: number } | null>,
  words: readonly Word[],
): { from: number; to: number } | null {
  const hits = densest(span.flatMap((_, k) => target.get(first + k) ?? []));
  if (hits.length === 0) return null;
  const inside: number[] = [];
  for (
    let j = Math.min(...hits.map((h) => h.from));
    j < Math.max(...hits.map((h) => h.to));
    j++
  ) {
    if (position[j]?.paragraph === paragraph) inside.push(j);
  }
  const from = position[inside[0] ?? -1]?.index;
  const to = position[inside.at(-1) ?? -1]?.index;
  if (from === undefined || to === undefined) return null;

  if (hits.length < span.length || !hits.every((h) => h.equal)) {
    const oldWords = span.map((w) => w.word);
    const newWords = inside.map((j) => words[j]?.word ?? '');
    // "Psalm 119:105" shares no words with it spelled out, but its numbers do.
    const sameNumbers =
      spokenNumbers(oldWords).flat().length > 1 &&
      keepsNumbers(oldWords, newWords);
    if (
      !sameNumbers &&
      coverage(oldWords, newWords) < MIN_COVERAGE &&
      similarity(
        normalizeWords(oldWords).join(''),
        normalizeWords(newWords).join(''),
      ) < MIN_SIMILARITY
    ) {
      return null;
    }
  }
  return { from, to: to + 1 };
}

// Rescue: Transcribe 2 sometimes skips a phrase in a long pass that it hears
// in a short clip, so listen again to everything that went missing.

const CLIP_EDGE_SECONDS = 0.25;
const CLIP_PAD_SECONDS = 3;
const MAX_CLIP_SECONDS = 90;

/** New words [from, to) to replace with what's heard in [start, end]. */
export type RescueClip = {
  from: number;
  to: number;
  start: number;
  end: number;
};

/**
 * Clips to listen to again, one for each stretch with missing speech. A clip
 * runs from the start of the sentence before to the end of the one after, so
 * its words replace whole sentences and the seams don't fall mid-phrase.
 */
export function rescueClips(
  words: readonly Word[],
  lost: readonly LostSpeech[],
): RescueClip[] {
  const clips = lost
    .map(({ start, end }): RescueClip => {
      let from = findLastIndex(words, (w) => w.end <= start);
      let to = words.findIndex((w) => w.start >= end);
      const opening = from === -1;
      const closing = to === -1;
      from = Math.max(from, 0);
      while (
        from > 0 &&
        !endsSentence(words[from - 1]?.word ?? '') &&
        start - (words[from - 1]?.start ?? 0) < MAX_CLIP_SECONDS / 2
      ) {
        from -= 1;
      }
      if (closing) to = words.length;
      else {
        while (
          to < words.length - 1 &&
          !endsSentence(words[to]?.word ?? '') &&
          (words[to + 1]?.end ?? 0) - end < MAX_CLIP_SECONDS / 2
        ) {
          to += 1;
        }
        to += 1;
      }
      return {
        from,
        to,
        start: Math.max(
          0,
          opening
            ? start - CLIP_PAD_SECONDS
            : (words[from]?.start ?? 0) - CLIP_EDGE_SECONDS,
        ),
        end: closing
          ? end + CLIP_PAD_SECONDS
          : (words[to - 1]?.end ?? 0) + CLIP_EDGE_SECONDS,
      };
    })
    .sort((a, b) => a.from - b.from);
  const merged: RescueClip[] = [];
  for (const clip of clips) {
    const last = merged.at(-1);
    if (last && clip.from < last.to) {
      last.to = Math.max(last.to, clip.to);
      last.start = Math.min(last.start, clip.start);
      last.end = Math.max(last.end, clip.end);
    } else {
      merged.push({ ...clip });
    }
  }
  return merged;
}

/** Whether `heard` leaves out a passage of `words`, as reword judges one. */
function skipsPassage(words: readonly string[], heard: readonly string[]) {
  const changes = diffArrays(normalizeWords(words), normalizeWords(heard));
  return changes.some((change, i) => {
    if (!change.removed) return false;
    const added = [changes[i - 1], changes[i + 1]]
      .filter((c) => c?.added)
      .reduce((n, c) => n + (c?.value.length ?? 0), 0);
    const removed = change.value.length;
    return removed - added >= DROPPED_WORDS && added < removed / 2;
  });
}

/**
 * The words with each clip's stretch replaced by what the clip heard, for the
 * clips that heard missing speech and skipped none of what the long pass heard.
 * The others keep the long pass's words.
 */
export function spliceClips(
  words: readonly Word[],
  clips: readonly RescueClip[],
  heard: ReadonlyArray<readonly Word[]>,
  lost: readonly LostSpeech[],
): Word[] {
  const out: Word[] = [];
  let next = 0;
  for (const [i, clip] of clips.entries()) {
    out.push(...words.slice(next, clip.from));
    // The clip starts and ends a little outside, in the words kept beside it.
    const from = words[clip.from - 1]?.end ?? 0;
    const to = words[clip.to]?.start ?? Number.POSITIVE_INFINITY;
    const replacement = (heard[i] ?? []).filter((w) => {
      const middle = (w.start + w.end) / 2;
      return middle >= from && middle <= to;
    });
    const said = replacement.map((w) => w.word);
    const existing = words.slice(clip.from, clip.to);
    const found = lost.some(
      (l) =>
        l.start < clip.end &&
        l.end > clip.start &&
        coverage(l.words, said) >= MIN_COVERAGE,
    );
    const better =
      found &&
      !skipsPassage(
        existing.map((w) => w.word),
        said,
      );
    out.push(...(better ? replacement : existing));
    next = clip.to;
  }
  out.push(...words.slice(next));
  return out;
}

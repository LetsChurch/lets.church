import { type BibleMetadata, isSingleChapterBook } from '@/util/bible-url';

/** Whether a reference names verses, all of them in one chapter. */
export function isSingleChapterVerse(meta: BibleMetadata): boolean {
  return (
    meta.chapter != null &&
    meta.verse != null &&
    (meta.endChapter == null || meta.endChapter === meta.chapter)
  );
}

/** The range covering two verse references in the same chapter. */
export function unionMeta(a: BibleMetadata, b: BibleMetadata): BibleMetadata {
  const start = Math.min(a.verse ?? 0, b.verse ?? 0);
  const end = Math.max(lastVerse(a), lastVerse(b));
  return {
    ...a,
    verse: start,
    endVerse: end > start ? end : null,
    endChapter: null,
  };
}

/** Whether `next`, which starts no earlier than `meta`, overlaps or follows it. */
export function touches(meta: BibleMetadata, next: BibleMetadata): boolean {
  return (
    isSingleChapterVerse(meta) &&
    isSingleChapterVerse(next) &&
    meta.book === next.book &&
    meta.chapter === next.chapter &&
    (next.verse ?? 0) <= lastVerse(meta) + 1
  );
}

function lastVerse(meta: BibleMetadata): number {
  return Math.max(meta.verse ?? 0, meta.endVerse ?? 0);
}

export type KeyedBibleRef = { key: string; meta: BibleMetadata };

/** One link: the passage it opens, and the keys of the references it covers. */
export type BibleRefRun = { meta: BibleMetadata; keys: Array<string> };

/**
 * Groups a paragraph's references so that none repeats another: one group for
 * each chapter, with a run for each stretch of verses. "1 Timothy 3", "3:4",
 * "3:3-5" and "3:6-7" are the one run 3:3-7. A chapter or book named on its own
 * joins the first run inside it. A range across chapters keeps its own group.
 * Groups are in the order they are first mentioned, runs in verse order.
 */
export function groupBibleRefs(
  refs: ReadonlyArray<KeyedBibleRef>,
): Array<Array<BibleRefRun>> {
  const groups = new Map<string, Array<KeyedBibleRef>>();
  for (const { key, meta } of refs) {
    const ref = { key, meta: asLabelled(meta) };
    const { book, chapter } = ref.meta;
    const id =
      chapter == null
        ? book
        : spansChapters(ref.meta)
          ? ref.key
          : `${book}:${chapter}`;
    const group = groups.get(id);
    if (group) group.push(ref);
    else groups.set(id, [ref]);
  }

  // A bare book name adds nothing beside a passage from that book. The passage
  // takes its place if the book was mentioned first.
  const ordered: Array<Array<KeyedBibleRef>> = [];
  const placed = new Set<string>();
  for (const [id, group] of groups) {
    if (placed.has(id)) continue;
    const passage =
      group[0]?.meta.chapter == null
        ? [...groups].find(
            ([other, [ref]]) => other !== id && ref?.meta.book === id,
          )
        : undefined;
    const [targetId, target] = passage ?? [id, group];
    if (passage) target.push(...group);
    if (!placed.has(targetId)) ordered.push(target);
    placed.add(targetId);
  }
  return ordered.map(toRuns);
}

/**
 * "8:28 through chapter 9" has no end verse, and its label is only "8:28"
 * (`formatBibleRefShort`), so that's all it counts as showing.
 */
function asLabelled(meta: BibleMetadata): BibleMetadata {
  return meta.verse != null && meta.endVerse == null
    ? { ...meta, endChapter: null }
    : meta;
}

function spansChapters({ chapter, endChapter }: BibleMetadata): boolean {
  return endChapter != null && endChapter !== chapter;
}

function toRuns(refs: ReadonlyArray<KeyedBibleRef>): Array<BibleRefRun> {
  const verses = refs
    .filter(({ meta }) => isSingleChapterVerse(meta))
    .toSorted((a, b) => (a.meta.verse ?? 0) - (b.meta.verse ?? 0));
  const runs: Array<BibleRefRun> = [];
  for (const { key, meta } of verses) {
    const last = runs.at(-1);
    if (last && touches(last.meta, meta)) {
      last.meta = unionMeta(last.meta, meta);
      last.keys.push(key);
    } else {
      runs.push({ meta: unionMeta(meta, meta), keys: [key] });
    }
  }
  for (const { key, meta } of refs) {
    if (isSingleChapterVerse(meta)) continue;
    if (runs[0]) runs[0].keys.push(key);
    else runs.push({ meta, keys: [key] });
  }
  return runs;
}

/** Whether a reader shown `shown` has no need to be shown `meta` as well. */
function covers(shown: BibleMetadata, meta: BibleMetadata): boolean {
  if (shown.book !== meta.book) return false;
  if (meta.chapter == null) return true;
  // "Jude" and "Jude 1" are the same passage.
  if (meta.verse == null && isSingleChapterBook(meta.book)) return true;
  if (shown.chapter == null) return false;
  const lastChapter = (ref: BibleMetadata) =>
    ref.endChapter ?? ref.chapter ?? 0;
  if (meta.chapter < shown.chapter || lastChapter(meta) > lastChapter(shown)) {
    return false;
  }
  // Any verse of a chapter stands for its bare mention, but not the reverse.
  if (meta.verse == null) return true;
  if (shown.verse == null) return false;
  const startsInside =
    meta.chapter > shown.chapter || meta.verse >= shown.verse;
  const end = (ref: BibleMetadata) =>
    spansChapters(ref) ? (ref.endVerse ?? 0) : lastVerse(ref);
  const endsInside =
    lastChapter(meta) < lastChapter(shown) || end(meta) <= end(shown);
  return startsInside && endsInside;
}

/**
 * `new` needs a pill. The rest repeat what the pills above show: `short` can go
 * without its book, because every reference near it is for that book.
 */
export type RepeatKind = 'new' | 'short' | 'named';

/**
 * Judges each paragraph's groups against the last references shown above. A
 * paragraph with something new to show replaces those, and a new section starts
 * over.
 */
export function findRepeats(
  paragraphs: ReadonlyArray<{
    startsSection: boolean;
    groups: ReadonlyArray<ReadonlyArray<{ meta: BibleMetadata }>>;
  }>,
): Array<Array<RepeatKind>> {
  let shown: Array<BibleMetadata> = [];
  return paragraphs.map(({ startsSection, groups }) => {
    if (startsSection) shown = [];
    const repeats = groups.map((runs) =>
      runs.every(({ meta }) => shown.some((above) => covers(above, meta))),
    );
    const ownBooks = groups.map((runs) => runs[0]?.meta.book);
    // Every repeat since the last pills is of something in `shown`.
    const nearby = [...shown.map(({ book }) => book), ...ownBooks];
    if (repeats.includes(false)) {
      shown = groups.flatMap((runs) => runs.map(({ meta }) => meta));
    }
    return repeats.map((repeat, i) => {
      if (!repeat) return 'new';
      return nearby.every((book) => book === ownBooks[i]) ? 'short' : 'named';
    });
  });
}

/**
 * How many of a pill's links to show; the rest go behind "+10". Kept short
 * enough to fit a phone or the narrow sidebar on one line.
 */
export function countShown(texts: ReadonlyArray<string>): number {
  if (texts.length <= 4 && texts.join(', ').length <= 28) return texts.length;
  let shown = Math.min(3, texts.length);
  while (shown > 1 && texts.slice(0, shown).join(', ').length > 26) shown--;
  return shown;
}

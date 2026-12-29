import {
  normalizeSingleChapterRef,
  SINGLE_CHAPTER_BOOKS,
} from '@letschurch/temporal/util/scripture/books';
import { z } from 'zod';

// Base URL for lets.bible (our own scripture reader). Vite inlines VITE_* in
// both the client and SSR bundles. Development explicitly sets the local URL
// through .envrc/docker-compose; the safe default must be the public origin so
// a production build with no build-time override cannot emit localhost links.
const LETS_BIBLE_URL =
  (import.meta.env as Record<string, string | undefined>).VITE_LETS_BIBLE_URL ??
  'https://lets.bible';

// OSIS book id → display name. The lets.bible slug is derived from the name
// (lowercased, spaces → hyphens): "1 Corinthians" → "1-corinthians", "Psalm" →
// "psalm", "Song of Solomon" → "song-of-solomon" — matching
// packages/lets.bible/src/lib/canon.ts. The `slug` field is the legacy BibleHub
// slug, kept only so any other reader of it doesn't break. The 66-book
// Protestant canon; matches the OSIS abbreviations the LLM emits in
// `annotate-transcript.ts`.
const BOOKS: Record<string, { slug: string; name: string }> = {
  Gen: { slug: 'genesis', name: 'Genesis' },
  Exod: { slug: 'exodus', name: 'Exodus' },
  Lev: { slug: 'leviticus', name: 'Leviticus' },
  Num: { slug: 'numbers', name: 'Numbers' },
  Deut: { slug: 'deuteronomy', name: 'Deuteronomy' },
  Josh: { slug: 'joshua', name: 'Joshua' },
  Judg: { slug: 'judges', name: 'Judges' },
  Ruth: { slug: 'ruth', name: 'Ruth' },
  '1Sam': { slug: '1_samuel', name: '1 Samuel' },
  '2Sam': { slug: '2_samuel', name: '2 Samuel' },
  '1Kgs': { slug: '1_kings', name: '1 Kings' },
  '2Kgs': { slug: '2_kings', name: '2 Kings' },
  '1Chr': { slug: '1_chronicles', name: '1 Chronicles' },
  '2Chr': { slug: '2_chronicles', name: '2 Chronicles' },
  Ezra: { slug: 'ezra', name: 'Ezra' },
  Neh: { slug: 'nehemiah', name: 'Nehemiah' },
  Esth: { slug: 'esther', name: 'Esther' },
  Job: { slug: 'job', name: 'Job' },
  Ps: { slug: 'psalms', name: 'Psalm' },
  Prov: { slug: 'proverbs', name: 'Proverbs' },
  Eccl: { slug: 'ecclesiastes', name: 'Ecclesiastes' },
  Song: { slug: 'songs', name: 'Song of Solomon' },
  Isa: { slug: 'isaiah', name: 'Isaiah' },
  Jer: { slug: 'jeremiah', name: 'Jeremiah' },
  Lam: { slug: 'lamentations', name: 'Lamentations' },
  Ezek: { slug: 'ezekiel', name: 'Ezekiel' },
  Dan: { slug: 'daniel', name: 'Daniel' },
  Hos: { slug: 'hosea', name: 'Hosea' },
  Joel: { slug: 'joel', name: 'Joel' },
  Amos: { slug: 'amos', name: 'Amos' },
  Obad: { slug: 'obadiah', name: 'Obadiah' },
  Jonah: { slug: 'jonah', name: 'Jonah' },
  Mic: { slug: 'micah', name: 'Micah' },
  Nah: { slug: 'nahum', name: 'Nahum' },
  Hab: { slug: 'habakkuk', name: 'Habakkuk' },
  Zeph: { slug: 'zephaniah', name: 'Zephaniah' },
  Hag: { slug: 'haggai', name: 'Haggai' },
  Zech: { slug: 'zechariah', name: 'Zechariah' },
  Mal: { slug: 'malachi', name: 'Malachi' },
  Matt: { slug: 'matthew', name: 'Matthew' },
  Mark: { slug: 'mark', name: 'Mark' },
  Luke: { slug: 'luke', name: 'Luke' },
  John: { slug: 'john', name: 'John' },
  Acts: { slug: 'acts', name: 'Acts' },
  Rom: { slug: 'romans', name: 'Romans' },
  '1Cor': { slug: '1_corinthians', name: '1 Corinthians' },
  '2Cor': { slug: '2_corinthians', name: '2 Corinthians' },
  Gal: { slug: 'galatians', name: 'Galatians' },
  Eph: { slug: 'ephesians', name: 'Ephesians' },
  Phil: { slug: 'philippians', name: 'Philippians' },
  Col: { slug: 'colossians', name: 'Colossians' },
  '1Thess': { slug: '1_thessalonians', name: '1 Thessalonians' },
  '2Thess': { slug: '2_thessalonians', name: '2 Thessalonians' },
  '1Tim': { slug: '1_timothy', name: '1 Timothy' },
  '2Tim': { slug: '2_timothy', name: '2 Timothy' },
  Titus: { slug: 'titus', name: 'Titus' },
  Phlm: { slug: 'philemon', name: 'Philemon' },
  Heb: { slug: 'hebrews', name: 'Hebrews' },
  Jas: { slug: 'james', name: 'James' },
  '1Pet': { slug: '1_peter', name: '1 Peter' },
  '2Pet': { slug: '2_peter', name: '2 Peter' },
  '1John': { slug: '1_john', name: '1 John' },
  '2John': { slug: '2_john', name: '2 John' },
  '3John': { slug: '3_john', name: '3 John' },
  Jude: { slug: 'jude', name: 'Jude' },
  Rev: { slug: 'revelation', name: 'Revelation' },
};

// Mirrors `bibleMetadataSchema` in the temporal annotate-transcript
// activity, narrowed to what the renderer uses. Annotations land in the
// DB as `Record<string, unknown>`; we parse defensively here so a
// malformed row degrades to "no link" instead of throwing.
const bibleMetadataSchema = z
  .object({
    book: z.string().min(1),
    chapter: z.coerce.number().int().positive().optional().nullable(),
    verse: z.coerce.number().int().positive().optional().nullable(),
    endChapter: z.coerce.number().int().positive().optional().nullable(),
    endVerse: z.coerce.number().int().positive().optional().nullable(),
  })
  .passthrough();

export type BibleMetadata = z.infer<typeof bibleMetadataSchema>;

export function parseBibleMetadata(
  metadata: Record<string, unknown>,
): BibleMetadata | null {
  // Pins `{Jude, verse 3}` (or `{Jude, chapter 3}`) to Jude 1:3 so links and
  // labels keep the verse.
  const result = bibleMetadataSchema.safeParse(
    normalizeSingleChapterRef(metadata),
  );
  return result.success ? result.data : null;
}

export function buildLetsBibleUrl(meta: BibleMetadata): string | null {
  // The annotate prompt enumerates the 66 OSIS abbreviations and the
  // canonical-only rule maps apocryphal works to `#keyword`, so the
  // book should always be in the table. Returning null on a miss
  // rather than throwing keeps a single bogus row from crashing the
  // whole transcript render — the caller renders the words unannotated.
  const entry = BOOKS[meta.book];
  if (!entry) return null;
  const slug = entry.name.toLowerCase().replace(/\s+/g, '-');
  const base = `${LETS_BIBLE_URL}/bible/${slug}`;
  // lets.bible only routes /bible/<book>/<chapter> — a bare /bible/<book>
  // 404s — so a whole-book reference ("3 John") opens at chapter 1.
  if (meta.chapter == null) return `${base}/1`;
  if (meta.verse == null) return `${base}/${meta.chapter}`;
  // lets.bible focuses a verse with `?v=`; ranges link to the start verse.
  return `${base}/${meta.chapter}?v=${meta.verse}`;
}

// Canonical (Genesis → Revelation) sort index for an OSIS book id.
// `BOOKS` is declared in canonical order, so its key order is the
// ordering we want; books absent from the table sort last (stable
// fallback for the same bogus-row case `buildLetsBibleUrl` guards).
const BOOK_ORDER: Record<string, number> = Object.fromEntries(
  Object.keys(BOOKS).map((book, i) => [book, i]),
);

export function bibleBookOrder(book: string): number {
  return BOOK_ORDER[book] ?? Number.MAX_SAFE_INTEGER;
}

// Human display name for an OSIS book id ("1Cor" → "1 Corinthians"). Falls back
// to the raw id for an unknown book.
export function bibleBookName(book: string): string {
  return BOOKS[book]?.name ?? book;
}

// Single-chapter books are cited by verse alone ("Jude 2", never "Jude 1:2").
// Callers that render a chapter:verse ref can use this to drop the always-1
// chapter for these books.
export function isSingleChapterBook(book: string): boolean {
  return SINGLE_CHAPTER_BOOKS.has(book);
}

export function formatBibleRef(meta: BibleMetadata): string {
  const name = BOOKS[meta.book]?.name ?? meta.book;
  const rest = formatBibleRefShort(meta);
  return rest ? `${name} ${rest}` : name;
}

// Parse a doc-level verse facet token ("John.3.16", produced by the indexer in
// @letschurch/temporal util/bible-refs) back into Bible metadata. Returns null
// on a malformed token so a stray facet bucket degrades to "skip" rather than
// throwing. OSIS book ids contain no dots, so splitting on '.' is unambiguous.
export function parseVerseRef(token: string): BibleMetadata | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [book, chapterStr, verseStr] = parts;
  const chapter = Number(chapterStr);
  const verse = Number(verseStr);
  // Reject empty/non-positive parts — Number('') === 0 would otherwise pass the
  // integer check and yield a bogus chapter/verse of 0.
  if (
    !book ||
    !Number.isInteger(chapter) ||
    chapter < 1 ||
    !Number.isInteger(verse) ||
    verse < 1
  ) {
    return null;
  }
  return { book, chapter, verse };
}

// Human label for a verse facet token ("John.3.16" → "John 3:16"). Falls back
// to the raw token when it can't be parsed.
export function formatVerseRef(token: string): string {
  const meta = parseVerseRef(token);
  return meta ? formatBibleRef(meta) : token;
}

// Verses alone ("5-7"), for a reference listed after another in its chapter.
export function formatVerseRange({ verse, endVerse }: BibleMetadata): string {
  if (verse == null) return '';
  return endVerse != null ? `${verse}-${endVerse}` : `${verse}`;
}

// Reference without the book name (e.g. "3:5-7"). Used for per-occurrence
// labels inside a grouped scripture-index heading where the book name is
// already shown above.
export function formatBibleRefShort(meta: BibleMetadata): string {
  if (meta.chapter == null) return '';
  if (meta.verse == null) {
    if (isSingleChapterBook(meta.book)) return '';
    return meta.endChapter != null && meta.endChapter !== meta.chapter
      ? `${meta.chapter}-${meta.endChapter}`
      : `${meta.chapter}`;
  }
  if (isSingleChapterBook(meta.book) && meta.endChapter == null) {
    return meta.endVerse != null
      ? `${meta.verse}-${meta.endVerse}`
      : `${meta.verse}`;
  }
  if (meta.endChapter != null && meta.endVerse != null) {
    return `${meta.chapter}:${meta.verse}-${meta.endChapter}:${meta.endVerse}`;
  }
  if (meta.endVerse != null) {
    return `${meta.chapter}:${meta.verse}-${meta.endVerse}`;
  }
  return `${meta.chapter}:${meta.verse}`;
}

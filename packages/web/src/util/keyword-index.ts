import {
  indexOriginals,
  isPartOf,
  keywordLabel,
  type TranscriptParagraph,
} from '@/components/transcript-paragraphs';

// One detected keyword/phrase surfaced by the index.
export type KeywordIndexEntry = {
  // Lowercased text with plurals reduced, used both to dedupe and as a
  // stable React key.
  key: string;
  // Display + search text, in the casing of its first occurrence.
  text: string;
};

// Aggregate all KEYWORD annotations across the transcript into a deduped,
// alphabetically-ordered list of phrases — mirrors the per-paragraph
// KEYWORD pills in transcript-paragraphs.tsx (same punctuation stripping,
// case-insensitive) so the index and inline highlights agree. A keyword
// highlights its singular and plural forms alike, so they share one entry.
// Returns [] when there are no paragraphs or no keyword annotations.
export function buildKeywordIndex(
  paragraphs: ReadonlyArray<TranscriptParagraph> | null | undefined,
): Array<KeywordIndexEntry> {
  if (!paragraphs || paragraphs.length === 0) return [];

  const byKey = new Map<string, KeywordIndexEntry>();

  for (const paragraph of paragraphs) {
    const originals = indexOriginals(paragraph);
    for (const annotation of paragraph.annotations) {
      if (
        annotation.kind !== 'KEYWORD' ||
        annotation.startWord == null ||
        annotation.endWord == null
      ) {
        continue;
      }
      const lo = Math.max(
        0,
        Math.min(annotation.startWord, paragraph.words.length),
      );
      const hi = Math.max(
        lo,
        Math.min(annotation.endWord, paragraph.words.length),
      );
      // Only how part of a Greek or Hebrew passage was misheard.
      if (isPartOf(originals, lo, hi)) continue;
      const { key, text } = keywordLabel(paragraph.words.slice(lo, hi));
      if (text.length === 0) continue;

      if (!byKey.has(key)) byKey.set(key, { key, text });
    }
  }

  return Array.from(byKey.values()).sort((a, b) => a.key.localeCompare(b.key));
}

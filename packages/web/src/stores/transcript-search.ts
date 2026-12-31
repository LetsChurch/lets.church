import { searchTerms } from '@letschurch/util/original-words';
import { findUnspaced } from '@letschurch/util/word-spacing';
import { atom } from 'nanostores';
import PLazy from 'p-lazy';

import {
  indexOriginals,
  type TranscriptParagraph,
} from '@/components/transcript-paragraphs';
import { isTypedAs, searchable } from '@/util/original-search';

type IndexedParagraph = {
  id: number;
  text: string;
};

// Search state atoms. Results are the indices (into the paragraph array that
// was searched) of matching paragraphs; TranscriptParagraphs renders and
// highlights them.
export const $searchQuery = atom<string>('');
export const $searchResults = atom<number[]>([]);
export const $isSearchActive = atom<boolean>(false);

type SearchIndex = {
  /** The paragraphs with a word that starts with the term. */
  findText: (term: string) => number[];
  /** The Greek, Hebrew and Aramaic of each paragraph that has any. */
  originals: Array<{
    id: number;
    passages: Array<ReturnType<typeof searchable>>;
  }>;
};

async function buildTextSearch(
  paragraphs: TranscriptParagraph[],
): Promise<SearchIndex['findText']> {
  const { Document } = await import('flexsearch');

  const index = new Document<IndexedParagraph>({
    document: {
      id: 'id',
      index: [
        {
          field: 'text',
          tokenize: 'forward',
        },
      ],
    },
  });

  paragraphs.forEach((p, i) => {
    index.add({ id: i, text: p.text });
  });

  return (term) =>
    index
      .search(term, { limit: paragraphs.length })
      .flatMap(({ result }) => result as number[]);
}

const splitWords = (text: string) =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

// FlexSearch only finds the start of a word, and Chinese has no spaces.
function findInText(
  term: string,
  paragraphs: TranscriptParagraph[],
): number[] | null {
  if (findUnspaced([], term) === null) return null;
  return paragraphs.flatMap((p, i) =>
    findUnspaced(p.words, term)?.length ? [i] : [],
  );
}

/** The same search without FlexSearch: slower, but needs nothing loaded. */
function scanText(paragraphs: TranscriptParagraph[]): SearchIndex['findText'] {
  const words = paragraphs.map((p) => splitWords(p.text));
  return (term) => {
    const parts = splitWords(term);
    if (parts.length === 0) return [];
    return words.flatMap((own, i) =>
      parts.every((part) => own.some((word) => word.startsWith(part)))
        ? [i]
        : [],
    );
  };
}

// Lazy-loaded FlexSearch index
let flexSearchIndexPromise: PLazy<SearchIndex> | null = null;

export function initializeSearchIndex(
  paragraphs: TranscriptParagraph[],
): PLazy<SearchIndex> {
  if (!flexSearchIndexPromise) {
    flexSearchIndexPromise = PLazy.from(async () => {
      // A page left open across a deploy asks for a file that no longer exists,
      // and reloading it would stop the sermon.
      const findText = await buildTextSearch(paragraphs).catch(() =>
        scanText(paragraphs),
      );

      const originals = paragraphs.flatMap((p, id) => {
        const passages = [...indexOriginals(p).values()].map((o) =>
          searchable(o.passage),
        );
        return passages.length > 0 ? [{ id, passages }] : [];
      });
      return { findText, originals };
    });
  }

  return flexSearchIndexPromise;
}

export async function performSearch(
  query: string,
  paragraphs: TranscriptParagraph[],
): Promise<void> {
  if (!query.trim()) {
    $searchResults.set([]);
    return;
  }

  const { findText, originals } = await initializeSearchIndex(paragraphs);

  // A paragraph has to have every word, in its text or in a passage: "John
  // logos" finds both.
  const found = searchTerms(query).map((term) => {
    const ids = new Set(findInText(term, paragraphs) ?? findText(term));
    for (const { id, passages } of originals) {
      if (passages.some((passage) => isTypedAs(passage, term))) ids.add(id);
    }
    return ids;
  });
  const [first = new Set<number>(), ...rest] = found;
  $searchResults.set(
    [...first].filter((id) => rest.every((ids) => ids.has(id))),
  );
}

export function resetSearch(): void {
  $searchQuery.set('');
  $searchResults.set([]);
  $isSearchActive.set(false);
  flexSearchIndexPromise = null;
}

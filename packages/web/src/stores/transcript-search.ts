import { searchTerms } from '@letschurch/util/original-words';
import type { Document } from 'flexsearch';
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
  text: Document<IndexedParagraph>;
  /** The Greek, Hebrew and Aramaic of each paragraph that has any. */
  originals: Array<{
    id: number;
    passages: Array<ReturnType<typeof searchable>>;
  }>;
};

// Lazy-loaded FlexSearch index
let flexSearchIndexPromise: PLazy<SearchIndex> | null = null;

export function initializeSearchIndex(
  paragraphs: TranscriptParagraph[],
): PLazy<SearchIndex> {
  if (!flexSearchIndexPromise) {
    flexSearchIndexPromise = PLazy.from(async () => {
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

      const originals = paragraphs.flatMap((p, id) => {
        const passages = [...indexOriginals(p).values()].map((o) =>
          searchable(o.passage),
        );
        return passages.length > 0 ? [{ id, passages }] : [];
      });
      return { text: index, originals };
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

  const { text, originals } = await initializeSearchIndex(paragraphs);

  // A paragraph has to have every word, in its text or in a passage: "John
  // logos" finds both.
  const found = searchTerms(query).map((term) => {
    const ids = new Set(
      text
        .search(term, { limit: paragraphs.length })
        .flatMap(({ result }) => result as number[]),
    );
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

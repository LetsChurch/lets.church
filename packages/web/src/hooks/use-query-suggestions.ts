import { keepPreviousData, useQuery } from '@tanstack/react-query';

import { useTRPC } from '@/trpc/react';

/**
 * Compact corpus grounding for AI query suggestions, sliced from the palette
 * facets already on screen (so we don't re-query OpenSearch just to ground it).
 */
export type QuerySuggestContext = {
  titles?: string[];
  channels?: string[];
  speakers?: string[];
  books?: string[];
};

/**
 * Grounded "Grok-style" query suggestions for the palette's left column
 * (gpt-6-luna via `search.suggestQueries`). A separate, non-blocking query so the
 * OS suggestions render instantly and these fill in a beat later. `query` is the
 * one `context` was found for (`PaletteSuggestions.query`), null while the
 * palette is still loading: a query sent with the previous one's context would
 * be generated, and cached, for nothing. Only fires once
 * there's grounding context, so we never spend an LLM call on a query the corpus
 * has nothing for. Best-effort: errors resolve to an empty list upstream.
 */
export function useQuerySuggestions(
  query: string | null,
  context: QuerySuggestContext,
  enabled: boolean,
): string[] {
  const trpc = useTRPC();

  const hasContext = Boolean(
    context.titles?.length ||
    context.channels?.length ||
    context.speakers?.length ||
    context.books?.length,
  );

  const { data } = useQuery({
    ...trpc.search.suggestQueries.queryOptions({ q: query ?? '', context }),
    enabled: enabled && Boolean(query) && hasContext,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  return data?.suggestions ?? [];
}

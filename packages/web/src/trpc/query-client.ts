import { MutationCache, QueryClient } from '@tanstack/react-query';
import superjson from 'superjson';

// Queries stay fresh for a minute (see below), so without this a page reached
// with the back link (or any link) right after an edit would show what it
// cached before the edit: an old upload count, a playlist without the upload
// just added. Rather than have each mutation list every query it might
// affect, every mutation marks the whole cache stale when it settles. Nothing
// refetches then: each query refetches when its page next mounts (or the
// window regains focus). Pages still refresh what they show on screen right
// after their own mutations.
//
// Mutations that run constantly and change nothing another page shows are
// left out, or every page would refetch on each navigation while they run.
//
// The mark is applied after the mutation's own onSuccess, so a query a page
// refetched there is marked stale again and refetches once more on its next
// mount. That extra request is the price of one rule for every mutation.
export const MUTATIONS_THAT_KEEP_CACHE = new Set([
  'media.recordViewSeconds', // every few seconds while media plays
  'media.recordDownload', // only counts the download
  'search.recordShown', // only counts the results
  'search.warmEmbed', // as the user types a search
  'search.answer', // streams an answer; writes nothing other pages show
  'search.digDeeper',
  'search.rateAnswer',
]);

// Queries no mutation changes and that are costly to rerun: search results
// (each loaded page reruns a hybrid search, with embeddings). Going back to
// the search page after liking a sermon shouldn't run the search again.
export const QUERIES_KEPT_FRESH = new Set([
  'search.hybridSearch',
  'search.searchMeta',
  'search.suggest',
  'search.suggestQueries',
]);

/** The tRPC procedure path in a query or mutation key (`[['media', 'rateMedia']]`). */
function procedurePath(key: readonly unknown[] | undefined) {
  const path = key?.[0];
  return Array.isArray(path) ? path.join('.') : undefined;
}

export function mutationMarksCacheStale(
  mutationKey: readonly unknown[] | undefined,
): boolean {
  const path = procedurePath(mutationKey);
  return path === undefined || !MUTATIONS_THAT_KEEP_CACHE.has(path);
}

/**
 * Mark every cached query stale without refetching (what every mutation does
 * when it settles). For a mutation whose data changes well before it settles.
 */
export function markCacheStale(queryClient: QueryClient) {
  return queryClient.invalidateQueries({
    refetchType: 'none',
    predicate: (query) => queryMarkedStale(query.queryKey),
  });
}

export function queryMarkedStale(queryKey: readonly unknown[]): boolean {
  const path = procedurePath(queryKey);
  return path === undefined || !QUERIES_KEPT_FRESH.has(path);
}

export function createQueryClient(): QueryClient {
  const queryClient: QueryClient = new QueryClient({
    mutationCache: new MutationCache({
      // On settle, not just success: a mutation that fails partway (a bulk
      // delete with one failure) may still have changed data.
      onSettled: (_data, _error, _variables, _context, mutation) => {
        if (mutationMarksCacheStale(mutation.options.mutationKey)) {
          void markCacheStale(queryClient);
        }
      },
    }),
    defaultOptions: {
      // Without a default staleTime, every SSR-rendered query is considered
      // stale the instant it hydrates on the client, triggering an immediate
      // background refetch on mount — re-running work we just did on the
      // server. A small default keeps freshly-hydrated data fresh long enough
      // to avoid that double-fetch.
      queries: { staleTime: 60_000 },
      dehydrate: { serializeData: superjson.serialize },
      hydrate: { deserializeData: superjson.deserialize },
    },
  });
  // Each run of a search is logged and counted as another one, so coming back to
  // its results (with the back button, or from another tab) mustn't rerun it.
  queryClient.setQueryDefaults([['search', 'hybridSearch']], {
    staleTime: Number.POSITIVE_INFINITY,
  });
  return queryClient;
}

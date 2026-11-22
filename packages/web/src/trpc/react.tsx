import { createTRPCContext } from '@trpc/tanstack-react-query';

import type { AppRouter } from '@/trpc';

export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();

import { QueryClient } from '@tanstack/react-query';
import { createIsomorphicFn } from '@tanstack/react-start';
import { getRequest } from '@tanstack/react-start/server';
import {
  createTRPCClient,
  httpBatchLink,
  httpBatchStreamLink,
  splitLink,
} from '@trpc/client';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import superjson from 'superjson';

import { getForwardedTrpcHeaders } from './forwarded-headers';

function getUrl() {
  const base = (() => {
    if (typeof window !== 'undefined') {
      return '';
    }

    return `http://localhost:${process.env.PORT ?? 3000}`;
  })();

  return `${base}/trpc`;
}

/**
 * On the server this function gets the client request headers. On the client
 * this function returns an empty object. This is intended for forwarding
 * client headers to the TRPC endpoint from the server during SSR.
 */
const getIncomingHeaders = createIsomorphicFn()
  .client(() => ({}))
  .server(() => {
    const request = getRequest();
    return getForwardedTrpcHeaders(request.headers);
  });

/**
 * This trpc client uses the above getIncomingHeaders function to properly set
 * headers.
 */
const sharedLinkOpts = {
  transformer: superjson,
  url: getUrl(),
  headers: async () => {
    const headers = getIncomingHeaders();
    // On server-side, explicitly ensure cookie header is forwarded
    // This is critical for authentication during SSR
    return headers;
  },
  fetch(
    url: Parameters<typeof fetch>[0],
    options?: Parameters<typeof fetch>[1],
  ) {
    return fetch(url, {
      ...options,
      credentials: 'include',
    });
  },
};

// Procedures sent over `httpBatchStreamLink` (one call per request): those
// that stream their output (async generators yielding answer chunks; only this
// link can deliver an AsyncIterable to the caller) and long-running ones that
// need the server's jsonl keepalive ping (see trpc.ts) to outlast Cloudflare's
// 100s origin timeout. Every other call keeps the plain batching link. Must
// match the procedure names in trpc/procedures/search-ai.ts and
// dashboard/admin.ts, and each needs a body cap in trpc/body-limits.ts.
const STREAMING_PATHS = new Set([
  'search.answer',
  'search.digDeeper',
  // Not a generator, but a slow one: the stream link starts the response at
  // once and the server's jsonl ping (trpc.ts) keeps it under Cloudflare's
  // 100s origin timeout. One call per request (maxItems: 1 below) also keeps
  // each model's card resolving independently.
  'dashboard.admin.evaluateLlmModel',
]);

export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => STREAMING_PATHS.has(op.path),
      // One call per request: a batch shares a single HTTP request, so
      // aborting one answer (a new query, StrictMode's remount) couldn't stop
      // it server-side.
      true: httpBatchStreamLink({ ...sharedLinkOpts, maxItems: 1 }),
      false: httpBatchLink(sharedLinkOpts),
    }),
  ],
});

/**
 * Context for tanstack start related to trpc and react-query
 * Creates a fresh QueryClient per request to prevent state pollution in SSR
 */
export function getContext() {
  const queryClient = new QueryClient({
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

  const trpcQueryProxy = createTRPCOptionsProxy({
    client: trpcClient,
    queryClient: queryClient,
  });

  return {
    queryClient,
    trpc: trpcQueryProxy,
  };
}

/**
 * Convenience provider for trpc
 */
export function Provider({
  children,
  queryClient,
}: {
  children: React.ReactNode;
  queryClient: QueryClient;
}) {
  return (
    <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
      {children}
    </TRPCProvider>
  );
}

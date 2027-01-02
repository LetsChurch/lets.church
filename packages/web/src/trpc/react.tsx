import { createTRPCContext } from '@trpc/tanstack-react-query';

import type { AppRouter } from '@/trpc';

export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();

import type { QueryClient } from '@tanstack/react-query';
import { createIsomorphicFn } from '@tanstack/react-start';
import { getRequest } from '@tanstack/react-start/server';
import {
  createTRPCClient,
  httpBatchLink,
  httpBatchStreamLink,
  httpLink,
  splitLink,
} from '@trpc/client';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import superjson from 'superjson';

import { getForwardedTrpcHeaders } from './forwarded-headers';
import { createQueryClient } from './query-client';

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
 * While rendering on the server, the signal of the request for the page. It
 * aborts when the visitor leaves.
 */
const getPageSignal = createIsomorphicFn()
  .client((): AbortSignal | undefined => undefined)
  .server((): AbortSignal | undefined => getRequest().signal);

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

const UNBATCHED_SEARCHES = new Set(['search.hybridSearch', 'search.suggest']);

const createClient = () =>
  createTRPCClient<AppRouter>({
    links: [
      splitLink({
        condition: (op) => STREAMING_PATHS.has(op.path),
        // One call per request: a batch shares a single HTTP request, so
        // aborting one answer (a new query, StrictMode's remount) couldn't stop
        // it server-side.
        true: httpBatchStreamLink({ ...sharedLinkOpts, maxItems: 1 }),
        false: splitLink({
          // The player's last report goes out as the page closes: at once, since
          // a batch waits for a timer that may never run, and with `keepalive`,
          // or the browser would cancel it.
          condition: (op) => op.path === 'media.recordViewSeconds',
          true: httpLink({
            ...sharedLinkOpts,
            fetch: (url, options) =>
              sharedLinkOpts.fetch(url, { ...options, keepalive: true }),
          }),
          // These stop when the visitor leaves. They're sent alone, since
          // leaving a batch wouldn't stop the other calls in it.
          false: splitLink({
            condition: (op) => UNBATCHED_SEARCHES.has(op.path),
            true: httpLink({
              ...sharedLinkOpts,
              fetch: (url, options) => {
                const page = getPageSignal();
                // Only on the server: older browsers lack `AbortSignal.any`.
                const signal =
                  page && options?.signal
                    ? AbortSignal.any([page, options.signal])
                    : (page ?? options?.signal);
                return sharedLinkOpts.fetch(url, { ...options, signal });
              },
            }),
            false: httpBatchLink(sharedLinkOpts),
          }),
        }),
      }),
    ],
  });

/** The browser's client. On the server, each page has its own: `getContext`. */
export const trpcClient = createClient();

/**
 * Context for tanstack start related to trpc and react-query
 * Creates a fresh QueryClient per request to prevent state pollution in SSR,
 * and a fresh tRPC client: calls made at the same moment share one request,
 * so with a shared client one visitor's calls would go out with another's
 * session.
 */
export function getContext() {
  const queryClient = createQueryClient();
  const client = typeof window === 'undefined' ? createClient() : trpcClient;

  const trpcQueryProxy = createTRPCOptionsProxy({
    client,
    queryClient: queryClient,
  });

  return {
    queryClient,
    trpcClient: client,
    trpc: trpcQueryProxy,
  };
}

/**
 * Convenience provider for trpc
 */
export function Provider({
  children,
  queryClient,
  trpcClient: client,
}: {
  children: React.ReactNode;
  queryClient: QueryClient;
  trpcClient: typeof trpcClient;
}) {
  return (
    <TRPCProvider trpcClient={client} queryClient={queryClient}>
      {children}
    </TRPCProvider>
  );
}

import { QueryClient } from '@tanstack/react-query';
import { createIsomorphicFn } from '@tanstack/react-start';
import { getRequest } from '@tanstack/react-start/server';
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import {
  createTRPCContext,
  createTRPCOptionsProxy,
} from '@trpc/tanstack-react-query';
import superjson from 'superjson';

import type { AppRouter } from '@/trpc';

export const { TRPCProvider, useTRPC, useTRPCClient } =
  createTRPCContext<AppRouter>();

function getUrl() {
  const base =
    typeof window !== 'undefined'
      ? ''
      : `http://localhost:${process.env.PORT ?? 3000}`;
  return `${base}/trpc`;
}

// On the server, forward the incoming request's cookie so tRPC sees the session
// during SSR. On the client, no-op (the browser attaches cookies itself).
const getIncomingHeaders = createIsomorphicFn()
  .client(() => ({}))
  .server(() => {
    const request = getRequest();
    const headers: Record<string, string> = {};
    const cookie = request.headers.get('cookie');
    if (cookie) {
      headers.cookie = cookie;
    }
    return headers;
  });

const createClient = () =>
  createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        transformer: superjson,
        url: getUrl(),
        headers: () => getIncomingHeaders(),
        fetch(url, options) {
          return fetch(url, { ...options, credentials: 'include' });
        },
      }),
    ],
  });

/** The browser's client. On the server, each page has its own: `getContext`. */
export const trpcClient = createClient();

// Fresh QueryClient + tRPC client per request to avoid SSR state pollution.
// Calls made at the same moment share one request, so with a shared client one
// reader's calls would go out with another's session.
export function getContext() {
  const client = typeof window === 'undefined' ? createClient() : trpcClient;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { staleTime: 60_000 },
      dehydrate: { serializeData: superjson.serialize },
      hydrate: { deserializeData: superjson.deserialize },
    },
  });

  const trpc = createTRPCOptionsProxy({
    client,
    queryClient,
  });

  return { queryClient, trpc, trpcClient: client };
}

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

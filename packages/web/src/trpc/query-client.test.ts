import { MutationObserver, type QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { createQueryClient, mutationMarksCacheStale } from './query-client';

const UPLOADS = [['dashboard', 'channels', 'getChannelUploads'], {}];
const PUBLIC_CHANNEL = [['channel', 'getChannelPlaylists'], {}];
const SEARCH = [
  ['search', 'hybridSearch'],
  { input: { query: 'grace' }, type: 'infinite' },
];

function seeded() {
  const queryClient = createQueryClient();
  queryClient.setQueryData(UPLOADS, { total: 1 });
  queryClient.setQueryData(PUBLIC_CHANNEL, []);
  queryClient.setQueryData(SEARCH, { pages: [], pageParams: [] });
  return queryClient;
}

function run(
  queryClient: QueryClient,
  mutationKey: unknown[] | undefined,
  mutationFn: () => Promise<unknown> = async () => 'ok',
) {
  return new MutationObserver(queryClient, { mutationKey, mutationFn })
    .mutate()
    .catch(() => undefined);
}

const stale = (queryClient: QueryClient, key: unknown[]) =>
  queryClient.getQueryState(key)?.isInvalidated ?? false;

it('never reruns a search by itself', () => {
  const queryClient = seeded();
  const options = (queryKey: unknown[]) =>
    queryClient.defaultQueryOptions({ queryKey });
  expect(options(SEARCH).staleTime).toBe(Number.POSITIVE_INFINITY);
  expect(options(UPLOADS).staleTime).toBe(60_000);
});

describe('mutationMarksCacheStale', () => {
  it('marks for ordinary mutations and keyless custom ones', () => {
    expect(
      mutationMarksCacheStale([['dashboard', 'channels', 'addToPlaylist']]),
    ).toBe(true);
    expect(mutationMarksCacheStale([['media', 'rateMedia']])).toBe(true);
    expect(mutationMarksCacheStale(undefined)).toBe(true);
    expect(mutationMarksCacheStale(['not-a-trpc-key'])).toBe(true);
  });

  it('skips mutations that run constantly and change nothing shown elsewhere', () => {
    expect(mutationMarksCacheStale([['media', 'recordViewSeconds']])).toBe(
      false,
    );
    expect(mutationMarksCacheStale([['search', 'warmEmbed']])).toBe(false);
  });
});

describe('createQueryClient', () => {
  it('marks every cached query stale after a mutation, without refetching', async () => {
    const queryClient = seeded();
    await run(queryClient, [['dashboard', 'channels', 'addToPlaylist']]);

    expect(stale(queryClient, UPLOADS)).toBe(true);
    expect(stale(queryClient, PUBLIC_CHANNEL)).toBe(true);
    // Marked only: the cached data is still there until a page refetches it.
    expect(queryClient.getQueryData(UPLOADS)).toEqual({ total: 1 });
  });

  it('also marks after a failed mutation, which may have changed some data', async () => {
    const queryClient = seeded();
    await run(
      queryClient,
      [['dashboard', 'channels', 'deleteUploadRecord']],
      () => Promise.reject(new Error('one of five failed')),
    );

    expect(stale(queryClient, UPLOADS)).toBe(true);
  });

  it('leaves search results fresh, so going back to them does not rerun the search', async () => {
    const queryClient = seeded();
    await run(queryClient, [['media', 'rateMedia']]);

    expect(stale(queryClient, PUBLIC_CHANNEL)).toBe(true);
    expect(stale(queryClient, SEARCH)).toBe(false);
  });

  it('leaves the cache fresh after a telemetry mutation', async () => {
    const queryClient = seeded();
    await run(queryClient, [['media', 'recordViewSeconds']]);

    expect(stale(queryClient, UPLOADS)).toBe(false);
    expect(stale(queryClient, PUBLIC_CHANNEL)).toBe(false);
  });

  it('keeps the one-minute staleTime for queries', () => {
    expect(createQueryClient().getDefaultOptions().queries?.staleTime).toBe(
      60_000,
    );
  });
});

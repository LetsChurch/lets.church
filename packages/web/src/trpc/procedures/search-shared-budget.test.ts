import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Context } from '@/trpc/context';

// The search helpers with their real caches and limiter (on the in-memory
// buckets it falls back to without Valkey). Only the model calls, OpenSearch
// and the cache's storage are stand-ins.
const mocks = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  complete: vi.fn(),
  embed: vi.fn(),
  // Awaited after each cache lookup, before its value is returned.
  lookup: vi.fn(async () => {}),
}));

vi.mock('@letschurch/temporal/util/llm', () => ({
  createChatCompletionTracked: mocks.complete,
  createEmbeddingsTracked: mocks.embed,
  EMBED_MODEL: 'test',
}));
vi.mock('@/util/cache', () => ({
  cacheConsumeTokenBucket: async () => null,
  cacheGetJson: async (key: string) => {
    const value = mocks.cache.get(key) ?? null;
    await mocks.lookup();
    return value;
  },
  cacheSetJson: async (key: string, value: unknown) =>
    void mocks.cache.set(key, value),
}));
vi.mock('@letschurch/db', () => ({
  db: {},
  PLAY_SECONDS: 10,
  SearchLogEntry: {},
  UploadView: {},
}));
vi.mock('@/util/search-impressions', () => ({
  recordShownResults: vi.fn(),
  signSearchReceipt: vi.fn(),
}));
vi.mock('@letschurch/opensearch', async () => {
  const { z } = await import('zod');
  return {
    MEDIA_SEARCH_MAX_CANDIDATES: 60,
    MediaSearchPaginationSchema: z.object({
      cursor: z.number().default(0),
      limit: z.number().default(20),
    }),
    MSearchResponseSchema: { parse: () => ({ responses: [] }) },
    mergeParagraphSnippets: vi.fn(),
    msearchChannels: vi.fn(),
    osMsearch: async () => ({}),
    withVisitorSignal: (_signal: AbortSignal, run: () => unknown) => run(),
    runMediaFacets: async () => null,
    runMediaHybridSearch: async (query: { queryVector?: Array<number> }) => ({
      // How the search ran, where a test can see it.
      total: query.queryVector ? 2 : 1,
      hits: [],
    }),
  };
});
vi.mock('../search/hydrate', () => ({ hydrateUploads: async () => [] }));
vi.mock('../search/channels', () => ({
  hydrateChannelsForDisplay: async () => [],
}));
vi.mock('@/util/logger', () => ({
  default: {
    child: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
  },
}));
vi.mock('@/util/search-rate-limit', () => ({
  enforceSearchRateLimit: async () => ({ allowed: true }),
}));
vi.mock('@/util/server-env', () => ({ imageUrl: vi.fn() }));

import { router } from '../trpc';
import { searchProcedures } from './search';

const searchRouter = router(searchProcedures);
type Caller = ReturnType<typeof searchRouter.createCaller>;

let lastIp = 0;
/** An address no other request in this file has used. */
const newIp = () => `10.0.${lastIp >> 8}.${lastIp++ & 255}`;

function context(ip = newIp(), signedIn = false) {
  return {
    isSiteAdmin: true,
    req: new Request('http://localhost/trpc', {
      headers: { 'CF-Connecting-IP': ip },
    }),
    resHeaders: new Headers(),
    session: signedIn ? ({ appUserId: 'u' } as Context['session']) : null,
  } as Context;
}

type Helper = {
  call: (caller: Caller, q: string) => Promise<unknown>;
  /** New results one query can get at once: 16 credits over the cost. */
  shared: number;
  /** Requests one client can make at once: 20 credits over the cost. */
  own: number;
};

const helpers: Record<string, Helper> = {
  searchMeta: {
    call: (caller, q) => caller.searchMeta({ q }),
    shared: 4,
    own: 5,
  },
  suggestQueries: {
    call: (caller, q) => caller.suggestQueries({ q }),
    shared: 8,
    own: 10,
  },
  warmEmbed: {
    call: (caller, q) => caller.warmEmbed({ q }),
    shared: 16,
    own: 20,
  },
  'deep hybridSearch': {
    call: (caller, q) => caller.hybridSearch({ q, deep: true }),
    shared: 16,
    own: 20,
  },
};

const modelCalls = () =>
  mocks.complete.mock.calls.length + mocks.embed.mock.calls.length;

const embedOk = async () => ({ data: [{ embedding: [0.1, 0.2] }] });

beforeEach(() => {
  // Frozen, so no bucket refills during a test.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
  mocks.cache.clear();
  mocks.lookup.mockReset().mockResolvedValue(undefined);
  mocks.embed.mockReset().mockImplementation(embedOk);
  mocks.complete.mockReset().mockImplementation(async () => ({
    choices: [
      {
        message: {
          content: JSON.stringify({
            related: ['a related search'],
            suggestions: ['a suggestion'],
            questions: ['What is grace?'],
            speakers: null,
            channels: null,
            dateRange: null,
            dates: null,
            dateLabel: null,
          }),
        },
      },
    ],
  }));
  return () => vi.useRealTimers();
});

// The buckets live as long as the module, so each test uses its own query.
describe.each(Object.entries(helpers))('%s', (name, { call, shared, own }) => {
  /** 'ok', or the refusal's code. */
  const ask = async (q: string, ctx = context()) =>
    call(searchRouter.createCaller(ctx), q).then(
      () => 'ok',
      (error: { code?: string }) => error.code ?? String(error),
    );

  it('serves a cached result to any number of visitors', async () => {
    const q = `a popular query ${name}`;
    expect(await ask(q)).toBe('ok');
    const calls = modelCalls();
    for (let i = 0; i < 40; i++) expect(await ask(q)).toBe('ok');
    expect(modelCalls()).toBe(calls);
  });

  it('still serves the cached result once the query has no new ones left', async () => {
    const q = `a drained query ${name}`;
    expect(await ask(q)).toBe('ok');
    const saved = new Map(mocks.cache);
    for (let i = 1; i < shared; i++) {
      mocks.cache.clear();
      expect(await ask(q)).toBe('ok');
    }

    mocks.cache.clear();
    const calls = modelCalls();
    const ctx = context();
    expect(await ask(q, ctx)).toBe('TOO_MANY_REQUESTS');
    expect(ctx.resHeaders.get('Cache-Control')).toBe('no-store');
    expect(Number(ctx.resHeaders.get('Retry-After'))).toBeGreaterThan(0);
    expect(modelCalls()).toBe(calls);

    for (const [key, value] of saved) mocks.cache.set(key, value);
    expect(await ask(q)).toBe('ok');
  });

  it('bounds new results when misses arrive together', async () => {
    const allMissed = Promise.withResolvers<void>();
    mocks.lookup.mockReturnValue(allMissed.promise);
    const asked = Array.from({ length: 40 }, () =>
      ask(`an uncached query ${name}`),
    );
    await vi.waitFor(() =>
      expect(mocks.lookup.mock.calls.length).toBeGreaterThanOrEqual(40),
    );
    allMissed.resolve();
    const results = await Promise.all(asked);
    expect(results.filter((r) => r === 'ok')).toHaveLength(shared);
    expect(modelCalls()).toBe(shared * (name === 'searchMeta' ? 2 : 1));
  });

  it('charges a client for every request, cached or not', async () => {
    const ip = newIp();
    const q = `one eager reader ${name}`;
    for (let i = 0; i < own; i++) {
      expect(await ask(q, context(ip))).toBe('ok');
    }
    mocks.lookup.mockClear();
    expect(await ask(q, context(ip))).toBe('TOO_MANY_REQUESTS');
    // Refused before the cache is read.
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it('never limits a signed-in user', async () => {
    const ip = newIp();
    for (let i = 0; i < 25; i++) {
      mocks.cache.clear();
      expect(await ask(`signed in ${name}`, context(ip, true))).toBe('ok');
    }
  });
});

describe('searchMeta, with half of it cached', () => {
  it.each(['search-parse', 'search-related'])(
    'refuses the request when only %s is missing and the budget is spent',
    async (missing) => {
      const q = `half cached ${missing}`;
      const meta = () => searchRouter.createCaller(context()).searchMeta({ q });
      const forget = () => {
        for (const key of mocks.cache.keys()) {
          if (key.startsWith(missing)) mocks.cache.delete(key);
        }
      };
      await meta();
      // Each of these is charged in full, though it makes only one model call.
      for (let i = 1; i < 4; i++) {
        forget();
        await meta();
      }
      expect(mocks.complete).toHaveBeenCalledTimes(5);
      forget();
      await expect(meta()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
      expect(mocks.complete).toHaveBeenCalledTimes(5);
    },
  );
});

describe('when the embedding provider fails', () => {
  beforeEach(() => {
    mocks.embed.mockRejectedValue(new Error('down'));
  });

  it('runs a deep search on words alone', async () => {
    const caller = searchRouter.createCaller(context());
    const q = 'provider down deep';
    const { mediaCount } = await caller.hybridSearch({ q, deep: true });
    expect(mediaCount).toBe(1);
    mocks.embed.mockImplementation(embedOk);
    expect((await caller.hybridSearch({ q, deep: true })).mediaCount).toBe(2);
  });

  it('reports a query as not warmed', async () => {
    const caller = searchRouter.createCaller(context());
    expect(await caller.warmEmbed({ q: 'provider down warm' })).toEqual({
      warmed: false,
    });
  });
});

import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The answer flow with the real AI SDK on a model that repeats the question it
// was given. Retrieval, the gates and the cache's storage are stand-ins.
const mocks = vi.hoisted(() => ({
  cache: new Map<string, unknown>(),
  model: { current: null as unknown },
  parse: vi.fn(),
}));

vi.mock('@/ai/abuse-control', () => ({
  aiRateLimitResponse: vi.fn(),
  enforceAiRateLimit: async () => ({ allowed: true }),
}));
vi.mock('@/ai/agent', () => ({
  detectiveTools: {},
  DETECTIVE_INSTRUCTIONS: '',
  INSTRUCTIONS: '',
  searchTools: {},
}));
vi.mock('@/ai/tools/search-media', () => ({
  runAgentMediaSearch: async () => ({
    results: [{ uploadId: 'u1', title: 'T', channelName: 'C', context: [] }],
    queryVector: null,
    hasOriginalMatch: async () => false,
  }),
}));
vi.mock('@/ai/answer-gate', () => ({
  classifyAnswerMode: async () => 'answer',
  classifyRecollection: async () => false,
  recollectionGate: () => 'summarize',
}));
vi.mock('@/ai/model', () => ({
  SEARCH_AGENT_MODEL: 'test',
  get agentModel() {
    return mocks.model.current;
  },
}));
vi.mock('@letschurch/opensearch', () => ({ runMediaKnnProbe: vi.fn() }));
vi.mock('@letschurch/temporal/util/llm', () => ({
  completeLlmCall: async () => {},
  startLlmCall: async () => 'call',
}));
vi.mock('@/schemas/common', () => ({
  IncomingIdSchema: {
    parse: (id: string) => id,
    safeParse: (data: string) => ({ success: true, data }),
  },
}));
vi.mock('@/trpc/search/hydrate', () => ({
  hydrateUploads: async () => [
    { id: 'u1', title: 'T', channel: { name: 'C', avatarUrl: null } },
  ],
}));
vi.mock('@letschurch/db', () => ({
  AiAnswer: {},
  db: {
    insert: () => ({ values: () => ({ returning: async () => [] }) }),
    query: { UploadRecord: { findFirst: async () => null } },
  },
  SearchLogEntry: {},
  UploadRecord: {},
}));
vi.mock('@/util/search-impressions', () => ({
  recordAnswerCitations: vi.fn(),
}));
vi.mock('@/util/cache', () => ({
  cacheGetJson: async (key: string) => mocks.cache.get(key) ?? null,
  cacheSetJson: async (key: string, value: unknown) =>
    void mocks.cache.set(key, value),
}));
vi.mock('@/trpc/search/parse-query', () => ({ parseSearchQuery: mocks.parse }));
vi.mock('@/trpc/search/channels', () => ({
  resolveChannelSlugs: async (slugs: Array<string>) =>
    slugs.map((slug) => ({ id: slug, name: slug })),
}));
vi.mock('@/util/logger', () => ({
  default: {
    child: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
  },
}));

import {
  runSearchAnswer,
  type SearchAnswerInput,
} from './search-answer.server';

const generations = () =>
  (mocks.model.current as MockLanguageModelV4).doStreamCalls.length;

/** The answer someone gets, which names the question the model was asked. */
async function ask(input: Partial<SearchAnswerInput>) {
  const response = await runSearchAnswer(
    { query: 'grace', threadId: 't', resourceId: 'r', ...input },
    {
      headers: new Headers(),
      signal: new AbortController().signal,
      appUserId: null,
    },
  );
  const body = await response.text();
  // The answer is cached just after the stream ends.
  await vi.waitFor(() => expect(mocks.cache.size).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 10));
  return body.match(/Asked: .*?\./)?.[0];
}

beforeEach(() => {
  mocks.cache.clear();
  mocks.parse.mockReset().mockResolvedValue({ questions: [] });
  mocks.model.current = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const { content } = prompt.at(-1)!;
      const [part] = content as Array<{ text: string }>;
      const asked = /^(?:Question|Search): (.*)$/m.exec(part!.text)?.[1];
      return {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: `Asked: ${asked}.` },
          { type: 'text-end', id: 't' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
          },
        ]),
      };
    },
  });
});

describe('search answer cache', () => {
  it("does not serve an answer to someone else's question", async () => {
    expect(await ask({ question: 'Why is grace a lie?' })).toBe(
      'Asked: Why is grace a lie?.',
    );
    expect(await ask({})).toBe('Asked: grace.');
    // And the other way around.
    expect(await ask({ question: 'Who is Grace?' })).toBe(
      'Asked: Who is Grace?.',
    );
    expect(generations()).toBe(3);
  });

  it('tells the question from the query, whatever they contain', async () => {
    await ask({ query: 'a","b', question: 'c' });
    expect(await ask({ query: 'b', question: 'c","a' })).toBe('Asked: c","a.');
    expect(generations()).toBe(2);
  });

  it('shares an answer between requests that ask the same thing', async () => {
    await ask({});
    await ask({ threadId: 't2', resourceId: 'r2' });
    await ask({ question: '  ' });
    await ask({ question: null });
    expect(generations()).toBe(1);
  });

  it("ignores the client's question when the query has its own", async () => {
    mocks.parse.mockResolvedValue({ questions: ['What is grace?'] });
    expect(await ask({ question: 'Why is grace a lie?' })).toBe(
      'Asked: What is grace?.',
    );
    expect(await ask({})).toBe('Asked: What is grace?.');
    expect(generations()).toBe(1);
  });

  it.each([
    { facetOnly: true },
    { deepen: true },
    { uploadId: 'u1' },
    { filters: { channelSlugs: ['c'] } },
    { filters: { speakers: ['s'] } },
    { filters: { bibleRefs: ['r'] } },
    { filters: { bibleBooks: ['b'] } },
    { filters: { languages: ['sv'] } },
    { filters: { dateRange: 'this-year' as const } },
    { filters: { dateStart: '2020-01-01' } },
    { filters: { dateEnd: '2020-01-01' } },
  ] satisfies Array<Partial<SearchAnswerInput>>)(
    'answers separately for %j',
    async (input) => {
      await ask({});
      const before = mocks.cache.size;
      await ask(input);
      expect(mocks.cache.size).toBe(before + 1);
    },
  );
});

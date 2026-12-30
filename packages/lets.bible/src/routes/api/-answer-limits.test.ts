import { beforeEach, describe, expect, it, vi } from 'vitest';

// The answer route with its real limiter, on the in-memory buckets it falls
// back to without Valkey.
const { cache, lookup, streamText } = vi.hoisted(() => ({
  cache: new Map<string, string>(),
  // Awaited after each cache lookup, before its answer is returned.
  lookup: vi.fn(async () => {}),
  streamText: vi.fn(),
}));

vi.mock('@/util/cache', () => ({
  cacheConsumeTokenBucket: async () => null,
  cacheGet: async (key: string) => {
    const value = cache.get(key) ?? null;
    await lookup();
    return value;
  },
  cacheSet: async (key: string, value: string) => void cache.set(key, value),
}));
vi.mock('@/ai/model', () => ({ ANSWER_MODEL: 'test', answerModel: {} }));
vi.mock('@/search/search', () => ({
  hybridSearchVerses: async () => [
    { name: 'Ephesians', chapter: 2, verse: 8, text: 'By grace...' },
  ],
}));
vi.mock('ai', () => ({ isStepCount: vi.fn(), streamText }));
vi.mock('@/ai/gate', () => ({
  classifyScriptureAnswerable: async () => true,
  classifyVerseRecollection: vi.fn(),
  recollectionGate: () => 'answer',
}));
vi.mock('@/ai/agent', () => ({
  detectiveTools: {},
  INSTRUCTIONS: '',
  VERSE_DETECTIVE_INSTRUCTIONS: '',
}));
vi.mock('@/ai/answer-stream', () => ({ channelChunk: vi.fn() }));

import { Route } from './answer';

const { POST } = (
  Route.options as unknown as {
    server: {
      handlers: { POST: (c: { request: Request }) => Promise<Response> };
    };
  }
).server.handlers;

/** Asks a question from an IP, reads the whole answer, returns the status. */
async function ask(ip: string, q: string) {
  const response = await POST({
    request: new Request('https://example.com/api/answer', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': ip },
      body: JSON.stringify({ q, translation: 'BSB' }),
    }),
  });
  await response.text();
  return response.status;
}

const count = (statuses: Array<number>, status: number) =>
  statuses.filter((s) => s === status).length;

// The buckets live as long as the module, so each test uses its own question
// and its own addresses.
describe('answer limits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    cache.clear();
    lookup.mockReset().mockResolvedValue(undefined);
    streamText.mockReset().mockImplementation(() => ({
      finishReason: Promise.resolve('stop'),
      textStream: (async function* () {
        yield 'An answer';
      })(),
    }));
    return () => vi.useRealTimers();
  });

  it('serves a cached answer to any number of visitors', async () => {
    const statuses: Array<number> = [];
    for (let i = 0; i < 30; i++) {
      statuses.push(await ask(`198.51.100.${i}`, 'a popular question'));
    }
    expect(count(statuses, 200)).toBe(30);
    expect(streamText).toHaveBeenCalledOnce();
  });

  it('still serves the cached answer when the question has no new answers left', async () => {
    const q = 'a drained question';
    expect(await ask('192.0.2.1', q)).toBe(200);
    const saved = new Map(cache);
    cache.clear();
    streamText.mockImplementation(() => ({
      finishReason: Promise.resolve('stop'),
      textStream: (async function* () {})(),
    }));
    for (let i = 2; i <= 8; i++) await ask(`192.0.2.${i}`, q);
    expect(await ask('192.0.2.9', q)).toBe(429);
    for (const [key, value] of saved) cache.set(key, value);
    expect(await ask('192.0.2.10', q)).toBe(200);
  });

  it('bounds new answers to one question when misses arrive together', async () => {
    // Hold each request at its cache miss until all 30 have missed. They start
    // one by one: Vitest hands the real modules, not the mocks, to requests
    // that import them at the same moment.
    const allMissed = Promise.withResolvers<void>();
    lookup.mockReturnValue(allMissed.promise);
    const asked: Array<Promise<number>> = [];
    for (let i = 0; i < 30; i++) {
      asked.push(ask(`203.0.113.${i}`, 'an uncached question'));
      await vi.waitUntil(() => lookup.mock.calls.length === i + 1, {
        interval: 1,
      });
    }
    allMissed.resolve();
    const statuses = await Promise.all(asked);
    // 16 credits at 2 per answer.
    expect(count(statuses, 200)).toBe(8);
    expect(count(statuses, 429)).toBe(22);
    expect(streamText).toHaveBeenCalledTimes(8);
  });

  it('limits how fast one client reads cached answers', async () => {
    const statuses: Array<number> = [];
    for (let i = 0; i < 12; i++) {
      statuses.push(await ask('192.0.2.200', 'one eager reader'));
    }
    // 20 credits at 2 per request.
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429, 429]);
  });

  it('counts an IPv6 /64 as one client', async () => {
    const statuses: Array<number> = [];
    for (let i = 0; i < 12; i++) {
      statuses.push(await ask(`2001:db8:1:2::${i + 1}`, `question ${i}`));
    }
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429, 429]);
    expect(await ask('2001:db8:1:3::1', 'next network')).toBe(200);
  });
});

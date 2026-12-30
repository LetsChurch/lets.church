import { beforeEach, describe, expect, it, vi } from 'vitest';

// The answer route with its real limiter, on the in-memory buckets it falls
// back to without Valkey.
const { cache, classify, gate, lookup, streamText } = vi.hoisted(() => ({
  cache: new Map<string, string>(),
  classify: vi.fn(),
  gate: vi.fn(),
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
vi.mock('@/ai/model', () => ({
  ANSWER_MODEL: 'test',
  answerModel: {},
}));
vi.mock('@/search/search', () => ({
  hybridSearchVerses: async () => [
    { name: 'Ephesians', chapter: 2, verse: 8, text: 'By grace...' },
  ],
}));
vi.mock('ai', () => ({ isStepCount: vi.fn(), streamText }));
vi.mock('@/ai/gate', () => ({
  classifyScriptureAnswerable: async () => true,
  classifyVerseRecollection: classify,
  recollectionGate: gate,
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
async function ask(ip: string, q: string, deepen = false) {
  return (await post(ip, q, deepen)).status;
}

async function post(ip: string, q: string, deepen = false) {
  const response = await POST({
    request: new Request('https://example.com/api/answer', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': ip },
      body: JSON.stringify({ q, translation: 'BSB', deepen }),
    }),
  });
  await response.text();
  return response;
}

const count = (statuses: Array<number>, status: number) =>
  statuses.filter((s) => s === status).length;

// The buckets live as long as the module, so each test uses its own question
// and its own addresses.
/** Ask from `n` addresses that all miss the cache before any gets an answer. */
async function askTogether(n: number, network: string, q: string) {
  const allMissed = Promise.withResolvers<void>();
  lookup.mockReturnValue(allMissed.promise);
  const asked: Array<Promise<number>> = [];
  // They start one by one: Vitest hands the real modules, not the mocks, to
  // requests that import them at the same moment.
  for (let i = 0; i < n; i++) {
    asked.push(ask(`${network}.${i}`, q));
    await vi.waitUntil(() => lookup.mock.calls.length === i + 1, {
      interval: 1,
    });
  }
  allMissed.resolve();
  return Promise.all(asked);
}

describe('answer limits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    cache.clear();
    classify.mockReset().mockResolvedValue(true);
    gate.mockReset().mockReturnValue('summarize');
    lookup.mockReset().mockResolvedValue(undefined);
    streamText.mockReset().mockImplementation(() => ({
      finishReason: Promise.resolve('stop'),
      textStream: (async function* () {
        yield 'An answer';
      })(),
      // What the verse-finder reads.
      fullStream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-delta', text: 'A verse' });
          controller.enqueue({ type: 'finish', finishReason: 'stop' });
          controller.close();
        },
      }),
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
    const statuses = await askTogether(30, '203.0.113', 'an uncached question');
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

  // The gate can choose the verse-finder by rule, or by asking a model.
  describe.each(['dig', 'ambiguous'])('verse-finder chosen: %s', (decision) => {
    const only = decision === 'dig' ? 1 : 2;
    beforeEach(() => void gate.mockReturnValue(decision));

    it('costs a client what "Find the verse" does', async () => {
      const chosen: Array<number> = [];
      const button: Array<number> = [];
      for (let i = 0; i < 6; i++) {
        chosen.push(await ask(`192.0.2.1${only}0`, `chosen ${decision} ${i}`));
        button.push(
          await ask(`192.0.2.1${only}1`, `button ${decision} ${i}`, true),
        );
      }
      // 20 credits at 4 each.
      expect(button).toEqual([200, 200, 200, 200, 200, 429]);
      expect(chosen).toEqual(button);
      expect(streamText).toHaveBeenCalledTimes(10);
    });

    it('costs a question what "Find the verse" does', async () => {
      const statuses: Array<number> = [];
      for (let i = 0; i < 5; i++) {
        cache.clear();
        statuses.push(
          await ask(`198.51.${only}00.${i}`, `one verse ${decision}`),
        );
      }
      // 16 credits at 4 each.
      expect(statuses).toEqual([200, 200, 200, 200, 429]);
      expect(streamText).toHaveBeenCalledTimes(4);
    });

    it('costs nothing extra once the answer is cached', async () => {
      const ip = `192.0.2.1${only}2`;
      const statuses: Array<number> = [];
      // 4 for the first, then 2 each to read it.
      for (let i = 0; i < 10; i++) {
        statuses.push(await ask(ip, `a cached verse ${decision}`));
      }
      expect(statuses).toEqual([...Array<number>(9).fill(200), 429]);
      expect(streamText).toHaveBeenCalledOnce();
    });

    it('answers as many people asking at once as the budget covers', async () => {
      const statuses = await askTogether(
        8,
        `203.0.${only}02`,
        `asked together ${decision}`,
      );
      expect(count(statuses, 200)).toBe(4);
      expect(streamText).toHaveBeenCalledTimes(4);
    });

    it('answers in the end, however often people keep asking', async () => {
      const q = `a contested verse ${decision}`;
      // Spend the question's budget with nothing cached.
      for (let i = 0; i < 8; i++) {
        await ask(`203.0.${only}00.${i}`, q);
        cache.delete([...cache.keys()].find((k) => k.includes('answer:v'))!);
      }
      // A visitor every 20 seconds, as fast as the budget gains 2 credits.
      const statuses: Array<number> = [];
      for (let i = 0; i < 6; i++) {
        vi.setSystemTime(Date.now() + 20_000);
        // Written differently each time, as it's still one question.
        const written = q.replace(' ', ' '.repeat(i + 2));
        statuses.push(await ask(`203.0.${only}01.${i}`, written));
      }
      expect(statuses).toContain(200);
    });

    it('keeps the ordinary charge when it refuses, and says when to retry', async () => {
      const ip = `192.0.2.1${only}3`;
      const drain = (n: number) => ask(ip, `drain ${decision} ${n}`, true);
      for (let n = 0; n < 4; n++) await drain(n);
      cache.clear();
      gate.mockReturnValue('summarize');
      expect(await ask(ip, `ordinary ${decision}`)).toBe(200);
      gate.mockReturnValue(decision);
      classify.mockClear();
      streamText.mockClear();

      // 2 credits left: enough to choose the verse-finder, not to run it.
      const refused = await post(ip, `refused ${decision}`);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('Cache-Control')).toBe('no-store');
      expect(streamText).not.toHaveBeenCalled();
      // The choice was paid for, so it can't be asked for again for free.
      expect(await ask(ip, `refused ${decision}`)).toBe(429);
      expect(classify).toHaveBeenCalledTimes(decision === 'dig' ? 0 : 1);

      // Waiting that long is enough for the whole price, not just the rest.
      const wait = Number(refused.headers.get('Retry-After'));
      expect(wait).toBe(32);
      vi.setSystemTime(Date.now() + wait * 1000);
      expect(await ask(ip, `refused ${decision}`)).toBe(200);
    });
  });

  it('answers as many ordinary questions at once when a model chooses', async () => {
    gate.mockReturnValue('ambiguous');
    classify.mockResolvedValue(false);
    const statuses = await askTogether(10, '203.0.113', 'asked by many');
    expect(count(statuses, 200)).toBe(8);
  });

  it('charges an ordinary answer the ordinary price when a model chose it', async () => {
    gate.mockReturnValue('ambiguous');
    classify.mockResolvedValue(false);
    const statuses: Array<number> = [];
    for (let i = 0; i < 9; i++) {
      cache.clear();
      statuses.push(await ask(`203.0.113.${i}`, 'not a verse after all'));
    }
    // 16 credits at 2 each.
    expect(statuses).toEqual([...Array<number>(8).fill(200), 429]);
  });

  it("spends none of a question's budget on clients who can't pay", async () => {
    const q = 'refused for the client';
    for (let i = 0; i < 8; i++) {
      // Leave each 2 credits: enough to ask, not to run the verse-finder.
      const broke = `198.18.0.${i}`;
      for (let n = 0; n < 4; n++) await ask(broke, `spend ${i} ${n}`, true);
      gate.mockReturnValue('summarize');
      await ask(broke, `an ordinary one ${i}`);
      gate.mockReturnValue('ambiguous');
      expect(await ask(broke, q)).toBe(429);
    }
    const statuses: Array<number> = [];
    for (let i = 0; i < 5; i++) {
      cache.clear();
      statuses.push(await ask(`198.18.1.${i}`, q));
    }
    expect(statuses).toEqual([200, 200, 200, 200, 429]);
  });

  it("keeps a client's charge when the question's budget refuses", async () => {
    // Leave the question 2 of its 16 credits.
    gate.mockReturnValue('summarize');
    for (let i = 0; i < 7; i++) {
      cache.clear();
      await ask(`203.0.113.${i}`, 'nearly drained');
    }
    cache.clear();
    gate.mockReturnValue('ambiguous');
    // Each try costs the client 4 of its 20, so it can make the model choose
    // only 5 times.
    const waits: Array<string | null> = [];
    for (let i = 0; i < 6; i++) {
      const refused = await post('203.0.113.50', 'nearly drained');
      expect(refused.status).toBe(429);
      waits.push(refused.headers.get('Retry-After'));
    }
    expect(classify).toHaveBeenCalledTimes(5);
    // 2 more credits at one per 10 seconds, and then it is answered.
    expect(waits.slice(0, 5)).toEqual(Array(5).fill('20'));
    vi.setSystemTime(Date.now() + 20_000);
    expect(await ask('203.0.113.51', 'nearly drained')).toBe(200);
  });
});

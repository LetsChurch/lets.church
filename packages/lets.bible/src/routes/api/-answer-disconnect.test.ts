import { tool } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// The answer route with the real AI SDK on a scripted model, for what happens
// to an answer nobody is reading any more.
const { cache, gate, limit, model } = vi.hoisted(() => ({
  cache: new Map<string, string>(),
  gate: vi.fn(),
  limit: vi.fn(),
  model: { current: null as unknown },
}));

vi.mock('@/util/cache', () => ({
  cacheGet: async (key: string) => cache.get(key) ?? null,
  cacheSet: async (key: string, value: string) => void cache.set(key, value),
}));
vi.mock('@/util/rate-limit', () => ({
  answerRateLimitResponse: vi.fn(),
  enforceAnswerClientLimit: async () => ({ allowed: true }),
  enforceAnswerGenerationLimit: limit,
  enforceAnswerClientUpgrade: async () => ({ allowed: true }),
  enforceAnswerQuestionUpgrade: async () => ({ allowed: true }),
  returnAnswerCharge: async () => {},
}));
vi.mock('@/ai/model', () => ({
  ANSWER_MODEL: 'test',
  get answerModel() {
    return model.current;
  },
}));
vi.mock('@/search/search', () => ({
  hybridSearchVerses: async () => [
    { name: 'Ephesians', chapter: 2, verse: 8, text: 'By grace...' },
  ],
}));
vi.mock('@/ai/gate', () => ({
  classifyScriptureAnswerable: async () => true,
  classifyVerseRecollection: vi.fn(),
  recollectionGate: gate,
}));
vi.mock('@/ai/agent', () => ({
  detectiveTools: {
    grepVerse: tool({
      inputSchema: z.object({ phrase: z.string() }),
      execute: async () => ({ matches: [] }),
    }),
  },
  INSTRUCTIONS: '',
  VERSE_DETECTIVE_INSTRUCTIONS: '',
}));

import { Route } from './answer';

const { POST } = (
  Route.options as unknown as {
    server: {
      handlers: { POST: (c: { request: Request }) => Promise<Response> };
    };
  }
).server.handlers;

const ask = () =>
  POST({
    request: new Request('https://example.com/api/answer', {
      method: 'POST',
      body: JSON.stringify({ q: 'grace', translation: 'BSB' }),
    }),
  });

type Part =
  Awaited<
    ReturnType<MockLanguageModelV4['doStream']>
  >['stream'] extends ReadableStream<infer P>
    ? P
    : never;

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const finish = (unified: 'stop' | 'length' | 'error' | 'tool-calls'): Part => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage,
});
const text = (delta: string): Part => ({ type: 'text-delta', id: 't', delta });
const start: Part = { type: 'text-start', id: 't' };
const end: Part = { type: 'text-end', id: 't' };

/** A model whose answer the test writes, part by part. */
function writtenModel() {
  const { readable, writable } = new TransformStream<Part, Part>(
    {},
    { highWaterMark: 100 },
    { highWaterMark: 100 },
  );
  model.current = new MockLanguageModelV4({
    doStream: async () => ({ stream: readable }),
  });
  const writer = writable.getWriter();
  writer.closed.catch(() => {});
  return writer;
}

const saved = () => [...cache.values()].map((v) => JSON.parse(v).answer);
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe.each([
  ['topical', 'summarize'],
  ['verse-finder', 'dig'],
])('%s answer', (_name, decision) => {
  beforeEach(() => {
    cache.clear();
    gate.mockReset().mockReturnValue(decision);
    limit.mockReset().mockResolvedValue({ allowed: true });
  });

  it('is finished and saved after the visitor leaves', async () => {
    const answer = writtenModel();
    const reader = (await ask()).body!.getReader();
    await answer.write(start);
    await answer.write(text('By grace '));
    await reader.read();
    await reader.cancel();
    await answer.write(text('through faith.'));
    await answer.write(end);
    await answer.write(finish('stop'));
    await answer.close();

    await vi.waitFor(() =>
      expect(saved()).toEqual(['By grace through faith.']),
    );
    // The next visitor gets it without paying for a new one.
    expect(await (await ask()).text()).toBe('By grace through faith.');
    expect(limit).toHaveBeenCalledOnce();
  });

  it('is saved when the visitor leaves before the first word', async () => {
    const answer = writtenModel();
    await (await ask()).body!.cancel();
    for (const part of [start, text('By grace.'), end, finish('stop')]) {
      await answer.write(part);
    }
    await answer.close();
    await vi.waitFor(() => expect(saved()).toEqual(['By grace.']));
  });

  it.each([
    ['cut off by the token limit', [end, finish('length')]],
    [
      'broken off by a provider error',
      [{ type: 'error', error: new Error('overloaded') }, finish('error')],
    ],
  ] satisfies Array<[string, Array<Part>]>)(
    'is shown but not saved when %s',
    async (_why, ending) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      model.current = new MockLanguageModelV4({
        doStream: async () => ({
          stream: convertArrayToReadableStream([
            start,
            text('By grace'),
            ...ending,
          ]),
        }),
      });
      expect(await (await ask()).text()).toContain('By grace');
      await settle();
      expect(saved()).toEqual([]);
    },
  );

  it('is shown but not saved when the connection to the model drops', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = writtenModel();
    const body = (await ask()).text();
    await answer.write(start);
    await answer.write(text('By grace'));
    await settle();
    await answer.abort(new Error('socket hang up'));
    expect(await body).toContain('By grace');
    await settle();
    expect(saved()).toEqual([]);
  });
});

describe('verse-finder bounds', () => {
  beforeEach(() => {
    cache.clear();
    gate.mockReset().mockReturnValue('dig');
    limit.mockReset().mockResolvedValue({ allowed: true });
  });

  it('stops an abandoned search at the step limit, and saves no half answer', async () => {
    let steps = 0;
    model.current = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream<Part>([
          start,
          text('Let me look. '),
          end,
          {
            type: 'tool-call',
            toolCallId: `c${++steps}`,
            toolName: 'grepVerse',
            input: '{"phrase":"grace"}',
          },
          finish('tool-calls'),
        ]),
      }),
    });
    await (await ask()).body!.cancel();
    await vi.waitFor(() => expect(steps).toBe(10));
    await settle();
    expect(steps).toBe(10);
    expect(saved()).toEqual([]);
  });

  it('gives up on an abandoned search at the deadline', async () => {
    vi.useFakeTimers();
    try {
      const answer = writtenModel();
      await (await ask()).body!.cancel();
      await answer.write(start);
      await answer.write(text('By grace'));
      await vi.advanceTimersByTimeAsync(125_000);
      // Too late to count.
      await answer.write(text(' through faith.'));
      await answer.write(end);
      await answer.write(finish('stop'));
      await answer.close();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(saved()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  cacheGet,
  cacheSet,
  classifyScriptureAnswerable,
  enforceAnswerClientLimit,
  enforceAnswerGenerationLimit,
  expensiveModelImport,
  hybridSearchVerses,
  recollectionGate,
  streamText,
} = vi.hoisted(() => ({
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  classifyScriptureAnswerable: vi.fn(),
  enforceAnswerClientLimit: vi.fn(),
  enforceAnswerGenerationLimit: vi.fn(),
  expensiveModelImport: vi.fn(),
  hybridSearchVerses: vi.fn(),
  recollectionGate: vi.fn(),
  streamText: vi.fn(),
}));

vi.mock('@/util/rate-limit', () => ({
  answerRateLimitResponse: (decision: { retryAfterSeconds: number }) =>
    new Response('limited', {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(decision.retryAfterSeconds),
      },
    }),
  enforceAnswerClientLimit,
  enforceAnswerGenerationLimit,
  enforceAnswerClientUpgrade: async () => ({ allowed: true }),
  enforceAnswerQuestionUpgrade: async () => ({ allowed: true }),
  returnAnswerCharge: async () => {},
}));
vi.mock('@/ai/model', () => {
  expensiveModelImport();
  return { ANSWER_MODEL: 'test', answerModel: {} };
});
vi.mock('@/search/search', () => ({ hybridSearchVerses }));
vi.mock('ai', () => ({ isStepCount: vi.fn(), streamText }));
vi.mock('@/util/cache', () => ({ cacheGet, cacheSet }));
vi.mock('@/ai/gate', () => ({
  classifyScriptureAnswerable,
  classifyVerseRecollection: vi.fn(),
  recollectionGate,
}));
vi.mock('@/ai/agent', () => ({
  detectiveTools: {},
  INSTRUCTIONS: 'test instructions',
  VERSE_DETECTIVE_INSTRUCTIONS: 'test detective instructions',
}));
vi.mock('@/ai/answer-stream', () => ({
  channelChunk: (channel: string, content: string) =>
    `\\u001e${channel}${content}`,
}));

import { ANSWER_MAX_BODY_BYTES, Route } from './answer';

type PostHandler = (context: { request: Request }) => Promise<Response>;

function postHandler(): PostHandler {
  const options = Route.options as unknown as {
    server: { handlers: { POST: PostHandler } };
  };
  return options.server.handlers.POST;
}

function streamedRequest(body: string): Request {
  const encoded = new TextEncoder().encode(body);
  const split = Math.floor(encoded.byteLength / 2);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded.slice(0, split));
      controller.enqueue(encoded.slice(split));
      controller.close();
    },
  });
  return new Request('https://example.com/api/answer', {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

beforeEach(() => {
  cacheGet.mockReset().mockResolvedValue(null);
  cacheSet.mockReset().mockResolvedValue(undefined);
  classifyScriptureAnswerable.mockReset().mockResolvedValue(true);
  enforceAnswerClientLimit.mockReset().mockResolvedValue({ allowed: true });
  enforceAnswerGenerationLimit.mockReset().mockResolvedValue({ allowed: true });
  expensiveModelImport.mockClear();
  hybridSearchVerses
    .mockReset()
    .mockResolvedValue([
      { name: 'Ephesians', chapter: 2, verse: 8, text: 'By grace...' },
    ]);
  recollectionGate.mockReset().mockReturnValue('answer');
  streamText.mockReset();
});

describe('answer request boundary', () => {
  it('rejects declared overflow before rate limiting or AI imports', async () => {
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        headers: { 'content-length': String(ANSWER_MAX_BODY_BYTES + 1) },
        body: JSON.stringify({ q: 'grace', translation: 'BSB' }),
      }),
    });

    expect(response.status).toBe(413);
    expect(enforceAnswerClientLimit).not.toHaveBeenCalled();
    expect(expensiveModelImport).not.toHaveBeenCalled();
  });

  it('rejects streamed overflow before rate limiting or AI imports', async () => {
    const response = await postHandler()({
      request: streamedRequest(
        JSON.stringify({
          q: 'grace',
          translation: 'BSB',
          padding: 'x'.repeat(ANSWER_MAX_BODY_BYTES),
        }),
      ),
    });

    expect(response.status).toBe(413);
    expect(enforceAnswerClientLimit).not.toHaveBeenCalled();
    expect(expensiveModelImport).not.toHaveBeenCalled();
  });

  it('preserves malformed under-limit JSON as 400', async () => {
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        body: '{',
      }),
    });

    expect(response.status).toBe(400);
    expect(enforceAnswerClientLimit).not.toHaveBeenCalled();
  });

  it('rejects before cache, retrieval, or model imports', async () => {
    enforceAnswerClientLimit.mockResolvedValueOnce({
      allowed: false,
      limitedBy: 'ip',
      retryAfterSeconds: 13,
    });
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.9' },
        body: JSON.stringify({ q: 'grace', translation: 'BSB' }),
      }),
    });

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('13');
    expect(response.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(expensiveModelImport).not.toHaveBeenCalled();
  });

  it('answers 429 for a spent question before retrieval or a model call', async () => {
    enforceAnswerGenerationLimit.mockResolvedValueOnce({
      allowed: false,
      limitedBy: 'resource',
      retryAfterSeconds: 13,
    });
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        body: JSON.stringify({ q: 'grace', translation: 'BSB' }),
      }),
    });

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('13');
    expect(classifyScriptureAnswerable).not.toHaveBeenCalled();
    expect(hybridSearchVerses).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  it('preserves the cached response shape for an allowed request', async () => {
    cacheGet.mockResolvedValueOnce(
      JSON.stringify({ answer: 'Cached answer', reasoning: null }),
    );
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        body: JSON.stringify({ q: 'grace', translation: 'BSB' }),
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('Cached answer');
    expect(enforceAnswerGenerationLimit).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  it('preserves the uncached streaming response shape for an allowed request', async () => {
    streamText.mockReturnValueOnce({
      finishReason: Promise.resolve('stop'),
      textStream: (async function* () {
        yield 'Faith';
        yield ' answer';
      })(),
    });
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        body: JSON.stringify({ q: 'grace', translation: 'BSB' }),
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('Faith answer');
    expect(cacheSet).toHaveBeenCalledWith(
      expect.stringContaining('letsbible-answer:v3:test:'),
      JSON.stringify({ answer: 'Faith answer', reasoning: null }),
      86_400,
    );
  });
});

describe('answer cache keys', () => {
  const ask = async (body: Record<string, unknown>) => {
    const response = await postHandler()({
      request: new Request('https://example.com/api/answer', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    });
    return { status: response.status, text: await response.text() };
  };

  beforeEach(() => {
    const cache = new Map<string, string>();
    cacheGet.mockImplementation(async (key: string) => cache.get(key) ?? null);
    cacheSet.mockImplementation(async (key: string, value: string) => {
      cache.set(key, value);
    });
    streamText.mockImplementation(() => ({
      finishReason: Promise.resolve('stop'),
      textStream: (async function* () {
        yield 'The real answer';
      })(),
    }));
  });

  it('refuses a translation the app does not have, before anything else', async () => {
    for (const translation of ['NIV', 'bsb', '', 'BSB:What does John 3']) {
      expect(await ask({ q: 'grace', translation })).toEqual({
        status: 400,
        text: 'Invalid request body',
      });
    }
    expect(enforceAnswerClientLimit).not.toHaveBeenCalled();
    expect(cacheGet).not.toHaveBeenCalled();
  });

  it.each(['BSB', 'MSB', 'KJV', 'WEB', undefined])(
    'accepts translation %s',
    async (translation) => {
      expect((await ask({ q: 'grace', translation })).status).toBe(200);
    },
  );

  it('does not serve an answer planted through the translation', async () => {
    // No verse has that translation id, so the search finds nothing.
    hybridSearchVerses.mockImplementation(async ({ translationId }) =>
      translationId === 'BSB'
        ? [{ name: 'John', chapter: 3, verse: 16, text: 'For God so...' }]
        : [],
    );
    await ask({ translation: 'BSB:What does John 3', q: '16 mean?' });
    expect(
      (await ask({ translation: 'BSB', q: 'What does John 3:16 mean?' })).text,
    ).toBe('The real answer');
  });

  it('does not serve an ordinary answer as a "Find the verse" result', async () => {
    await ask({ q: 'deepen:love is patient' });
    const [ordinary] = cacheGet.mock.calls.at(-1)!;
    // Any cached value ends the request at the lookup.
    cacheGet.mockResolvedValueOnce(JSON.stringify({ answer: 'x' }));
    await ask({ q: 'love is patient', deepen: true });
    const [deepened] = cacheGet.mock.calls.at(-1)!;
    expect(deepened).not.toBe(ordinary);
  });
});

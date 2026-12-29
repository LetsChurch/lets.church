import { beforeEach, describe, expect, test, vi } from 'vitest';

async function loadJev(apiKey: string | undefined) {
  vi.resetModules();
  if (apiKey === undefined) {
    vi.stubEnv('TYPESAFE_AI_API_KEY', '');
    delete process.env.TYPESAFE_AI_API_KEY;
  } else {
    vi.stubEnv('TYPESAFE_AI_API_KEY', apiKey);
  }
  return import('./jev');
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const okBody = {
  model: 'jev-1.14.0',
  answers: {
    decision: {
      type: 'choice',
      choice: 'allow',
      confidence: 0.98,
      probabilities: { allow: 0.98, review: 0.02, reject: 0 },
    },
    area_obscene: { type: 'noul', noul: 0.03 },
  },
  usage: { input_tokens: 812, output_tokens: 40 },
};

describe('decideWithJev', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  test('reports whether a key is configured', async () => {
    expect((await loadJev(undefined)).isJevConfigured()).toBe(false);
    expect((await loadJev('k')).isJevConfigured()).toBe(true);
  });

  test('treats an empty key (compose default) as not configured', async () => {
    const jev = await loadJev('');
    expect(jev.isJevConfigured()).toBe(false);
  });

  test('posts the pinned model, state and questions with the key', async () => {
    const jev = await loadJev('secret-key');
    const fetchMock = vi.fn(async () => jsonResponse(200, okBody));
    const result = await jev.decideWithJev(
      { upload: { title: 'x' } },
      { area_obscene: { type: 'noul', instructions: 'q' } },
      { fetch: fetchMock as unknown as typeof fetch },
    );
    expect(result.usage.input_tokens).toBe(812);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer secret-key',
    );
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'jev-1.14.0',
      state: { upload: { title: 'x' } },
      questions: { area_obscene: { type: 'noul', instructions: 'q' } },
    });
  });

  test('maps max_tokens_exceeded to JevInputTooLargeError', async () => {
    const jev = await loadJev('k');
    const fetchMock = vi.fn(async () =>
      jsonResponse(400, { detail: { error_type: 'max_tokens_exceeded' } }),
    );
    await expect(
      jev.decideWithJev(
        {},
        {},
        { fetch: fetchMock as unknown as typeof fetch },
      ),
    ).rejects.toBeInstanceOf(jev.JevInputTooLargeError);
  });

  test('401/403 are auth failures, other 4xx are rejections, 429 and 5xx are neither', async () => {
    const jev = await loadJev('k');
    const call = (status: number) =>
      jev.decideWithJev(
        {},
        {},
        {
          fetch: (async () =>
            jsonResponse(status, {
              detail: 'nope',
            })) as unknown as typeof fetch,
        },
      );
    await expect(call(401)).rejects.toBeInstanceOf(jev.JevAuthError);
    await expect(call(403)).rejects.toBeInstanceOf(jev.JevAuthError);
    await expect(call(422)).rejects.toBeInstanceOf(jev.JevRequestRejectedError);
    const rateLimited = await call(429).catch((e: unknown) => e);
    expect(rateLimited).not.toBeInstanceOf(jev.JevRequestRejectedError);
    const serverError = await call(503).catch((e: unknown) => e);
    expect(serverError).toBeInstanceOf(Error);
    expect(serverError).not.toBeInstanceOf(jev.JevRequestRejectedError);
  });

  test('a 429 is a rate limit carrying Retry-After', async () => {
    const jev = await loadJev('k');
    const fetchMock = vi.fn(
      async () =>
        new Response('slow down', {
          status: 429,
          headers: { 'retry-after': '12' },
        }),
    );
    const error = await jev
      .decideWithJev({}, {}, { fetch: fetchMock as unknown as typeof fetch })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(jev.JevRateLimitedError);
    expect(
      (error as InstanceType<typeof jev.JevRateLimitedError>).retryAfterMs,
    ).toBe(12_000);
  });

  test('an unexpected response shape is a bad response, not a retryable error', async () => {
    const jev = await loadJev('k');
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, { model: 'jev-1.14.0', answers: { decision: 1 } }),
    );
    await expect(
      jev.decideWithJev(
        {},
        {},
        { fetch: fetchMock as unknown as typeof fetch },
      ),
    ).rejects.toBeInstanceOf(jev.JevBadResponseError);
  });

  test('throws when no key is configured', async () => {
    const jev = await loadJev(undefined);
    await expect(jev.decideWithJev({}, {})).rejects.toThrow(
      'TYPESAFE_AI_API_KEY',
    );
  });
});

describe('decideImagesWithJev', () => {
  const ask = async (count: number) => {
    const jev = await loadJev('secret-key');
    const fetchMock = vi.fn(async () => jsonResponse(200, okBody));
    await jev.decideImagesWithJev(
      Array.from({ length: count }, (_, i) => new Uint8Array([i, 1, 2])),
      { area_obscene: { type: 'noul', instructions: 'q' } },
      { model: 'jev-x', fetch: fetchMock as unknown as typeof fetch },
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    const form = init.body as FormData;
    const request = JSON.parse(await (form.get('request') as File).text()) as {
      model: string;
      state: { image: string | string[] };
      assets: Record<string, { part: string }>;
    };
    return { headers: new Headers(init.headers), form, request };
  };

  test('sends the image as a part the state refers to', async () => {
    const { headers, form, request } = await ask(1);
    expect(headers.get('Authorization')).toBe('Bearer secret-key');
    expect(headers.get('TypeSafe-Danger-Zone-Images')).toBe('true');
    // fetch has to set this itself, with the multipart boundary.
    expect(headers.has('Content-Type')).toBe(false);
    expect(request.model).toBe('jev-x');
    // The API wants the JSON first.
    expect([...form.keys()][0]).toBe('request');
    const part = request.assets[request.state.image as string]?.part;
    const file = form.get(part ?? '') as File;
    expect(file.type).toBe('image/jpeg');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 1, 2]);
  });

  test('refers to every one of several images', async () => {
    const { form, request } = await ask(3);
    expect(request.state.image).toEqual(Object.keys(request.assets));
    expect(request.state.image).toHaveLength(3);
    for (const { part } of Object.values(request.assets)) {
      expect(form.has(part)).toBe(true);
    }
  });
});

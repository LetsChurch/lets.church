import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type AnswerStreamEvent,
  relayAnswer,
  withAnswerStartDeadline,
} from './answer-relay';

function chunkedResponse(text: string, chunkSize = 1): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.slice(i, i + chunkSize));
        }
        controller.close();
      },
    }),
  );
}

async function collect(response: Response): Promise<AnswerStreamEvent[]> {
  const events: AnswerStreamEvent[] = [];
  for await (const event of relayAnswer(response)) events.push(event);
  return events;
}

describe('relayAnswer', () => {
  it('decodes multi-byte characters split across chunks', async () => {
    const text = 'Clementine’s answer — grounded ✓';
    const events = await collect(chunkedResponse(text, 1));

    expect(events.every((e) => e.type === 'text')).toBe(true);
    expect(events.map((e) => (e.type === 'text' ? e.text : '')).join('')).toBe(
      text,
    );
  });

  it('turns a 429 into a single rate-limited event', async () => {
    const events = await collect(
      new Response('Slow down', {
        status: 429,
        headers: { 'Retry-After': '12' },
      }),
    );

    expect(events).toEqual([{ type: 'rate-limited', retryAfterSeconds: 12 }]);
  });

  it('defaults a missing Retry-After', async () => {
    await expect(
      collect(new Response('Slow down', { status: 429 })),
    ).resolves.toEqual([{ type: 'rate-limited', retryAfterSeconds: 10 }]);
  });

  it('maps a 400 to BAD_REQUEST and other failures to a generic error', async () => {
    await expect(
      collect(
        new Response('Last message must be from the user', { status: 400 }),
      ),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Last message must be from the user',
    });
    await expect(
      collect(new Response('internal detail', { status: 500 })),
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to generate answer',
    });
  });
});

describe('withAnswerStartDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes through a Response that arrives in time', async () => {
    const response = new Response('ok');
    await expect(
      withAnswerStartDeadline(
        undefined,
        () => Promise.resolve(response),
        1_000,
      ),
    ).resolves.toBe(response);
  });

  it('times out, aborts the runner, then cancels a late body', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    let resolveLate!: (r: Response) => void;
    let runnerSignal!: AbortSignal;

    const result = withAnswerStartDeadline(
      undefined,
      (s) => {
        runnerSignal = s;
        return new Promise<Response>((r) => {
          resolveLate = r;
        });
      },
      1_000,
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(runnerSignal.aborted).toBe(true);

    resolveLate(
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
    );
    await vi.runAllTimersAsync();
    expect(cancelled).toBe(true);
  });

  it('keeps forwarding the request signal after the Response arrives', async () => {
    const request = new AbortController();
    let runnerSignal!: AbortSignal;
    await withAnswerStartDeadline(
      request.signal,
      (s) => {
        runnerSignal = s;
        return Promise.resolve(new Response('ok'));
      },
      1_000,
    );
    expect(runnerSignal.aborted).toBe(false);
    request.abort();
    expect(runnerSignal.aborted).toBe(true);
  });

  it('passes through a rejection that happens in time', async () => {
    await expect(
      withAnswerStartDeadline(
        undefined,
        () => Promise.reject(new Error('boom')),
        1_000,
      ),
    ).rejects.toThrow('boom');
  });
});

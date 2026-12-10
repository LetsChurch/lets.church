import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createLlmFetch } from './llm-fetch';

// undici checks these timeouts about once a second, so the delay has to
// clear a short limit by more than that.
const HEADER_DELAY_MS = 2500;
let server: Server;
let baseURL: string;

beforeAll(async () => {
  // A slow model: the response headers only arrive after HEADER_DELAY_MS.
  server = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c',
          object: 'chat.completion',
          created: 0,
          model: 'm',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'done' },
            },
          ],
        }),
      );
    }, HEADER_DELAY_MS);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function complete(timeoutMs: number) {
  const client = new OpenAI({
    apiKey: 'test',
    baseURL,
    maxRetries: 0,
    fetch: createLlmFetch(timeoutMs),
  });
  return client.chat.completions.create({
    model: 'm',
    messages: [{ role: 'user', content: 'work' }],
  });
}

describe('createLlmFetch', () => {
  // The OpenAI client must honour the fetch's limits: these stand in for
  // Node fetch's default 5-minute header timeout, which cut off long calls.
  it('governs how long the OpenAI client waits for a response', async () => {
    await expect(complete(100)).rejects.toThrow('Request timed out.');
  }, 10_000);

  it('lets a response slower than a short limit through when raised', async () => {
    await expect(complete(HEADER_DELAY_MS * 10)).resolves.toMatchObject({
      choices: [{ message: { content: 'done' } }],
    });
  }, 10_000);
});

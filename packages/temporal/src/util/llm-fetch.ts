import { Agent, fetch as undiciFetch } from 'undici';

/**
 * fetch for long LLM calls. Node's fetch gives up on a response that takes
 * more than 5 minutes to arrive (undici's default headersTimeout and
 * bodyTimeout), well before the OpenAI SDK's own per-request timeout: long
 * annotations failed at exactly 300s with "Request timed out.". This raises
 * undici's limits to `timeoutMs` (the longest request we make) and leaves the
 * SDK timeout in charge. It uses undici's own fetch rather than passing the
 * Agent to Node's, whose bundled undici is a different version.
 */
export function createLlmFetch(timeoutMs: number): typeof globalThis.fetch {
  const dispatcher = new Agent({
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
  return ((input: Parameters<typeof undiciFetch>[0], init?: object) =>
    undiciFetch(input, {
      ...init,
      dispatcher,
    })) as unknown as typeof globalThis.fetch;
}

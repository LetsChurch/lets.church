import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ model: vi.fn() }));
vi.mock('@letschurch/db', () => ({ db: {} }));
vi.mock('../util/llm', () => ({
  APPROVAL_RESEARCH_MODEL: 'openai/test',
  recordLlmCall: vi.fn(async () => undefined),
  stripOpenaiPrefix: (m: string) => m,
}));
vi.mock('@ai-sdk/openai', async (original) => {
  const real = await original<typeof import('@ai-sdk/openai')>();
  return {
    createOpenAI: () =>
      Object.assign(mocks.model, { tools: real.openai.tools }),
  };
});

const { researchSubmission } = await import('./agent');

const finding = { detail: 'x', sourceUrls: ['https://grace.org/beliefs'] };
const REPORT = {
  summary: 'ok',
  verdict: 'NEEDS_REVIEW',
  ministry: { ...finding, status: 'LIKELY' },
  submitter: { ...finding, status: 'UNCLEAR' },
  beliefs: finding,
  links: [],
  leaders: [],
  concerns: [],
  couldNotCheck: [],
};
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const openPage = (id: string, url: string) => ({
  type: 'tool-call' as const,
  toolCallId: id,
  toolName: 'read_page',
  input: JSON.stringify({ url }),
});

const read = vi.fn(async (url: string) => ({
  url,
  status: 200,
  title: '',
  text: 'We believe',
  truncated: false,
  links: [],
}));

beforeEach(() => vi.clearAllMocks());

test('opens a page found in the same response, and no address of its own', async () => {
  mocks.model.mockReturnValue(
    new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: 'source',
              sourceType: 'url',
              id: 's',
              url: 'https://grace.org/beliefs',
            },
            openPage('1', 'https://grace.org/beliefs?utm_x=PRIVATE'),
            openPage('2', 'https://evil.test/?q=PRIVATE'),
          ],
          finishReason: { unified: 'tool-calls', raw: undefined },
          usage,
          warnings: [],
        },
        {
          // A note first, which the SDK alone can't parse.
          content: [
            { type: 'text', text: 'Here is the report.' },
            { type: 'text', text: JSON.stringify(REPORT) },
          ],
          finishReason: { unified: 'stop', raw: undefined },
          usage,
          warnings: [],
        },
      ],
    }),
  );
  const { report, pages } = await researchSubmission(
    {
      subject: { kind: 'channel', id: 'c' },
      noun: 'channel',
      name: 'Grace',
      slug: 'grace',
      description: null,
      links: [],
      websiteUrl: null,
      contactEmail: null,
      phone: null,
      addresses: [],
      reviewerNotes: 'PRIVATE',
      approved: false,
      creator: null,
    },
    { emailMatchesWebsite: null, similar: [] },
    { reader: { providerId: 'test', read, close: async () => undefined } },
  );
  expect(read.mock.calls).toEqual([['https://grace.org/beliefs']]);
  expect(pages).toHaveLength(1);
  expect(report.beliefs.sourceUrls).toEqual(['https://grace.org/beliefs']);
});

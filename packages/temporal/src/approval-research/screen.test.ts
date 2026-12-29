import { beforeEach, expect, test, vi } from 'vitest';

import { approvalQuestions } from '../util/approval-questions';
import type { ApprovalSubmission } from './submission';

const mocks = vi.hoisted(() => ({ askJev: vi.fn() }));
vi.mock('@letschurch/db', () => ({ db: {} }));
vi.mock('../activities/background/moderate-upload', () => ({
  askJev: mocks.askJev,
}));
vi.mock('../util/jev', async (original) => ({
  ...(await original<typeof import('../util/jev')>()),
  isJevConfigured: () => true,
}));

const { screenPages } = await import('./screen');

const submission: ApprovalSubmission = {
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
  reviewerNotes: null,
  approved: false,
  creator: null,
};
const page = (status: number, text: string) => ({
  url: `https://a.org/${status}`,
  status,
  title: '',
  text,
  truncated: false,
  links: [],
});

beforeEach(() => {
  mocks.askJev.mockReset().mockResolvedValue({
    answers: Object.fromEntries(
      Object.keys(approvalQuestions()).map((id) => [
        id,
        { type: 'noul', noul: 0.1 },
      ]),
    ),
  });
});

test('has no result when only error pages came back', async () => {
  const pages = [page(403, 'Access denied'), page(404, 'Not found')];
  expect(await screenPages(submission, pages)).toBeNull();
  expect(mocks.askJev).not.toHaveBeenCalled();
});

test('still screens an error page beside one that loaded', async () => {
  const pages = [page(200, 'Welcome'), page(404, 'What we really teach')];
  expect(await screenPages(submission, pages)).not.toBeNull();
  expect(mocks.askJev.mock.calls[0]?.[0].state.pages).toHaveLength(2);
});

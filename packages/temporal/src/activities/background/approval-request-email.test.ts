import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ load: vi.fn(), findFirst: vi.fn() }));
vi.mock('@letschurch/db', () => ({
  db: { query: { ApprovalRequest: { findFirst: mocks.findFirst } } },
}));
vi.mock('../../approval-research/submission', () => ({
  loadSubmission: mocks.load,
}));
vi.mock('./moderate-upload', () => ({}));

const { default: buildApprovalRequestEmail } =
  await import('./approval-request-email');

const subject = { kind: 'channel' as const, id: 'c1' };
const submission = {
  subject,
  noun: 'channel',
  approved: false,
  name: 'Grace <b>Church</b>',
  slug: 'grace',
  links: [{ label: 'Website', url: 'https://grace.org' }],
  contactEmail: null,
  reviewerNotes: 'See <a href="https://evil.test">this</a>',
  creator: { name: 'Sam', emails: [] },
};

beforeEach(() => {
  vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
  vi.stubEnv('WEB_URL', 'https://lets.church');
  mocks.load.mockResolvedValue(submission);
  mocks.findFirst.mockResolvedValue(undefined);
});

test('goes out without research, and disables what the creator wrote', async () => {
  const mail = await buildApprovalRequestEmail(subject);
  expect(mail).toMatchObject({ to: 'admin@example.com' });
  expect(mail?.text).toContain('did not finish');
  expect(mail?.text).toContain('/dashboard/admin/channels?filter=pending');
  expect(mail?.text).not.toContain('https://grace.org');
  expect(mail?.html).not.toContain('evil.test"');
  expect(mail?.html).toContain('href="https://lets.church/dashboard/admin');
});

test.each([
  'h<b>ttps://evil.<b>com/verify',
  '&#104;ttps://evil&#46;com/verify',
])('shows a disguised link as written: %s', async (reviewerNotes) => {
  mocks.load.mockResolvedValue({ ...submission, reviewerNotes });
  const mail = await buildApprovalRequestEmail(subject);
  expect(mail?.html).not.toContain('https://evil');
  expect(mail?.html).toMatch(/h&lt;b&gt;ttps|&amp;#104;ttps/);
});

const none = { detail: '', sourceUrls: [] };
const RESEARCH = {
  // Being run again.
  researchStatus: 'PENDING',
  screen: { ministry_mismatch: 0.93 },
  report: {
    summary: 'Nothing found by that name.',
    verdict: 'CONCERNS',
    ministry: { ...none, status: 'NOT_FOUND' },
    submitter: { ...none, status: 'UNCLEAR' },
    beliefs: none,
    links: [],
    leaders: [],
    concerns: [{ detail: 'Copied website', sourceUrls: [] }],
    couldNotCheck: [],
  },
};

test('gives the verdict and the concerns', async () => {
  mocks.findFirst.mockResolvedValue(RESEARCH);
  const mail = await buildApprovalRequestEmail(subject);
  expect(mail?.text).toContain('Summary: Nothing found by that name.');
  expect(mail?.text).toContain('Concerns: Copied website');
  expect(mail?.text).toContain('93%');

  mocks.findFirst.mockResolvedValue({ ...RESEARCH, screen: null });
  const unscreened = await buildApprovalRequestEmail(subject);
  expect(unscreened?.text).toContain('(Jev) did not run');
});

test('is not sent once approved or deleted', async () => {
  mocks.load.mockResolvedValue({ ...submission, approved: true });
  expect(await buildApprovalRequestEmail(subject)).toBeNull();
  mocks.load.mockResolvedValue(null);
  expect(await buildApprovalRequestEmail(subject)).toBeNull();
});

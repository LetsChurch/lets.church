import { expect, test, vi } from 'vitest';

const query = vi.hoisted(() => ({
  ApprovalRequest: { findFirst: vi.fn() },
  AppUser: { findFirst: vi.fn() },
  Channel: { findFirst: vi.fn() },
}));
vi.mock('@letschurch/db', () => ({ db: { query } }));
const { emailMatchesWebsite, loadSubmission } = await import('./submission');

const verified = (email: string) => [{ email, verifiedAt: new Date() }];

test('compares a verified email with the website', () => {
  const site = 'https://www.grace.org/about';
  expect(emailMatchesWebsite(verified('a@grace.org'), site)).toBe(true);
  expect(emailMatchesWebsite(verified('a@gmail.com'), site)).toBe(false);
  expect(emailMatchesWebsite(verified('a@notgrace.org'), site)).toBe(false);
  expect(
    emailMatchesWebsite([{ email: 'a@grace.org', verifiedAt: null }], site),
  ).toBeNull();
});

test('has no answer without a website of their own', () => {
  expect(emailMatchesWebsite(verified('a@grace.org'), null)).toBeNull();
  expect(
    emailMatchesWebsite(verified('a@facebook.com'), 'https://facebook.com/a'),
  ).toBeNull();
});

test('knows a platform from a ministry with a similar name', () => {
  for (const host of ['faithlife.church', 'x.church', 'outlook.org']) {
    expect(emailMatchesWebsite(verified(`a@${host}`), `https://${host}`)).toBe(
      true,
    );
  }
  for (const host of [
    'm.facebook.com',
    'grace.wordpress.com',
    'sites.google.com',
    'grace.blogspot.co.uk',
    'yahoo.co.uk',
    'show.transistor.fm',
    'threads.net',
    'linktr.ee',
  ]) {
    expect(
      emailMatchesWebsite(verified(`a@${host}`), `https://${host}`),
    ).toBeNull();
  }
});

test('never takes another member for whoever sent the request', async () => {
  const pat = { username: 'pat', fullName: 'Pat', emails: [] };
  query.Channel.findFirst.mockResolvedValue({
    name: 'Grace',
    slug: 'grace',
    description: null,
    approvedAt: null,
    memberships: [{ createdAt: new Date(), appUser: pat }],
  });
  const creator = async () =>
    (await loadSubmission({ kind: 'channel', id: 'c' }))?.creator?.name;

  // Sam sent it, then left.
  query.ApprovalRequest.findFirst.mockResolvedValue({
    reviewerNotes: 'I run it',
    creatorId: 'sam',
  });
  query.AppUser.findFirst.mockResolvedValue({ ...pat, fullName: 'Sam' });
  expect(await creator()).toBe('Sam');

  // Sam's account is gone.
  query.ApprovalRequest.findFirst.mockResolvedValue({
    reviewerNotes: 'I run it',
    creatorId: null,
  });
  expect(await creator()).toBeUndefined();

  // Older than approval requests, before and after an admin runs research.
  for (const request of [undefined, { reviewerNotes: null, creatorId: null }]) {
    query.ApprovalRequest.findFirst.mockResolvedValue(request);
    expect(await creator()).toBe('Pat');
  }
});

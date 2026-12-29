import { describe, expect, test } from 'vitest';

import type { Subscriber } from './listmonk';
import { planUsersList } from './listmonk-plan';

const USERS = 4;
const NEWSLETTER = 3;
type Status = Subscriber['lists'][number]['subscription_status'];

const subscriber = (
  id: number,
  email: string,
  users?: Status,
  rest: Partial<Subscriber> = {},
): Subscriber => ({
  id,
  email,
  name: 'n',
  status: 'enabled',
  attribs: {},
  lists: [
    { id: NEWSLETTER, subscription_status: 'confirmed' },
    ...(users ? [{ id: USERS, subscription_status: users }] : []),
  ],
  ...rest,
});

const plan = (
  account: { email: string | null; active?: boolean },
  linked: Subscriber | null,
  byEmail: Subscriber | null,
  optedOutBefore = false,
) =>
  planUsersList({
    account: { active: true, ...account },
    linked,
    optedOutBefore,
    byEmail,
    usersListId: USERS,
  });

describe('an active account with a verified address', () => {
  test('is created when listmonk has never heard of it', () => {
    expect(plan({ email: 'a@x.test' }, null, null)).toEqual([
      { type: 'create', email: 'a@x.test' },
    ]);
  });

  test('takes on the newsletter subscriber with its address', () => {
    expect(
      plan({ email: 'a@x.test' }, null, subscriber(1, 'a@x.test')),
    ).toEqual([
      { type: 'set-on-list', subscriberId: 1, status: 'confirmed' },
      { type: 'link', subscriberId: 1 },
    ]);
  });

  test('needs nothing once in sync, whatever the case of the address', () => {
    const s = subscriber(1, 'a@x.test', 'confirmed');
    expect(plan({ email: 'A@x.test' }, s, s)).toEqual([]);
  });

  test('moves its subscriber when the address changes', () => {
    const s = subscriber(1, 'old@x.test', 'confirmed');
    expect(plan({ email: 'new@x.test' }, s, null)).toEqual([
      { type: 'set-email', subscriberId: 1, email: 'new@x.test' },
    ]);
  });

  test('stays unsubscribed after opting out, also with a new address', () => {
    const s = subscriber(1, 'a@x.test', 'unsubscribed');
    expect(plan({ email: 'a@x.test' }, s, s)).toEqual([]);
    expect(plan({ email: 'new@x.test' }, s, null)).toEqual([
      { type: 'set-email', subscriberId: 1, email: 'new@x.test' },
    ]);
  });

  test('is not put on the list when blocklisted', () => {
    const s = subscriber(1, 'a@x.test', undefined, { status: 'blocklisted' });
    expect(plan({ email: 'a@x.test' }, s, s)).toEqual([]);
  });

  test('switches to the subscriber that already has its new address', () => {
    expect(
      plan(
        { email: 'new@x.test' },
        subscriber(1, 'old@x.test', 'confirmed'),
        subscriber(2, 'new@x.test'),
      ),
    ).toEqual([
      { type: 'set-on-list', subscriberId: 2, status: 'confirmed' },
      { type: 'link', subscriberId: 2 },
      { type: 'remove-from-list', subscriberId: 1 },
    ]);
  });

  test.each([
    [
      'an opt-out',
      subscriber(1, 'old@x.test', 'unsubscribed'),
      [{ type: 'remove-from-list', subscriberId: 1 }],
    ],
    [
      'a blocklisting',
      subscriber(1, 'old@x.test', undefined, { status: 'blocklisted' }),
      [],
    ],
  ])('carries %s to that subscriber', (_, linked, cleared) => {
    expect(
      plan(
        { email: 'new@x.test' },
        linked,
        subscriber(2, 'new@x.test', 'confirmed'),
      ),
    ).toEqual([
      { type: 'set-on-list', subscriberId: 2, status: 'unsubscribed' },
      { type: 'link', subscriberId: 2 },
      ...cleared,
    ]);
  });
});

describe.each([
  ['deleted or banned', { email: 'a@x.test', active: false }],
  ['without a verified address', { email: null }],
])('an account %s', (_, account) => {
  test('comes off the list', () => {
    expect(plan(account, subscriber(1, 'a@x.test', 'confirmed'), null)).toEqual(
      [{ type: 'remove-from-list', subscriberId: 1 }],
    );
  });

  test('is never added, and keeps its opt-out', () => {
    expect(plan(account, null, null)).toEqual([]);
    expect(plan(account, subscriber(1, 'a@x.test'), null)).toEqual([]);
    expect(
      plan(account, subscriber(1, 'a@x.test', 'unsubscribed'), null),
    ).toEqual([]);
  });
});

test('a banned account that was never linked comes off by its address', () => {
  expect(
    plan(
      { email: 'a@x.test', active: false },
      null,
      subscriber(1, 'a@x.test', 'confirmed'),
    ),
  ).toEqual([
    { type: 'remove-from-list', subscriberId: 1 },
    { type: 'link', subscriberId: 1 },
  ]);
});

test('someone who deleted themselves from listmonk is not added again', () => {
  expect(plan({ email: 'a@x.test' }, null, null, true)).toEqual([]);
  // They signed up for the newsletter afterwards.
  expect(
    plan({ email: 'a@x.test' }, null, subscriber(2, 'a@x.test'), true),
  ).toEqual([
    { type: 'set-on-list', subscriberId: 2, status: 'unsubscribed' },
    { type: 'link', subscriberId: 2 },
  ]);
});

test('an inactive account still takes its subscriber to a new address', () => {
  const s = subscriber(1, 'old@x.test', 'unsubscribed');
  expect(plan({ email: 'new@x.test', active: false }, s, null)).toEqual([
    { type: 'set-email', subscriberId: 1, email: 'new@x.test' },
  ]);
});

test('an inactive account comes off the list before its address is moved', () => {
  const s = subscriber(1, 'old@x.test', 'confirmed');
  expect(plan({ email: 'new@x.test', active: false }, s, null)).toEqual([
    { type: 'remove-from-list', subscriberId: 1 },
    { type: 'set-email', subscriberId: 1, email: 'new@x.test' },
  ]);
});

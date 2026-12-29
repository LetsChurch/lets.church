import { randomUUID } from 'node:crypto';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

// CI's test job runs a migrated Postgres here. Only TEST_DATABASE_URL: the
// nightly run links every account it finds, which a dev database shouldn't get.
//
// listmonk is an in-memory stand-in that behaves as 5.1 was seen to. To check
// it against a real, disposable one (with a private single opt-in Users list
// and a double opt-in newsletter), set TEST_LISTMONK_URL, TEST_LISTMONK_TOKEN
// (user "api"), TEST_LISTMONK_USERS and TEST_LISTMONK_NEWSLETTER.
const databaseUrl = vi.hoisted(() => {
  const env = process.env;
  env.DATABASE_URL =
    env.TEST_DATABASE_URL ?? 'postgres://unused:unused@127.0.0.1:1/x';
  env.DB_LOG ??= '0';
  env.LISTMONK_INTERNAL_URL = env.TEST_LISTMONK_URL ?? 'http://listmonk.test';
  env.LISTMONK_API_USER = 'api';
  env.LISTMONK_API_TOKEN = env.TEST_LISTMONK_TOKEN ?? 'token';
  env.LISTMONK_USERS_LIST_ID = env.TEST_LISTMONK_USERS ?? '4';
  return env.TEST_DATABASE_URL;
});

import {
  AppUser,
  AppUserEmail,
  AppUserListmonkSubscriber,
  db,
} from '@letschurch/db';
import { eq, inArray, sql } from 'drizzle-orm';

import { listmonkFromEnv, type Subscriber } from '../../util/listmonk';
import {
  maxStrangers,
  reconcileListmonkUsers,
  syncListmonkUser,
} from './sync-listmonk-users';

const USERS = Number(process.env.LISTMONK_USERS_LIST_ID);
const NEWSLETTER = Number(process.env.TEST_LISTMONK_NEWSLETTER ?? '3');
type Status = Subscriber['lists'][number]['subscription_status'];

function fakeListmonk() {
  const people = new Map<number, Subscriber>();
  let nextId = 1;
  const reply = (data: unknown, status = 200) =>
    Response.json(status === 200 ? { data } : { message: data }, { status });
  const taken = (email: string, except?: number) =>
    [...people.values()].some((p) => p.email === email && p.id !== except);

  return async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body as string) : null;
    const id = Number(url.pathname.split('/')[3]);

    if (url.pathname === '/api/subscribers/lists') {
      for (const personId of body.ids) {
        const person = people.get(personId)!;
        const others = person.lists.filter(
          (l) => !body.target_list_ids.includes(l.id),
        );
        person.lists =
          body.action === 'remove'
            ? others
            : [
                ...others,
                ...body.target_list_ids.map((listId: number) => ({
                  id: listId,
                  subscription_status: body.status,
                })),
              ];
      }
      return reply(true);
    }
    if (method === 'POST') {
      const email = body.email.toLowerCase();
      if (taken(email)) return reply('E-mail already exists.', 409);
      const person: Subscriber = {
        id: nextId++,
        email,
        name: body.name,
        status: body.status,
        attribs: {},
        lists: body.lists.map((listId: number) => ({
          id: listId,
          subscription_status: 'confirmed',
        })),
      };
      people.set(person.id, person);
      return reply(person);
    }
    if (method === 'PUT') {
      const person = people.get(id)!;
      const email = body.email.toLowerCase();
      if (taken(email, id)) return reply('duplicate key', 500);
      Object.assign(person, {
        email,
        lists: person.lists.filter((l) => body.lists?.includes(l.id)),
      });
      return reply(person);
    }
    if (method === 'DELETE') return reply(people.delete(id));
    if (id) {
      const person = people.get(id);
      return person ? reply(person) : reply('Subscriber not found', 400);
    }
    const query = url.searchParams.get('query');
    const email = query
      ?.match(/^LOWER\(subscribers\.email\) = '(.*)'$/)?.[1]
      ?.replaceAll("''", "'");
    const results = [...people.values()].filter(
      (p) => !query || p.email === email,
    );
    return reply({ results: results.length ? results : null });
  };
}

const listmonk = listmonkFromEnv()!;
const run = randomUUID().slice(0, 8);
const accountIds: string[] = [];
const subscriberIds: number[] = [];

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${process.env.LISTMONK_INTERNAL_URL}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`api:${process.env.LISTMONK_API_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
}

const address = (name: string) => `${name}+${run}@example.test`;

async function account(email: string, verified = true) {
  const id = randomUUID();
  accountIds.push(id);
  await db
    .insert(AppUser)
    .values({ id, username: `lm-${id}`, updatedAt: new Date() });
  await db.insert(AppUserEmail).values({
    appUserId: id,
    email,
    verifiedAt: verified ? new Date() : null,
  });
  return id;
}

const setAddress = (id: string, email: string) =>
  db.update(AppUserEmail).set({ email }).where(eq(AppUserEmail.appUserId, id));

const setList = (id: number, list: number, status: Status) =>
  call('PUT', '/api/subscribers/lists', {
    ids: [id],
    action: 'add',
    target_list_ids: [list],
    status,
  });

/** Someone in listmonk, on these lists. */
async function person(email: string, lists: Record<number, Status>) {
  const { id } = await listmonk.create(email);
  subscriberIds.push(id);
  await listmonk.removeFromUsersList(id);
  for (const [list, status] of Object.entries(lists)) {
    await setList(id, Number(list), status);
  }
  return id;
}

/** Their status on each list, or null if listmonk doesn't have them. */
async function lists(email: string) {
  const found = await listmonk.findByEmail(email);
  if (!found) return null;
  if (!subscriberIds.includes(found.id)) subscriberIds.push(found.id);
  return Object.fromEntries(
    found.lists.map((l) => [l.id, l.subscription_status]),
  );
}

describe.skipIf(!databaseUrl)('the listmonk Users list', () => {
  beforeAll(() => {
    if (!process.env.TEST_LISTMONK_URL) vi.stubGlobal('fetch', fakeListmonk());
  });
  afterEach(async () => {
    if (accountIds.length > 0) {
      await db.delete(AppUser).where(inArray(AppUser.id, accountIds));
    }
    for (const id of subscriberIds) {
      await call('DELETE', `/api/subscribers/${id}`);
    }
    accountIds.length = 0;
    subscriberIds.length = 0;
  });
  afterAll(() => vi.unstubAllGlobals());

  test('adds a verified account, with any address, and only once', async () => {
    const email = address("o'b%d");
    const id = await account(email);
    await syncListmonkUser(id);
    await syncListmonkUser(id);
    expect(await lists(email)).toEqual({ [USERS]: 'confirmed' });
  });

  test('leaves out an account that never verified', async () => {
    const id = await account(address('unverified'), false);
    await syncListmonkUser(id);
    expect(await lists(address('unverified'))).toBeNull();
  });

  test('moves subscriptions and opt-outs with a changed address', async () => {
    const id = await account(address('old'));
    const subscriber = await person(address('old'), {
      [NEWSLETTER]: 'unconfirmed',
    });
    await syncListmonkUser(id);
    await setList(subscriber, USERS, 'unsubscribed');

    await setAddress(id, address('new'));
    await syncListmonkUser(id);

    expect(await lists(address('old'))).toBeNull();
    expect(await lists(address('new'))).toEqual({
      [NEWSLETTER]: 'unconfirmed',
      [USERS]: 'unsubscribed',
    });
  });

  test('takes a deleted or banned account off, but not off the newsletter', async () => {
    for (const change of [
      { deletedAt: new Date() },
      { bannedAt: new Date() },
    ]) {
      const email = address(Object.keys(change)[0]!);
      const id = await account(email);
      await person(email, { [NEWSLETTER]: 'confirmed' });
      await syncListmonkUser(id);
      expect(await lists(email)).toHaveProperty(`${USERS}`, 'confirmed');
      await db.update(AppUser).set(change).where(eq(AppUser.id, id));
      await syncListmonkUser(id);
      expect(await lists(email)).toEqual({ [NEWSLETTER]: 'confirmed' });
    }
  });

  test('does not take over the subscriber of an account that just gave up the address', async () => {
    const first = await account(address('shared'));
    await person(address('shared'), { [NEWSLETTER]: 'confirmed' });
    await syncListmonkUser(first);
    await setAddress(first, address('moved'));
    const second = await account(address('shared'));

    // The second account's sync happens to run first.
    await syncListmonkUser(second);

    expect(await lists(address('moved'))).toEqual({
      [NEWSLETTER]: 'confirmed',
      [USERS]: 'confirmed',
    });
    expect(await lists(address('shared'))).toEqual({ [USERS]: 'confirmed' });
  });

  test('does not bring back someone who deleted themselves in listmonk', async () => {
    const id = await account(address('gone'));
    await syncListmonkUser(id);
    const { id: old } = (await listmonk.findByEmail(address('gone')))!;
    await call('DELETE', `/api/subscribers/${old}`);
    await syncListmonkUser(id);
    await reconcileListmonkUsers();
    expect(await lists(address('gone'))).toBeNull();

    await person(address('gone'), { [NEWSLETTER]: 'confirmed' });
    await syncListmonkUser(id);
    await syncListmonkUser(id);
    expect(await lists(address('gone'))).toEqual({
      [NEWSLETTER]: 'confirmed',
      [USERS]: 'unsubscribed',
    });
  });

  test("a banned account's opt-out does not go to the next holder of its address", async () => {
    const first = await account(address('x'));
    const subscriber = await person(address('x'), {});
    await syncListmonkUser(first);
    await setList(subscriber, USERS, 'unsubscribed');
    await db
      .update(AppUser)
      .set({ bannedAt: new Date() })
      .where(eq(AppUser.id, first));
    await setAddress(first, address('y'));
    const second = await account(address('x'));
    await syncListmonkUser(second);
    expect(await lists(address('x'))).toEqual({ [USERS]: 'confirmed' });

    await db
      .update(AppUser)
      .set({ bannedAt: null })
      .where(eq(AppUser.id, first));
    await syncListmonkUser(first);
    expect(await lists(address('y'))).toEqual({ [USERS]: 'unsubscribed' });
  });

  test('keeps both accounts on the list when they swap addresses', async () => {
    const a = await account(address('a'));
    const b = await account(address('b'));
    await syncListmonkUser(a);
    await syncListmonkUser(b);
    await setAddress(a, address('tmp'));
    await setAddress(b, address('a'));
    await setAddress(a, address('b'));
    await syncListmonkUser(a);
    expect(await lists(address('a'))).toEqual({ [USERS]: 'confirmed' });
    expect(await lists(address('b'))).toEqual({ [USERS]: 'confirmed' });
  });

  test('a swap of addresses does not undo an opt-out', async () => {
    const a = await account(address('a'));
    const b = await account(address('b'));
    const subscriber = await person(address('a'), {});
    await syncListmonkUser(a);
    await syncListmonkUser(b);
    await setList(subscriber, USERS, 'unsubscribed');
    await setAddress(a, address('tmp'));
    await setAddress(b, address('a'));
    await setAddress(a, address('b'));
    await syncListmonkUser(a);
    expect(await lists(address('b'))).toEqual({ [USERS]: 'unsubscribed' });
  });

  test('a sync gives up its slot when another takes too long', async () => {
    const id = await account(address('waiting'));
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('listmonk-users', 0))`,
      );
      await expect(syncListmonkUser(id)).rejects.toThrow();
    });
    await syncListmonkUser(id);
    expect(await lists(address('waiting'))).toEqual({ [USERS]: 'confirmed' });
  }, 15_000);

  test('the nightly run changes nothing when listmonk lost too many', async () => {
    for (let i = 0; i < 11; i++) {
      const id = await account(address(`lost${i}`));
      await db
        .insert(AppUserListmonkSubscriber)
        .values({ appUserId: id, subscriberId: 2_000_000_000 + i });
    }
    await person(address('lost0'), { [NEWSLETTER]: 'confirmed' });
    await expect(reconcileListmonkUsers()).rejects.toThrow('changed nothing');
    expect(await lists(address('lost0'))).toEqual({
      [NEWSLETTER]: 'confirmed',
    });
  });

  test('the nightly run stops when listmonk keeps failing', async () => {
    for (let i = 0; i < 8; i++) await account(address(`down${i}`));
    const send = globalThis.fetch;
    let creates = 0;
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        if (init?.method !== 'POST') return send(input, init);
        creates += 1;
        return new Response(null, { status: 503 });
      });
    await expect(reconcileListmonkUsers()).rejects.toThrow('keeps failing');
    spy.mockRestore();
    expect(creates).toBe(5);
  });

  test('the nightly run carries on past addresses listmonk refuses', async () => {
    for (let i = 0; i < 8; i++) await account(address(`refused${i}`));
    const send = globalThis.fetch;
    let creates = 0;
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        if (init?.method !== 'POST' || !body.includes('refused')) {
          return send(input, init);
        }
        creates += 1;
        return new Response(null, { status: 400 });
      });
    await expect(reconcileListmonkUsers()).rejects.toThrow('8 people');
    spy.mockRestore();
    expect(creates).toBe(8);
  });

  test('an address change keeps what the person changed meanwhile', async () => {
    const id = await account(address('before'));
    const subscriber = await person(address('before'), {});
    await syncListmonkUser(id);
    await setAddress(id, address('after'));
    const send = globalThis.fetch;
    let joined = false;
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const response = await send(input, init);
        // They join the newsletter just after the sync first reads them.
        if (
          !joined &&
          String(input).endsWith(`/api/subscribers/${subscriber}`)
        ) {
          joined = true;
          const copy = await response.text();
          await setList(subscriber, NEWSLETTER, 'confirmed');
          return new Response(copy, response);
        }
        return response;
      });
    await syncListmonkUser(id);
    spy.mockRestore();
    expect(await lists(address('after'))).toEqual({
      [NEWSLETTER]: 'confirmed',
      [USERS]: 'confirmed',
    });
  });

  test('an opt-out survives a sync that fails half way', async () => {
    const id = await account(address('one'));
    const subscriber = await person(address('one'), {});
    await syncListmonkUser(id);
    await setList(subscriber, USERS, 'unsubscribed');
    await person(address('two'), {});
    await setAddress(id, address('two'));
    const send = globalThis.fetch;
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        return body.includes('"remove"')
          ? new Response(null, { status: 503 })
          : send(input, init);
      });
    await expect(syncListmonkUser(id)).rejects.toThrow('503');
    spy.mockRestore();

    await setAddress(id, address('three'));
    await syncListmonkUser(id);
    expect(await lists(address('three'))).toEqual({ [USERS]: 'unsubscribed' });
  });

  test('one stranger that cannot be removed does not keep the others on', async () => {
    const stuck = await person(address('stuck'), { [USERS]: 'confirmed' });
    await person(address('other'), { [USERS]: 'confirmed' });
    const send = globalThis.fetch;
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        return body.includes('"remove"') && body.includes(`[${stuck}]`)
          ? new Response(null, { status: 500 })
          : send(input, init);
      });
    await expect(reconcileListmonkUsers()).rejects.toThrow('1 people');
    spy.mockRestore();
    expect(await lists(address('other'))).toEqual({});
  });

  test('keeps an account with two verified addresses on the list once', async () => {
    const id = await account(address('newer'));
    await db.insert(AppUserEmail).values({
      appUserId: id,
      email: address('older'),
      verifiedAt: new Date('2024-01-01'),
    });
    await person(address('newer'), { [USERS]: 'confirmed' });
    await person(address('older'), { [USERS]: 'confirmed' });
    await reconcileListmonkUsers();
    expect(await lists(address('newer'))).toEqual({ [USERS]: 'confirmed' });
    expect(await lists(address('older'))).toEqual({});
  });

  test('a ban during a sync is applied after it', async () => {
    const id = await account(address('racing'));
    const send = globalThis.fetch;
    let ban: Promise<void> | undefined;
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (...args) => {
        // The first sync has read the account as active by now.
        if (!ban) {
          await db
            .update(AppUser)
            .set({ bannedAt: new Date() })
            .where(eq(AppUser.id, id));
          ban = syncListmonkUser(id);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return send(...args);
      });
    await syncListmonkUser(id);
    await ban;
    spy.mockRestore();
    expect(await lists(address('racing'))).toEqual({});
  });

  test('the nightly run fixes what was missed, then finds nothing', async () => {
    const missed = await account(address('missed'));
    const banned = await account(address('banned'));
    await syncListmonkUser(banned);
    await db
      .update(AppUser)
      .set({ bannedAt: new Date() })
      .where(eq(AppUser.id, banned));
    await person(address('stranger'), {
      [USERS]: 'confirmed',
      [NEWSLETTER]: 'confirmed',
    });
    await person(address('subscriber'), { [NEWSLETTER]: 'confirmed' });

    const summary = await reconcileListmonkUsers();

    expect(missed).toBeTruthy();
    expect(summary!.strangersRemoved).toBe(1);
    expect(summary!.corrected).toBeGreaterThanOrEqual(3);
    expect(await lists(address('missed'))).toEqual({ [USERS]: 'confirmed' });
    expect(await lists(address('banned'))).toEqual({});
    expect(await lists(address('stranger'))).toEqual({
      [NEWSLETTER]: 'confirmed',
    });
    expect(await lists(address('subscriber'))).toEqual({
      [NEWSLETTER]: 'confirmed',
    });
    expect((await reconcileListmonkUsers())!.strangersRemoved).toBe(0);
  });

  test('the nightly run removes nobody when too many have no account', async () => {
    const emails = Array.from({ length: maxStrangers(0) + 1 }, (_, i) =>
      address(`crowd${i}`),
    );
    for (const email of emails) await person(email, { [USERS]: 'confirmed' });
    expect((await reconcileListmonkUsers())!.strangersRemoved).toBe(0);
    expect(await lists(emails[0]!)).toEqual({ [USERS]: 'confirmed' });
  });
});

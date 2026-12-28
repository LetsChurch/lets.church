/*
This oracle owns refresh-token rotation for lets.church's OIDC clients: what
presenting a refresh token returns, and which tokens of its family stay usable
afterwards. It checks `rotateRefreshToken`, `revokeRefreshToken` and
`mintRefreshToken` against Postgres, reading every token's state after every
step. It owns those three functions in `src/util/oidc/tokens.ts`.

```ts
rotate(A) // → ok, B in A's family; A is rotated
rotate(A) // → ok again within 30 s while B is unused; B is revoked, B2 replaces it
rotate(A) // → reuse, the whole family revoked, after 30 s or once B was used
rotate(A, 'other-client') // → invalid, nothing changes
revokeRefreshToken(B) // → B's whole family revoked
```

Why does presenting an old token sometimes succeed and sometimes sign the
user out everywhere? A client whose refresh response was lost still holds
the token it just rotated away, so for 30 seconds, while nobody has used its
successor, that token may be presented again. Any other second use means two
parties hold the family, and the family dies.

Three things decide each answer: the presented token's state (live, rotated
at a time, revoked), the family's newer tokens (the successor, and whether it
was used), and the clock against the 30-second window and the four-week
expiry.

The laws (tokens.ts comments; docs/security.md "Browser extension clients"):

- Rotation: presenting a live, unexpired token of a user in good standing
  returns ok, retires it, and mints one live token in the same family.
- One live token: after every successful refresh, the family has exactly one
  live token.
- Grace retry: a token rotated at most 30 s ago, whose only newer
  unrevoked token is unused, may be presented again; that successor is
  revoked and replaced.
- Reuse: any other presentation of a rotated or revoked token returns reuse
  and revokes the whole family, including an expired one whose successor was
  used (two parties hold the family).
- Expired tokens: an expired live token, or a retry inside the grace window
  of a token that has expired since its rotation while its successor is
  still unused, is refused and changes nothing.
- Ban: a refresh for a banned user is refused and revokes the family.
- Wrong client or unknown token: refused, nothing changes. Revocation by the
  owning client revokes the family; by another client or of an unknown token,
  nothing changes.
- Revocation time: once a token is revoked, its revocation time never
  changes.

How the oracle knows. The model keeps each token's state and its family in
mint order, the user's ban, and a virtual clock; it never reads the database.
The driver creates its own user, signs in, presents and revokes tokens, and
moves a fake `Date` (rotation reads `Date.now()` and `new Date()`); after each
step it reads every token's state from `oidc_refresh_token`. Two presentations
of one token at once run in parallel against the family's lock; the model
applies them in sequence, which is the only order the lock allows. For a
retry, or a revocation, racing the rotation of its family's newest token, the
driver holds the family's lock itself until both requests are queued on it,
newest first, so that order is the one that runs.

Limits: needs a Postgres at TEST_DATABASE_URL (CI) or HOST_DATABASE_URL
(direnv) with the migrations applied. Token
age comes from the fake clock, while `created_at` comes from Postgres's clock;
only its order within a family matters, and the driver lets 2 ms of real time
pass between steps, so no two steps share a millisecond.
*/
import crypto from 'node:crypto';

import { AppUser, db, OidcRefreshToken } from '@letschurch/db';
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
} from '@tanstack/oracles';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { vi } from 'vitest';

// The database: CI's Postgres service sets TEST_DATABASE_URL; in a dev
// checkout, direnv sets HOST_DATABASE_URL to the checkout's own database.
vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? process.env.HOST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'tokens.oracle.test.ts needs a Postgres with migrations applied: set TEST_DATABASE_URL (or HOST_DATABASE_URL).',
    );
  }
  process.env.DATABASE_URL = url;
  process.env.DB_LOG ??= '0';
  // CI has no OIDC settings, and tokens.ts reads the signing key on import.
  process.env.OIDC_ISSUER ??= 'https://lets.church.example';
  process.env.OIDC_SIGNING_JWK ??= JSON.stringify(
    process
      .getBuiltinModule('node:crypto')
      .generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ format: 'jwk' }),
  );
});

import {
  lockFamily,
  mintRefreshToken,
  revokeRefreshToken,
  rotateRefreshToken,
} from './tokens';

const CLIENT = 'lets.bible';
const SCOPE = 'openid offline_access';
const OTHER_CLIENT = 'lets.church-mirror';
const GRACE_MS = 30_000; // docs/security.md: "for 30 seconds after a rotation"
const TTL_MS = 4 * 7 * 24 * 60 * 60 * 1000; // docs/security.md: "rotating, four weeks"

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

type Action =
  | { kind: 'sign in' }
  | { kind: 'present'; token: number; client: 'own' | 'other' }
  | { kind: 'present unknown' }
  | { kind: 'present twice at once'; token: number }
  // The token and its family's newest token at once, the newest one taking
  // the lock first: a retry racing its successor's rotation.
  | { kind: 'present with the newest at once'; token: number }
  // The same race with a revocation of the token by its own client.
  | { kind: 'revoke while the newest rotates'; token: number }
  | { kind: 'revoke'; token: number; client: 'own' | 'other' }
  | { kind: 'ban' }
  | { kind: 'delete user' }
  | { kind: 'wait'; ms: number };
type History = { actions: Array<Action> };

const WAITS = [
  1_000,
  29_000,
  GRACE_MS,
  GRACE_MS + 1,
  TTL_MS - 60_000,
  TTL_MS,
] as const;
const token = fc.nat({ max: 7 });
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('sign in' as const) }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('present' as const),
      token,
      client: fc.constantFrom('own' as const, 'own' as const, 'other' as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('present unknown' as const) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('present twice at once' as const),
      token,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('present with the newest at once' as const),
      token,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('revoke while the newest rotates' as const),
      token,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('revoke' as const),
      token,
      client: fc.constantFrom('own' as const, 'other' as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('ban' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('delete user' as const) }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('wait' as const),
      ms: fc.constantFrom(...WAITS),
    }),
  },
);
const arbitrary: fc.Arbitrary<History> = fc.record({
  actions: fc.array(action, { maxLength: 14 }),
});

// Legal plans: a history starts signed in, and a banned user can't sign in
// again (login refuses them before any token is minted).
function resolve(history: History): Array<Action> {
  const plan: Array<Action> = [{ kind: 'sign in' }];
  let banned = false;
  for (const a of history.actions) {
    if (a.kind === 'sign in' && banned) continue;
    if (a.kind === 'ban' || a.kind === 'delete user') banned = true;
    plan.push(a);
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

type Status = 'live' | 'rotated' | 'revoked';
// `context`: the result names the token's user, scope and sign-in time.
type Result =
  | { ok: true; context: boolean }
  | { ok: false; reason: 'invalid' | 'reuse' }
  | { malformed: string };
// What a step shows: its results (two for a parallel presentation, sorted),
// and every token's family and status, in mint order.
type Step = {
  results: Array<Result>;
  tokens: Array<{ family: number; status: Status }>;
};
// Which rule decided a presentation: the law that owns that step.
type Rule =
  | 'rotation'
  | 'grace retry'
  | 'reuse'
  | 'expired'
  | 'ban'
  | 'foreign'
  | 'revoke'
  | 'none';
type Expected = {
  steps: Array<Step>;
  rules: Array<Array<Rule>>;
  states: Set<string>;
};

type Token = {
  family: number;
  status: Status;
  rotatedAt: number | null;
  expiresAt: number;
};

function model(plan: Array<Action>): Expected {
  const tokens: Array<Token> = [];
  let families = 0;
  let banned = false;
  let now = 0;
  const steps: Array<Step> = [];
  const rules: Array<Array<Rule>> = [];
  const states = new Set<string>();
  const pick = (i: number) => (tokens.length === 0 ? -1 : i % tokens.length);
  const revokedAt = new Map<Token, number>();
  const revokeFamily = (family: number) => {
    for (const t of tokens) {
      if (t.family !== family) continue;
      if (t.status !== 'revoked') {
        t.status = 'revoked';
        revokedAt.set(t, now);
      } else if (revokedAt.get(t)! < now) states.add('revoked again later');
    }
  };
  const mint = (family: number) =>
    tokens.push({
      family,
      status: 'live',
      rotatedAt: null,
      expiresAt: now + TTL_MS,
    });

  // One presentation by the owning client; returns its result and rule.
  const present = (i: number): [Result, Rule] => {
    const t = tokens[i]!;
    if (t.status !== 'live') {
      const inGrace = t.status === 'rotated' && now - t.rotatedAt! <= GRACE_MS;
      const newer = tokens.filter(
        (n, j) => j > i && n.family === t.family && n.status !== 'revoked',
      );
      if (inGrace && newer.length === 1 && newer[0]!.status === 'live') {
        if (t.expiresAt <= now)
          return [{ ok: false, reason: 'invalid' }, 'expired'];
        newer[0]!.status = 'revoked';
        if (banned) {
          revokeFamily(t.family);
          return [{ ok: false, reason: 'invalid' }, 'ban'];
        }
        mint(t.family);
        return [{ ok: true, context: true }, 'grace retry'];
      }
      revokeFamily(t.family);
      return [{ ok: false, reason: 'reuse' }, 'reuse'];
    }
    if (t.expiresAt <= now)
      return [{ ok: false, reason: 'invalid' }, 'expired'];
    if (banned) {
      revokeFamily(t.family);
      return [{ ok: false, reason: 'invalid' }, 'ban'];
    }
    t.status = 'rotated';
    t.rotatedAt = now;
    mint(t.family);
    return [{ ok: true, context: true }, 'rotation'];
  };

  for (const a of plan) {
    let results: Array<Result> = [];
    let rule: Array<Rule> = ['none'];
    if (a.kind === 'sign in') mint(families++);
    else if (a.kind === 'wait') now += a.ms;
    else if (a.kind === 'ban' || a.kind === 'delete user') banned = true;
    else if (a.kind === 'present unknown') {
      results = [{ ok: false, reason: 'invalid' }];
      rule = ['foreign'];
    } else if (a.kind === 'present' && a.client === 'other') {
      results = [{ ok: false, reason: 'invalid' }];
      rule = ['foreign'];
    } else if (a.kind === 'present') {
      const [r, why] = present(pick(a.token));
      results = [r];
      rule = [why];
    } else if (a.kind === 'present twice at once') {
      const i = pick(a.token);
      const first = present(i);
      const second = present(i);
      results = [first[0], second[0]].sort((x, y) =>
        JSON.stringify(x).localeCompare(JSON.stringify(y)),
      );
      rule = [first[1], second[1]];
      states.add('parallel presentation');
    } else if (a.kind === 'present with the newest at once') {
      // The newest token goes first; the older one waits behind it on the
      // family's lock, so this order is the one that shows.
      const i = pick(a.token);
      const newest = tokens.findLastIndex(
        (t) => t.family === tokens[i]!.family,
      );
      const first = present(newest);
      const second = present(i);
      results = [first[0], second[0]].sort((x, y) =>
        JSON.stringify(x).localeCompare(JSON.stringify(y)),
      );
      rule = [first[1], second[1]];
      states.add('parallel presentation');
      if (newest !== i) states.add('retry races its successor');
    } else if (a.kind === 'revoke while the newest rotates') {
      // The revocation waits for the rotation, then revokes what it minted.
      const i = pick(a.token);
      const family = tokens[i]!.family;
      const first = present(tokens.findLastIndex((t) => t.family === family));
      revokeFamily(family);
      results = [first[0]];
      rule = [first[1], 'revoke'];
      states.add('revocation races a rotation');
    } else if (a.kind === 'revoke') {
      if (a.client === 'own') revokeFamily(tokens[pick(a.token)]!.family);
      rule = ['revoke'];
    }
    for (const r of rule) if (r !== 'none') states.add(r);
    steps.push({
      results,
      tokens: tokens.map((t) => ({ family: t.family, status: t.status })),
    });
    rules.push(rule);
  }
  return { steps, rules, states };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

const hash = (raw: string) =>
  crypto.createHash('sha256').update(raw).digest('base64url');

// Backends waiting on a lock held or awaited by one of `pids`.
const waitingOn = async (pids: Array<number>): Promise<Array<number>> => {
  const { rows } = await db.execute<{ pid: number }>(
    sql`select pid from pg_stat_activity where pg_blocking_pids(pid) && ${`{${pids.join(',')}}`}::int[]`,
  );
  return rows.map((r) => r.pid);
};

const until = async (done: () => Promise<boolean> | boolean) => {
  for (let i = 0; !(await done()); i++) {
    if (i > 2_000) throw new Error('a lock wait never began');
    await new Promise((r) => setTimeout(r, 5));
  }
};

// Presents `newest`, then runs `then`, with `newest` sure to go first: the
// driver holds the family's lock, as another request on the family would,
// until `newest` waits on it and `then` either waits too (behind `newest`) or
// has finished without taking it.
async function newestFirst<T>(newest: string, then: () => Promise<T>) {
  const held = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const holder = db.transaction(async (tx) => {
    const [row] = await tx
      .select({ familyId: OidcRefreshToken.familyId })
      .from(OidcRefreshToken)
      .where(eq(OidcRefreshToken.tokenHash, hash(newest)));
    await lockFamily(row!.familyId, tx);
    const { rows } = await tx.execute<{ pid: number }>(
      sql`select pg_backend_pid() as pid`,
    );
    held.resolve(rows[0]!.pid);
    await release.promise;
  });
  holder.catch(held.reject);
  try {
    const holderPid = await held.promise;
    const first = rotateRefreshToken(newest, CLIENT);
    let firstPid = 0;
    await until(async () => {
      [firstPid = 0] = await waitingOn([holderPid]);
      return firstPid !== 0;
    });
    let settled = false;
    const second = then().finally(() => {
      settled = true;
    });
    await until(
      async () =>
        settled ||
        (await waitingOn([holderPid, firstPid])).some((p) => p !== firstPid),
    );
    release.resolve();
    await holder;
    return await Promise.all([first, second]);
  } finally {
    release.resolve();
  }
}

async function driver(
  plan: Array<Action>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const start = Date.now();
  let now = start;
  const [user] = await db
    .insert(AppUser)
    .values({
      username: `oracle-${crypto.randomUUID()}`,
      updatedAt: new Date(),
    })
    .returning({ id: AppUser.id });
  const userId = user!.id;
  const raws: Array<string> = [];
  const familyIndex = new Map<string, number>();
  let last: Step['tokens'] = [];
  const pick = (i: number) => (raws.length === 0 ? -1 : i % raws.length);

  // Every token's family and status, in mint order.
  // Each token's revocation time when first seen revoked, and how many
  // revoked tokens show another time now. The trace records the count, not
  // the clock readings.
  const firstRevokedAt = new Map<string, number>();
  let revocationsMoved = 0;
  const snapshot = async (): Promise<Step['tokens']> => {
    revocationsMoved = 0;
    if (raws.length === 0) return [];
    const rows = await db
      .select()
      .from(OidcRefreshToken)
      .where(inArray(OidcRefreshToken.tokenHash, raws.map(hash)));
    const byHash = new Map(rows.map((r) => [r.tokenHash, r]));
    return raws.map((raw) => {
      const r = byHash.get(hash(raw))!;
      if (!familyIndex.has(r.familyId))
        familyIndex.set(r.familyId, familyIndex.size);
      if (r.revokedAt) {
        const first = firstRevokedAt.get(raw);
        if (first === undefined) firstRevokedAt.set(raw, r.revokedAt.getTime());
        else if (first !== r.revokedAt.getTime()) revocationsMoved += 1;
      }
      return {
        family: familyIndex.get(r.familyId)!,
        status: r.revokedAt ? 'revoked' : r.rotatedAt ? 'rotated' : 'live',
      };
    });
  };
  // Each token's sign-in time (seconds), inherited by its successors.
  const authOf = new Map<string, number>();
  const resultOf = (
    r: Awaited<ReturnType<typeof rotateRefreshToken>>['rotation'],
    raw?: string,
  ): Result =>
    r.ok === true
      ? {
          ok: true,
          context:
            r.appUserId === userId &&
            r.scope === SCOPE &&
            r.authTime === (raw && authOf.get(raw)),
        }
      : r.ok === false
        ? { ok: false, reason: r.reason }
        : { malformed: JSON.stringify(r) };

  try {
    vi.useFakeTimers({ now, toFake: ['Date'] });
    for (const [n, a] of plan.entries()) {
      let results: Array<Result> = [];
      if (a.kind === 'sign in') {
        const authTime = Math.floor(now / 1000);
        const raw = await mintRefreshToken({
          appUserId: userId,
          clientId: CLIENT,
          scope: SCOPE,
          authTime,
        });
        authOf.set(raw, authTime);
        raws.push(raw);
      } else if (a.kind === 'wait') {
        now += a.ms;
        vi.setSystemTime(now);
      } else if (a.kind === 'ban') {
        await db
          .update(AppUser)
          .set({ bannedAt: new Date(), updatedAt: new Date() })
          .where(eq(AppUser.id, userId));
      } else if (a.kind === 'delete user') {
        // The soft delete only: rotation's own check, not delete-user's
        // revocation of the tokens.
        await db
          .update(AppUser)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(eq(AppUser.id, userId));
      } else if (a.kind === 'present unknown') {
        results = [
          resultOf(
            (
              await rotateRefreshToken(
                crypto.randomBytes(32).toString('base64url'),
                CLIENT,
              )
            ).rotation,
          ),
        ];
      } else if (a.kind === 'present') {
        const raw = raws[pick(a.token)]!;
        const r = await rotateRefreshToken(
          raw,
          a.client === 'own' ? CLIENT : OTHER_CLIENT,
        );
        results = [resultOf(r.rotation, raw)];
        if (r.newRefreshToken) {
          authOf.set(r.newRefreshToken, authOf.get(raw)!);
          raws.push(r.newRefreshToken);
        }
      } else if (a.kind === 'present twice at once') {
        const raw = raws[pick(a.token)]!;
        const both = await Promise.all([
          rotateRefreshToken(raw, CLIENT),
          rotateRefreshToken(raw, CLIENT),
        ]);
        results = both
          .map((r) => resultOf(r.rotation, raw))
          .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
        const minted = both.flatMap((r) =>
          r.newRefreshToken ? [r.newRefreshToken] : [],
        );
        for (const m of minted) authOf.set(m, authOf.get(raw)!);
        if (minted.length > 0) {
          // The lock admits one at a time, so the second mint replaced the
          // first: a revoked one was minted first. (created_at can't tell:
          // the waiting transaction's now() is its start time.)
          const rows = await db
            .select({ tokenHash: OidcRefreshToken.tokenHash })
            .from(OidcRefreshToken)
            .where(inArray(OidcRefreshToken.tokenHash, minted.map(hash)))
            .orderBy(
              sql`${OidcRefreshToken.revokedAt} is null`,
              asc(OidcRefreshToken.createdAt),
            );
          for (const row of rows)
            raws.push(minted.find((m) => hash(m) === row.tokenHash)!);
        }
      } else if (a.kind === 'present with the newest at once') {
        const i = pick(a.token);
        const newest = last.findLastIndex((t) => t.family === last[i]!.family);
        const [first, second] = await newestFirst(raws[newest]!, () =>
          rotateRefreshToken(raws[i]!, CLIENT),
        );
        const pairs = [
          [raws[newest]!, first],
          [raws[i]!, second],
        ] as const;
        results = pairs
          .map(([raw, r]) => resultOf(r.rotation, raw))
          .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
        for (const [raw, r] of pairs)
          if (r.newRefreshToken) {
            authOf.set(r.newRefreshToken, authOf.get(raw)!);
            raws.push(r.newRefreshToken);
          }
      } else if (a.kind === 'revoke while the newest rotates') {
        const i = pick(a.token);
        const newest = last.findLastIndex((t) => t.family === last[i]!.family);
        const [first] = await newestFirst(raws[newest]!, () =>
          revokeRefreshToken(raws[i]!, CLIENT),
        );
        results = [resultOf(first.rotation, raws[newest])];
        if (first.newRefreshToken) {
          authOf.set(first.newRefreshToken, authOf.get(raws[newest]!)!);
          raws.push(first.newRefreshToken);
        }
      } else if (a.kind === 'revoke') {
        await revokeRefreshToken(
          raws[pick(a.token)]!,
          a.client === 'own' ? CLIENT : OTHER_CLIENT,
        );
      }
      last = await snapshot();
      observe(`step ${n}`, { results, tokens: last });
      observe(`revocation times ${n}`, { moved: revocationsMoved });
      // created_at has millisecond precision and orders a family; a real
      // client's next request is never in the same millisecond as a mint.
      await new Promise((r) => setTimeout(r, 2));
    }
  } catch (error) {
    observe(
      'threw',
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
    );
  } finally {
    vi.useRealTimers();
    await db.delete(AppUser).where(eq(AppUser.id, userId));
  }
}

const stepsOf = (trace: ReadonlyArray<Observation>) =>
  trace
    .filter((o) => o.checkpoint.startsWith('step '))
    .map((o) => o.value as Step);

// One law's check: the steps that law decides must show exactly what the
// model predicts. A production error fails every law.
const checkRule =
  (law: string, owns: ReadonlyArray<Rule>) =>
  (
    _plan: Array<Action>,
    trace: ReadonlyArray<Observation>,
    expected: Expected,
  ) => {
    const threw = trace.find((o) => o.checkpoint === 'threw');
    if (threw)
      return violation('threw', String(threw.value), law, {
        actual: threw.value,
        expected: 'no error',
      });
    const actual = stepsOf(trace);
    const mine = (_: unknown, i: number) =>
      expected.rules[i]!.some((r) => owns.includes(r));
    return (
      differs('steps', law, actual.filter(mine), expected.steps.filter(mine)) ??
      differs(
        'steps',
        law,
        actual.length,
        expected.steps.length,
        'the history stopped early',
      ) ??
      pass
    );
  };

// ---------------------------------------------------------------------------
// Shared histories
// ---------------------------------------------------------------------------

const p = (token: number, client: 'own' | 'other' = 'own'): Action => ({
  kind: 'present',
  token,
  client,
});
const w = (ms: number): Action => ({ kind: 'wait', ms });
const tailOf = (g: History) => g.actions.slice(0, 6);

const STATES = [
  'rotation',
  'grace retry',
  'reuse',
  'expired',
  'ban',
  'foreign',
  'revoke',
  'parallel presentation',
  'revoked again later',
  'retry races its successor',
  'revocation races a rotation',
] as const;

const histories = {
  arbitrary,
  states: [...STATES],
  runs: 25,
  fixedSeeds: [20261221],
  bases: 2,
  constructed: [
    {
      name: 'rotate a chain',
      enters: ['rotation'],
      build: (g: History): History => ({ actions: [p(0), p(1), ...tailOf(g)] }),
    },
    {
      name: 'retry within the window',
      enters: ['rotation', 'grace retry'],
      build: (g: History): History => ({
        actions: [p(0), w(GRACE_MS), p(0), ...tailOf(g)],
      }),
    },
    {
      name: 'retry after the window',
      enters: ['rotation', 'reuse'],
      build: (g: History): History => ({
        actions: [p(0), w(GRACE_MS + 1), p(0), ...tailOf(g)],
      }),
    },
    {
      name: 'retry after the successor was used',
      enters: ['rotation', 'reuse'],
      build: (g: History): History => ({
        actions: [p(0), p(1), p(0), ...tailOf(g)],
      }),
    },
    {
      name: 'retry after expiry, inside the window',
      enters: ['rotation', 'expired'],
      // A rotated 2 s before it expires; the retry comes 29 s later, inside
      // the window but after expiry. B (minted at the rotation) stays usable.
      build: (g: History): History => ({
        actions: [
          w(TTL_MS - 60_000),
          w(29_000),
          w(29_000),
          p(0),
          w(29_000),
          p(0),
          p(1),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'expired retry after the successor was used',
      enters: ['rotation', 'reuse'],
      // A rotated 2 s before it expires, B used at once; A comes back 29 s
      // later, expired and inside the window: that is theft, not a retry.
      build: (g: History): History => ({
        actions: [
          w(TTL_MS - 60_000),
          w(29_000),
          w(29_000),
          p(0),
          p(1),
          w(29_000),
          p(0),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'a second retry: the window does not slide',
      enters: ['rotation', 'grace retry', 'reuse'],
      build: (g: History): History => ({
        actions: [p(0), w(29_000), p(0), w(29_000), p(0), ...tailOf(g)],
      }),
    },
    {
      name: 'banned user',
      enters: ['ban'],
      build: (g: History): History => ({
        actions: [{ kind: 'ban' }, p(0), ...tailOf(g)],
      }),
    },
    {
      name: 'deleted user',
      enters: ['ban'],
      build: (g: History): History => ({
        actions: [p(0), { kind: 'delete user' }, p(1), ...tailOf(g)],
      }),
    },
    {
      name: 'wrong client and unknown token',
      enters: ['foreign'],
      build: (g: History): History => ({
        actions: [
          p(0, 'other'),
          { kind: 'present unknown' },
          p(0),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'revoke by owner and by another client',
      enters: ['revoke', 'reuse'],
      build: (g: History): History => ({
        actions: [
          p(0),
          { kind: 'revoke', token: 1, client: 'other' },
          { kind: 'revoke', token: 1, client: 'own' },
          p(1),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'a revoked family revoked again later',
      enters: ['revoke', 'reuse', 'revoked again later'],
      build: (g: History): History => ({
        actions: [
          p(0),
          { kind: 'revoke', token: 1, client: 'own' },
          w(1_000),
          p(0),
          w(1_000),
          { kind: 'revoke', token: 0, client: 'own' },
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'two families: a retry and a refresh',
      enters: ['rotation', 'grace retry'],
      // A, then X in a family of its own; A → B, A retried; X refreshed.
      // Each family's tokens are its own: X neither blocks A's retry nor is
      // marked by A's rotation.
      build: (g: History): History => ({
        actions: [
          { kind: 'sign in' },
          p(0),
          w(1_000),
          p(0),
          p(1),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'presented at the instant it expires',
      enters: ['expired'],
      build: (g: History): History => ({
        actions: [w(TTL_MS), p(0), ...tailOf(g)],
      }),
    },
    {
      name: 'retried at the instant it expires',
      enters: ['rotation', 'expired'],
      // A rotated 2 s before it expires and retried exactly at expiry.
      build: (g: History): History => ({
        actions: [
          w(TTL_MS - 60_000),
          w(29_000),
          w(29_000),
          p(0),
          w(1_000),
          w(1_000),
          p(0),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'a retry racing its successor',
      enters: [
        'parallel presentation',
        'rotation',
        'reuse',
        'retry races its successor',
      ],
      // A → B; then B and A's retry at once, B first: B rotates to C and
      // A's retry finds its successor used.
      build: (g: History): History => ({
        actions: [
          p(0),
          { kind: 'present with the newest at once', token: 0 },
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'a revocation racing a rotation',
      enters: ['revoke', 'rotation', 'revocation races a rotation'],
      // A → B; then B rotates while A is revoked, B first: the revocation
      // must also catch C, which B's rotation minted.
      build: (g: History): History => ({
        actions: [
          p(0),
          { kind: 'revoke while the newest rotates', token: 0 },
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'two refreshes at once',
      enters: ['parallel presentation', 'rotation', 'grace retry'],
      build: (g: History): History => ({
        actions: [{ kind: 'present twice at once', token: 0 }, ...tailOf(g)],
      }),
    },
  ],
};

const reached = (
  _plan: Array<Action>,
  _trace: ReadonlyArray<Observation>,
  expected: Expected,
) => expected.states;

const OWNS_NOTE =
  'Needs Postgres at TEST_DATABASE_URL or HOST_DATABASE_URL with migrations applied.';

// A calibration corruption: report the first presentation as succeeding.
const firstResultOk = (trace: ReadonlyArray<Observation>) => {
  const i = trace.findIndex(
    (o) =>
      o.checkpoint.startsWith('step ') && (o.value as Step).results.length > 0,
  );
  if (i < 0) return undefined;
  return trace.map((o, j) =>
    j === i
      ? {
          ...o,
          value: {
            ...(o.value as Step),
            results: [{ ok: true, context: true }],
          },
        }
      : o,
  );
};
// …or: report every token as live after every step.
const allLive = (trace: ReadonlyArray<Observation>) =>
  trace.map((o) =>
    o.checkpoint.startsWith('step ')
      ? {
          ...o,
          value: {
            ...(o.value as Step),
            tokens: (o.value as Step).tokens.map((t) => ({
              ...t,
              status: 'live',
            })),
          },
        }
      : o,
  );

// ---------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'refresh rotation',
  law: {
    statement:
      "For every history, presenting a live, unexpired refresh token of a user in good standing, by its own client, returns ok with the token's user, scope and sign-in time, marks it rotated, and mints one live token in the same family.",
    authority:
      'tokens.ts rotateRefreshToken ("validate, mark the presented token rotated, and return the context needed to mint a successor in the same family"); RFC 9700 §4.14.2.',
    limits: OWNS_NOTE,
  },
  owns: [
    'src/util/oidc/tokens.ts#rotateRefreshToken',
    'src/util/oidc/tokens.ts#mintRefreshToken',
  ],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('refresh rotation', ['rotation']),
  calibrations: [
    {
      name: 'the old token stays live',
      law: 'refresh rotation',
      history: { constructed: 'rotate a chain' },
      corrupt: allLive,
    },
  ],
});

oracleProperty({
  id: 'refresh one live token',
  law: {
    statement:
      'For every history, after every step that returned ok, the family of the refreshed token has exactly one live token.',
    authority:
      'tokens.ts ("the successor is revoked and replaced, so only one live token remains"); docs/security.md "Browser extension clients".',
    limits: OWNS_NOTE,
  },
  owns: ['src/util/oidc/tokens.ts#rotateRefreshToken'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: (plan, trace) => {
    const threw = trace.find((o) => o.checkpoint === 'threw');
    if (threw)
      return violation('threw', String(threw.value), 'one live token', {
        actual: threw.value,
        expected: 'no error',
      });
    // A constraint, checked on what production shows: no model needed.
    const steps = stepsOf(trace);
    for (const [i, s] of steps.entries()) {
      if (!s.results.some((r) => 'ok' in r && r.ok)) continue;
      const families = new Set(s.tokens.map((t) => t.family));
      for (const f of families) {
        const live = s.tokens.filter(
          (t) => t.family === f && t.status === 'live',
        ).length;
        if (live > 1)
          return violation(
            `step ${i}`,
            `family ${f} has ${live} live tokens after ${JSON.stringify(plan[i])}`,
            'one live token',
            { actual: live, expected: 1 },
          );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: 'two live tokens',
      law: 'one live token',
      history: { constructed: 'retry within the window' },
      corrupt: allLive,
    },
  ],
});

oracleProperty({
  id: 'refresh grace retry',
  law: {
    statement:
      'For every history, a token first rotated at most 30 seconds ago (a retry does not restart the window), unexpired, whose only newer unrevoked token in its family is unused, may be presented again: it returns ok, that successor is revoked, and one new live token replaces it.',
    authority:
      'tokens.ts REFRESH_REUSE_GRACE_MS and rotateRefreshToken; docs/security.md: "for 30 seconds after a rotation … the token just rotated away may be presented again while its successor is still unused".',
    limits: OWNS_NOTE,
  },
  owns: ['src/util/oidc/tokens.ts#rotateRefreshToken'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('grace retry', ['grace retry']),
  calibrations: [
    {
      name: 'the retry refused',
      law: 'grace retry',
      history: { constructed: 'retry within the window' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'step 3'
            ? {
                ...o,
                value: {
                  ...(o.value as Step),
                  results: [{ ok: false, reason: 'reuse' }],
                },
              }
            : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'refresh reuse',
  law: {
    statement:
      'For every history, presenting a rotated or revoked token returns reuse and revokes every token of its family, unless it is a retry inside the 30-second window while its successor is unused (a grace retry, or refused if it has expired since). An expired token whose successor was used is reuse too.',
    authority:
      'tokens.ts ("Already rotated/revoked → presumed token theft; kill the whole family"); RFC 9700 §4.14.2 (refresh token reuse detection).',
    limits: OWNS_NOTE,
  },
  owns: ['src/util/oidc/tokens.ts#rotateRefreshToken'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('reuse', ['reuse']),
  calibrations: [
    {
      name: 'reuse leaves the family alive',
      law: 'reuse',
      history: { constructed: 'retry after the window' },
      corrupt: allLive,
    },
  ],
});

oracleProperty({
  id: 'refresh expired',
  law: {
    statement:
      'For every history, presenting an expired live refresh token returns invalid and changes no token, and so does a retry inside the 30-second window of a token that has expired since it was rotated, while its successor is still unused.',
    authority:
      'RFC 6749 §5.2 (invalid_grant for an expired refresh token). Decision by Ken Powers (GitHub knpwrs), 2026-12-21: a grace-window retry of an expired token is refused without touching its successor.',
    limits: OWNS_NOTE,
  },
  owns: ['src/util/oidc/tokens.ts#rotateRefreshToken'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('expired', ['expired']),
  calibrations: [
    {
      name: 'an expired token accepted',
      law: 'expired',
      history: { constructed: 'retry after expiry, inside the window' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'step 6'
            ? {
                ...o,
                value: {
                  ...(o.value as Step),
                  results: [{ ok: true, context: true }],
                },
              }
            : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'refresh ban',
  law: {
    statement:
      'For every history, a refresh for a banned or deleted user returns invalid and revokes every token of the family.',
    authority:
      'tokens.ts ("A ban or deletion ends every refresh-token family the user holds").',
    limits: `Deletion is the soft delete (deleted_at) alone. ${OWNS_NOTE}`,
  },
  owns: ['src/util/oidc/tokens.ts#rotateRefreshToken'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('ban', ['ban']),
  calibrations: [
    {
      name: 'a banned user refreshed',
      law: 'ban',
      history: { constructed: 'banned user' },
      corrupt: firstResultOk,
    },
  ],
});

oracleProperty({
  id: 'refresh wrong client and revocation',
  law: {
    statement:
      "For every history, a token presented by another client, or an unknown token, returns invalid and changes nothing; revokeRefreshToken by the owning client revokes the token's whole family, and by another client changes nothing.",
    authority:
      'tokens.ts revokeRefreshToken ("Unknown tokens and tokens issued to another client are ignored"; RFC 7009) and rotateRefreshToken (row.clientId !== clientId → invalid).',
    limits: `Revocation of an unknown token is not generated. ${OWNS_NOTE}`,
  },
  owns: [
    'src/util/oidc/tokens.ts#rotateRefreshToken',
    'src/util/oidc/tokens.ts#revokeRefreshToken',
  ],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('wrong client and revocation', ['foreign', 'revoke']),
  calibrations: [
    {
      name: 'another client accepted',
      law: 'wrong client and revocation',
      history: { constructed: 'wrong client and unknown token' },
      corrupt: firstResultOk,
    },
  ],
});

oracleProperty({
  id: 'refresh revocation time',
  law: {
    statement:
      'For every history, once a refresh token is revoked, the time it was revoked never changes: revoking its family again, by reuse, ban or revocation, leaves it as it was.',
    authority:
      'revoked_at records when a token was revoked (delete-user.ts sets it to the deletion time, and delete-user.test.ts checks that). Decision by Ken Powers (GitHub knpwrs), 2026-12-21: a revocation time, once set, never moves.',
    limits: `Revocation times are compared as the database stores them (milliseconds). ${OWNS_NOTE}`,
  },
  owns: [
    'src/util/oidc/tokens.ts#rotateRefreshToken',
    'src/util/oidc/tokens.ts#revokeRefreshToken',
  ],
  histories,
  resolve,
  reached,
  model,
  driver,
  // A constraint, checked on what production shows: no model needed.
  check: (_plan, trace) => {
    const threw = trace.find((o) => o.checkpoint === 'threw');
    if (threw)
      return violation('threw', String(threw.value), 'revocation time', {
        actual: threw.value,
        expected: 'no error',
      });
    const moved = trace
      .filter((o) => o.checkpoint.startsWith('revocation times '))
      .map((o) => (o.value as { moved: number }).moved);
    return (
      differs(
        'revocation times',
        'revocation time',
        moved,
        moved.map(() => 0),
        'a revoked token got a new revocation time',
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: 'a revocation time moved',
      law: 'revocation time',
      history: { constructed: 'a revoked family revoked again later' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'revocation times 4'
            ? { ...o, value: { moved: 1 } }
            : o,
        ),
    },
  ],
});

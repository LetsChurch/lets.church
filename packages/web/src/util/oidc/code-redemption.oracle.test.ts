/*
This oracle owns authorization-code redemption for lets.church's OIDC
clients: what presenting a code at the token endpoint returns, which refresh
tokens it issues, and what a second presentation of the same code does to
them. It checks `redeemAuthorizationCode` and `mintAuthorizationCode` in
`src/util/oidc/tokens.ts` against Postgres, reading every refresh token's state
after every step.

```ts
redeemAuthorizationCode({ code, clientId, redirectUri, codeVerifier }) // → ok, a refresh token
redeemAuthorizationCode(sameCode) // → invalid; that refresh token's family is revoked
redeemAuthorizationCode({ ...code, codeVerifier: 'wrong' }) // → pkce, and the code is used up
```

Why does a second presentation sign the first one out? A code is single-use,
so two presentations mean two parties hold it, and the server can't tell
which is the client. RFC 6749 says to refuse the second and, when possible,
revoke what the first got.

Three things decide each answer: the code's state (unused, used, expired), the
request (client, redirect URI, PKCE verifier), and the user's standing. The
refresh tokens a code issued form one family that later refreshes extend.

The laws:

- First redemption: an unused, unexpired code presented by its client, with
  its redirect URI and verifier, for a user in good standing (not banned or deleted), returns ok with
  the code's user, scope and sign-in time, and one live refresh token exactly
  when `offline_access` was granted.
- Used up: the first presentation of an unexpired code uses it, whether or
  not its client, redirect URI, verifier and user pass; a failing one returns
  pkce (wrong verifier) or invalid, and issues nothing. An expired code, or an
  unknown one, returns invalid and changes nothing.
- Replay: presenting a used code returns invalid and revokes every refresh
  token issued from it, refreshes included.

How the oracle knows. The model keeps each code's state, the refresh tokens
in mint order with the code each came from, the user's ban and a virtual
clock; it never reads the database. The driver creates its own user, mints
codes, redeems them, refreshes the newest token of a code's family, and moves
a fake `Date`; after each step it reads every refresh token's state from
`oidc_refresh_token`. Two presentations of one code at once run in parallel;
the model applies them in sequence, the only order the row lock allows.

Limits: needs a Postgres at TEST_DATABASE_URL (CI) or HOST_DATABASE_URL
(direnv) with the migrations applied. Refreshes present only the newest token
of a family (rotation has its own oracle, tokens.oracle.test.ts). Access and
ID tokens are minted by the route after redemption and are not checked here.
The driver lets 2 ms of real time pass between steps, as in the rotation
oracle.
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
import { eq, inArray } from 'drizzle-orm';
import fc from 'fast-check';
import { vi } from 'vitest';

// The database: CI's Postgres service sets TEST_DATABASE_URL; in a dev
// checkout, direnv sets HOST_DATABASE_URL to the checkout's own database.
vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? process.env.HOST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'code-redemption.oracle.test.ts needs a Postgres with migrations applied: set TEST_DATABASE_URL (or HOST_DATABASE_URL).',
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
  mintAuthorizationCode,
  redeemAuthorizationCode,
  rotateRefreshToken,
} from './tokens';

const CLIENT = 'lets.bible';
const REDIRECT = 'https://lets.bible/callback';
const OTHER_CLIENT = 'lets.church-mirror';
const OTHER_REDIRECT = 'https://lets.bible/other';
const CODE_TTL_MS = 60_000; // config.ts AUTH_CODE_TTL_SECONDS
const scopeOf = (offline: boolean) =>
  offline ? 'openid profile offline_access' : 'openid profile';

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

type Action =
  // `nonce`: the request carried one; `method`: the PKCE method stored with
  // the code (only S256 may be redeemed; authorize refuses the rest).
  | {
      kind: 'authorize';
      offline: boolean;
      nonce: boolean;
      method: 'S256' | 'plain';
    }
  | {
      kind: 'redeem';
      code: number;
      client: 'own' | 'other';
      redirect: 'right' | 'wrong';
      verifier: 'right' | 'wrong';
    }
  | { kind: 'redeem twice at once'; code: number }
  | { kind: 'redeem unknown' }
  | { kind: 'refresh'; code: number }
  | { kind: 'ban' }
  | { kind: 'delete user' }
  | { kind: 'wait'; ms: number };
type History = { actions: Array<Action> };

const WAITS = [1_000, 59_000, CODE_TTL_MS, CODE_TTL_MS + 1] as const;
const codeIndex = fc.nat({ max: 5 });
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('authorize' as const),
      offline: fc.boolean(),
      nonce: fc.boolean(),
      method: fc.constantFrom(
        'S256' as const,
        'S256' as const,
        'plain' as const,
      ),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('redeem' as const),
      code: codeIndex,
      client: fc.constantFrom('own' as const, 'own' as const, 'other' as const),
      redirect: fc.constantFrom(
        'right' as const,
        'right' as const,
        'wrong' as const,
      ),
      verifier: fc.constantFrom(
        'right' as const,
        'right' as const,
        'wrong' as const,
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('redeem twice at once' as const),
      code: codeIndex,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('redeem unknown' as const) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('refresh' as const),
      code: codeIndex,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('ban' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('delete user' as const) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('wait' as const),
      ms: fc.constantFrom(...WAITS),
    }),
  },
);
const arbitrary: fc.Arbitrary<History> = fc.record({
  actions: fc.array(action, { maxLength: 14 }),
});

// A history starts with one offline_access code.
const resolve = (history: History): Array<Action> => [
  { kind: 'authorize', offline: true, nonce: true, method: 'S256' },
  ...history.actions,
];

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

type Status = 'live' | 'rotated' | 'revoked';
// `refresh`: a refresh token came back; `context`: the redemption names the
// code's user, scope and sign-in time.
type Result =
  | { ok: true; refresh: boolean; context: boolean }
  | { ok: false; reason: 'invalid' | 'pkce' }
  | { malformed: string };
type Step = {
  results: Array<Result>;
  tokens: Array<{ code: number; status: Status }>;
};
// Which rule decided a presentation: the law that owns that step.
type Rule =
  | 'first redemption'
  | 'used up'
  | 'expired'
  | 'unknown'
  | 'replay'
  | 'none';
type Expected = {
  steps: Array<Step>;
  rules: Array<Array<Rule>>;
  states: Set<string>;
};

function model(plan: Array<Action>): Expected {
  const codes: Array<{
    expiresAt: number;
    used: boolean;
    offline: boolean;
    plain: boolean;
  }> = [];
  const tokens: Array<{ code: number; status: Status }> = [];
  let banned = false;
  let now = 0;
  const steps: Array<Step> = [];
  const rules: Array<Array<Rule>> = [];
  const states = new Set<string>();
  const pick = (i: number) => (codes.length === 0 ? -1 : i % codes.length);

  const present = (
    i: number,
    request: { own: boolean; redirect: boolean; verifier: boolean },
  ): [Result, Rule] => {
    const c = codes[i]!;
    if (c.used) {
      for (const t of tokens) if (t.code === i) t.status = 'revoked';
      return [{ ok: false, reason: 'invalid' }, 'replay'];
    }
    if (c.expiresAt <= now)
      return [{ ok: false, reason: 'invalid' }, 'expired'];
    c.used = true;
    if (!request.own || !request.redirect)
      return [{ ok: false, reason: 'invalid' }, 'used up'];
    if (!request.verifier || c.plain)
      return [{ ok: false, reason: 'pkce' }, 'used up'];
    if (banned) return [{ ok: false, reason: 'invalid' }, 'used up'];
    if (c.offline) tokens.push({ code: i, status: 'live' });
    return [
      { ok: true, refresh: c.offline, context: true },
      'first redemption',
    ];
  };

  for (const a of plan) {
    let results: Array<Result> = [];
    let rule: Array<Rule> = ['none'];
    if (a.kind === 'authorize') {
      codes.push({
        expiresAt: now + CODE_TTL_MS,
        used: false,
        offline: a.offline,
        plain: a.method !== 'S256',
      });
    } else if (a.kind === 'wait') now += a.ms;
    else if (a.kind === 'ban' || a.kind === 'delete user') banned = true;
    else if (a.kind === 'redeem unknown') {
      results = [{ ok: false, reason: 'invalid' }];
      rule = ['unknown'];
    } else if (a.kind === 'redeem') {
      const [r, why] = present(pick(a.code), {
        own: a.client === 'own',
        redirect: a.redirect === 'right',
        verifier: a.verifier === 'right',
      });
      results = [r];
      rule = [why];
    } else if (a.kind === 'redeem twice at once') {
      const i = pick(a.code);
      const all = { own: true, redirect: true, verifier: true };
      const first = present(i, all);
      const second = present(i, all);
      results = [first[0], second[0]].sort(byJson);
      rule = [first[1], second[1]];
      states.add('two presentations at once');
    } else if (a.kind === 'refresh') {
      // The newest token of the code's family, if it issued any.
      const i = pick(a.code);
      const family = tokens.filter((t) => t.code === i);
      const newest = family.at(-1);
      if (newest?.status === 'live') {
        if (banned) for (const t of family) t.status = 'revoked';
        else {
          newest.status = 'rotated';
          tokens.push({ code: i, status: 'live' });
          states.add('a refreshed family');
        }
      }
    }
    for (const r of rule) if (r !== 'none') states.add(r);
    if (
      rule.includes('replay') &&
      tokens.some((t) => t.code === pick((a as { code: number }).code))
    )
      states.add('a replay that revokes tokens');
    steps.push({ results, tokens: tokens.map((t) => ({ ...t })) });
    rules.push(rule);
  }
  return { steps, rules, states };
}

const byJson = (x: unknown, y: unknown) =>
  JSON.stringify(x).localeCompare(JSON.stringify(y));

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

const hash = (raw: string) =>
  crypto.createHash('sha256').update(raw).digest('base64url');
const newVerifier = () => crypto.randomBytes(32).toString('base64url');
const challengeOf = (verifier: string) =>
  crypto.createHash('sha256').update(verifier).digest('base64url');

async function driver(
  plan: Array<Action>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let now = Date.now();
  const [user] = await db
    .insert(AppUser)
    .values({
      username: `oracle-${crypto.randomUUID()}`,
      updatedAt: new Date(),
    })
    .returning({ id: AppUser.id });
  const userId = user!.id;
  const codes: Array<{
    raw: string;
    verifier: string;
    offline: boolean;
    nonce: string | null;
    authTime: number;
  }> = [];
  // Refresh tokens in mint order, with the code each family came from.
  const tokens: Array<{ raw: string; code: number }> = [];
  const pick = (i: number) => (codes.length === 0 ? -1 : i % codes.length);

  const snapshot = async (): Promise<Step['tokens']> => {
    if (tokens.length === 0) return [];
    const rows = await db
      .select()
      .from(OidcRefreshToken)
      .where(
        inArray(
          OidcRefreshToken.tokenHash,
          tokens.map((t) => hash(t.raw)),
        ),
      );
    const byHash = new Map(rows.map((r) => [r.tokenHash, r]));
    return tokens.map((t) => {
      const r = byHash.get(hash(t.raw))!;
      return {
        code: t.code,
        status: r.revokedAt ? 'revoked' : r.rotatedAt ? 'rotated' : 'live',
      };
    });
  };

  type Redemption = Awaited<ReturnType<typeof redeemAuthorizationCode>>;
  const resultOf = (r: Redemption, i: number): Result => {
    if (r.ok === true) {
      const c = codes[i]!;
      if (r.refreshToken) tokens.push({ raw: r.refreshToken, code: i });
      return {
        ok: true,
        refresh: r.refreshToken !== undefined,
        context:
          r.code.appUserId === userId &&
          r.code.scope === scopeOf(c.offline) &&
          r.code.nonce === c.nonce &&
          Math.floor(r.code.authTime.getTime() / 1000) === c.authTime,
      };
    }
    if (r.ok === false) return { ok: false, reason: r.reason };
    return { malformed: JSON.stringify(r) };
  };
  const redeem = (
    i: number,
    request: { own: boolean; redirect: boolean; verifier: boolean },
  ) =>
    redeemAuthorizationCode({
      code: codes[i]!.raw,
      clientId: request.own ? CLIENT : OTHER_CLIENT,
      redirectUri: request.redirect ? REDIRECT : OTHER_REDIRECT,
      codeVerifier: request.verifier ? codes[i]!.verifier : newVerifier(),
    });

  try {
    vi.useFakeTimers({ now, toFake: ['Date'] });
    for (const [n, a] of plan.entries()) {
      let results: Array<Result> = [];
      if (a.kind === 'authorize') {
        const verifier = newVerifier();
        const authTime = Math.floor(now / 1000);
        const nonce = a.nonce ? crypto.randomUUID() : null;
        const raw = await mintAuthorizationCode({
          appUserId: userId,
          clientId: CLIENT,
          redirectUri: REDIRECT,
          scope: scopeOf(a.offline),
          nonce,
          // The S256 challenge either way: a code stored with another method
          // must be refused even when its challenge would pass as S256.
          codeChallenge: challengeOf(verifier),
          codeChallengeMethod: a.method,
          authTime,
        });
        codes.push({ raw, verifier, offline: a.offline, authTime, nonce });
      } else if (a.kind === 'wait') {
        now += a.ms;
        vi.setSystemTime(now);
      } else if (a.kind === 'ban') {
        await db
          .update(AppUser)
          .set({ bannedAt: new Date(), updatedAt: new Date() })
          .where(eq(AppUser.id, userId));
      } else if (a.kind === 'delete user') {
        // The soft delete only, not delete-user's revocation of the tokens.
        await db
          .update(AppUser)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(eq(AppUser.id, userId));
      } else if (a.kind === 'redeem unknown') {
        const r = await redeemAuthorizationCode({
          code: crypto.randomBytes(32).toString('base64url'),
          clientId: CLIENT,
          redirectUri: REDIRECT,
          codeVerifier: newVerifier(),
        });
        results = [
          r.ok ? { malformed: 'an unknown code redeemed' } : resultOf(r, -1),
        ];
      } else if (a.kind === 'redeem') {
        const i = pick(a.code);
        results = [
          resultOf(
            await redeem(i, {
              own: a.client === 'own',
              redirect: a.redirect === 'right',
              verifier: a.verifier === 'right',
            }),
            i,
          ),
        ];
      } else if (a.kind === 'redeem twice at once') {
        const i = pick(a.code);
        const all = { own: true, redirect: true, verifier: true };
        const both = await Promise.all([redeem(i, all), redeem(i, all)]);
        results = both.map((r) => resultOf(r, i)).sort(byJson);
      } else if (a.kind === 'refresh') {
        const i = pick(a.code);
        const newest = tokens.filter((t) => t.code === i).at(-1);
        if (newest) {
          const r = await rotateRefreshToken(newest.raw, CLIENT);
          if (r.newRefreshToken)
            tokens.push({ raw: r.newRefreshToken, code: i });
        }
      }
      observe(`step ${n}`, { results, tokens: await snapshot() });
      // created_at has millisecond precision and orders a family.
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
// model predicts, results and every refresh token. A production error fails
// every law.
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

const r = (
  code: number,
  bad: Partial<{ client: 'other'; redirect: 'wrong'; verifier: 'wrong' }> = {},
): Action => ({
  kind: 'redeem',
  code,
  client: bad.client ?? 'own',
  redirect: bad.redirect ?? 'right',
  verifier: bad.verifier ?? 'right',
});
const w = (ms: number): Action => ({ kind: 'wait', ms });
const auth = (
  offline: boolean,
  more: { nonce?: boolean; method?: 'S256' | 'plain' } = {},
): Action => ({
  kind: 'authorize',
  offline,
  nonce: more.nonce ?? false,
  method: more.method ?? 'S256',
});
const tailOf = (g: History) => g.actions.slice(0, 6);

const STATES = [
  'first redemption',
  'used up',
  'expired',
  'unknown',
  'replay',
  'a replay that revokes tokens',
  'a refreshed family',
  'two presentations at once',
] as const;

const histories = {
  arbitrary,
  states: [...STATES],
  runs: 25,
  fixedSeeds: [20261221],
  bases: 2,
  constructed: [
    {
      name: 'redeem, refresh, replay',
      enters: [
        'first redemption',
        'a refreshed family',
        'replay',
        'a replay that revokes tokens',
      ],
      build: (g: History): History => ({
        actions: [r(0), { kind: 'refresh', code: 0 }, r(0), ...tailOf(g)],
      }),
    },
    {
      name: 'a code without offline_access',
      enters: ['first redemption', 'replay'],
      build: (g: History): History => ({
        actions: [auth(false), r(1), r(1), ...tailOf(g)],
      }),
    },
    {
      name: 'failed checks use the code up',
      enters: ['used up', 'replay'],
      build: (g: History): History => ({
        actions: [
          r(0, { verifier: 'wrong' }),
          r(0),
          auth(true),
          r(1, { client: 'other' }),
          r(1),
          auth(true),
          r(2, { redirect: 'wrong' }),
          r(2),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'banned user',
      enters: ['used up', 'replay'],
      build: (g: History): History => ({
        actions: [{ kind: 'ban' }, r(0), r(0), ...tailOf(g)],
      }),
    },
    {
      name: 'a plain PKCE code and a code without a nonce',
      enters: ['used up', 'first redemption'],
      build: (g: History): History => ({
        actions: [
          auth(true, { method: 'plain' }),
          r(1),
          auth(false, { nonce: false }),
          r(2),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'deleted user',
      enters: ['used up'],
      build: (g: History): History => ({
        actions: [{ kind: 'delete user' }, r(0), ...tailOf(g)],
      }),
    },
    {
      name: 'expiry',
      enters: ['expired', 'first redemption'],
      build: (g: History): History => ({
        actions: [
          w(CODE_TTL_MS),
          r(0),
          auth(true),
          w(59_000),
          r(1),
          ...tailOf(g),
        ],
      }),
    },
    {
      name: 'replay after expiry',
      enters: ['first redemption', 'replay', 'a replay that revokes tokens'],
      build: (g: History): History => ({
        actions: [r(0), w(CODE_TTL_MS + 1), r(0), ...tailOf(g)],
      }),
    },
    {
      name: 'unknown code',
      enters: ['unknown'],
      build: (g: History): History => ({
        actions: [{ kind: 'redeem unknown' }, ...tailOf(g)],
      }),
    },
    {
      name: 'two presentations at once',
      enters: [
        'two presentations at once',
        'first redemption',
        'replay',
        'a replay that revokes tokens',
      ],
      build: (g: History): History => ({
        actions: [{ kind: 'redeem twice at once', code: 0 }, ...tailOf(g)],
      }),
    },
  ],
};

const reached = (
  _plan: Array<Action>,
  _trace: ReadonlyArray<Observation>,
  expected: Expected,
) => expected.states;

const LIMITS =
  'Needs Postgres at TEST_DATABASE_URL or HOST_DATABASE_URL with migrations applied.';

// Calibration corruptions on a step's observation.
const atStep =
  (n: number, change: (s: Step) => Step) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((o) =>
      o.checkpoint === `step ${n}`
        ? { ...o, value: change(o.value as Step) }
        : o,
    );
const allLive = (s: Step): Step => ({
  ...s,
  tokens: s.tokens.map((t) => ({ ...t, status: 'live' })),
});

// ---------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'code first redemption',
  law: {
    statement:
      "For every history, an unused, unexpired authorization code presented by its client, with its redirect URI and PKCE verifier, for a user in good standing, returns ok with the code's user, scope, nonce and sign-in time, and one live refresh token exactly when offline_access was granted.",
    authority:
      'RFC 6749 §4.1.3 (code bound to client and redirect_uri); RFC 7636 §4.6 (PKCE; only S256 is accepted, pkce.ts); OpenID Connect Core §3.1.3.6 (nonce); OpenID Connect Core §11 (offline_access); oidc.token.ts.',
    limits: LIMITS,
  },
  owns: [
    'src/util/oidc/tokens.ts#redeemAuthorizationCode',
    'src/util/oidc/tokens.ts#mintAuthorizationCode',
  ],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('first redemption', ['first redemption']),
  calibrations: [
    {
      name: 'no refresh token',
      law: 'first redemption',
      history: { constructed: 'redeem, refresh, replay' },
      corrupt: atStep(1, (s) => ({
        ...s,
        results: [{ ok: true, refresh: false, context: true }],
        tokens: [],
      })),
    },
  ],
});

oracleProperty({
  id: 'code used up',
  law: {
    statement:
      'For every history, the first presentation of an unexpired code uses it up whether or not its client, redirect URI, verifier and user pass; a failing one returns pkce for a wrong verifier or a code stored with another PKCE method than S256, otherwise invalid, and issues nothing. An expired or unknown code returns invalid and changes nothing.',
    authority:
      'RFC 6749 §4.1.2 ("The client MUST NOT use the authorization code more than once") and §5.2 (invalid_grant); tokens.ts consumeAuthorizationCode ("the UPDATE only matches an unconsumed, unexpired row"; "Client/redirect binding is checked after the claim").',
    limits: LIMITS,
  },
  owns: ['src/util/oidc/tokens.ts#redeemAuthorizationCode'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('used up', ['used up', 'expired', 'unknown']),
  calibrations: [
    {
      name: 'a wrong verifier accepted',
      law: 'used up',
      history: { constructed: 'failed checks use the code up' },
      corrupt: atStep(1, (s) => ({
        ...s,
        results: [{ ok: true, refresh: true, context: true }],
      })),
    },
  ],
});

oracleProperty({
  id: 'code replay revokes',
  law: {
    statement:
      'For every history, presenting an authorization code that was already used returns invalid and revokes every refresh token issued from it, including the ones its refreshes minted.',
    authority:
      'RFC 6749 §4.1.2 ("If an authorization code is used more than once, the authorization server MUST deny the request and SHOULD revoke (when possible) all tokens previously issued based on that authorization code"). Decision by Ken Powers (GitHub knpwrs), 2026-12-21: revoke them.',
    limits: `Access and ID tokens are stateless JWTs and can't be revoked; they lapse within ten minutes. ${LIMITS}`,
  },
  owns: ['src/util/oidc/tokens.ts#redeemAuthorizationCode'],
  histories,
  resolve,
  reached,
  model,
  driver,
  check: checkRule('replay', ['replay']),
  calibrations: [
    {
      name: 'a replay leaves the family live',
      law: 'replay',
      history: { constructed: 'redeem, refresh, replay' },
      corrupt: atStep(3, allLive),
    },
  ],
});

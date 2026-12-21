/*
This oracle owns password sign-in throttling: when an attempt is refused, when
it needs a CAPTCHA, what a right password or a CAPTCHA stop gives back, how
and how client IPs group into networks. It checks what `gateLoginAttempt`,
`loginNeedsCaptcha` and `clientNetwork` return over sequences of sign-ins.
It owns `src/util/login-throttle.ts`. The token bucket under it has its own
oracle in `packages/util/src/rate-limit.oracle.test.ts`.

```ts
gateLoginAttempt('alice', '192.0.2.1') // → allowed, no CAPTCHA, until 3 failures in 10 minutes
gateLoginAttempt('alice', '198.51.100.9') // → allowed with a CAPTCHA, never refused, after alice's 3 failures
gateLoginAttempt(id, ip) // → refused after the network's 30 attempts (1 back every 20 s)
loginNeedsCaptcha(id, ip) // → the next gateLoginAttempt(id, ip).captchaRequired
clientNetwork('2001:db8:1:2::9') // → the same network as '2001:db8:1:2::1'
```

Why does a guesser who gets the CAPTCHA right still not get unlimited tries
at an account? Because a failure is reserved before the password is checked
and only a right password gives it back, and every attempt also spends from
the network's attempt budget, which only a right password refunds.

Four budgets decide everything, each a token bucket: the network's attempts
(30, one back every 20 s), the account's free failures and the network's free
failures (3 each, one back every 10 minutes), and the site's free failures
(100, one back every 6 s). The account is the identifier trimmed and
lowercased; the network is an IPv4 address (IPv4-mapped IPv6 included) or an
IPv6 address's /64.

The laws, all from the comments in `login-throttle.ts`:

- Network attempts: an attempt is refused exactly when its network's attempt
  budget has less than one attempt left; an attempt without a client IP is
  never refused.
- CAPTCHA: an allowed attempt needs a CAPTCHA exactly when there is no client
  IP or one of its free-failure budgets (account, network, site) has less than
  one failure left.
- No lockout: failures against an account never refuse an attempt.
- Prediction: `loginNeedsCaptcha` gives the next attempt's CAPTCHA answer.
- Give-backs: a right password gives back every reserved failure and the
  attempt; a CAPTCHA stop gives back the reserved failures and keeps the
  attempt spent; a wrong password gives back nothing.
- Network grouping: two addresses are one network exactly when they are the
  same IPv4 address, or IPv6 addresses in the same /64.

How the oracle knows. The model keeps the four budgets as exact integers
(tokens times seconds-per-token), so the boundary "exactly ten minutes later"
is exact in the model, whatever floating point does in production. The
histories are sequences of sign-in attempts (account spelling, client IP,
right or wrong password, CAPTCHA solved or not) and waits, on a virtual clock.
The driver plays the sign-in procedure's protocol from `auth.ts`: peek, gate,
then release on a CAPTCHA stop or a right password, against the real in-memory
bucket store. Address histories compare pairs of addresses.

Limits: the budgets are the in-memory store's, not the Valkey script's (it
reads Valkey's own clock). Concurrent attempts are not interleaved.
*/
import { createMemoryTokenBucketStore } from '@letschurch/util/rate-limit';
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
} from '@tanstack/oracles';
import fc from 'fast-check';

import {
  clientNetwork,
  gateLoginAttempt,
  loginNeedsCaptcha,
  releaseLoginReservation,
} from './login-throttle';

// ===========================================================================
// Sign-in histories
// ===========================================================================

// Spellings of three accounts: the first three are one account.
const IDENTIFIERS = [
  'alice',
  ' Alice ',
  'ALICE',
  'bob',
  'carol',
  'dave',
] as const;
// Client IPs and the network each one is, written by hand from the IP rules,
// not computed with production's clientNetwork.
const IPS = [
  ['192.0.2.1', 'v4-a'],
  ['::ffff:192.0.2.1', 'v4-a'],
  ['192.0.2.2', 'v4-b'],
  ['2001:db8:0:1::5', 'v6-1'],
  ['2001:db8:0:1:ffff::9', 'v6-1'],
  ['2001:db8:0:2::5', 'v6-2'],
  [null, null],
] as const;
const WAITS = [1, 6, 20, 59, 300, 599, 600, 3600] as const;

type Attempt = {
  kind: 'attempt';
  identifier: number; // index into IDENTIFIERS
  ip: number; // index into IPS
  password: 'right' | 'wrong';
  captchaSolved: boolean;
};
type Wait = { kind: 'wait'; seconds: number };
type Step = Attempt | Wait;
type SignIns = { steps: Array<Step> };

const attempt = fc.record({
  kind: fc.constant('attempt' as const),
  identifier: fc.nat({ max: IDENTIFIERS.length - 1 }),
  ip: fc.nat({ max: IPS.length - 1 }),
  password: fc.constantFrom('right' as const, 'wrong' as const),
  captchaSolved: fc.boolean(),
});
const wait = fc.record({
  kind: fc.constant('wait' as const),
  seconds: fc.constantFrom(...WAITS),
});
const signIns: fc.Arbitrary<SignIns> = fc.record({
  steps: fc.array(
    fc.oneof({ weight: 4, arbitrary: attempt }, { weight: 1, arbitrary: wait }),
    { maxLength: 240 },
  ),
});

// --- Model -----------------------------------------------------------------

// A budget in exact units: `units` is tokens × secondsPerToken, so one second
// refills exactly one unit and one token is `secondsPerToken` units.
type Shape = { capacity: number; secondsPerToken: number };
const NETWORK_ATTEMPTS: Shape = { capacity: 30, secondsPerToken: 20 };
const FREE_FAILURES: Shape = { capacity: 3, secondsPerToken: 600 };
const SITE_FAILURES: Shape = { capacity: 100, secondsPerToken: 6 };

type Decision = {
  peek: boolean;
  allowed: boolean;
  captchaRequired: boolean | null;
  peekCharges?: Array<unknown>;
};
type SignInExpected = { decisions: Array<Decision>; states: Set<string> };

function signInModel(plan: SignIns): SignInExpected {
  const budgets = new Map<string, { units: number; at: number }>();
  let now = 0;
  // A budget's balance now, refilled from its last touch and capped.
  const balance = (key: string, shape: Shape) => {
    const b = budgets.get(key);
    const full = shape.capacity * shape.secondsPerToken;
    return b ? Math.min(full, b.units + (now - b.at)) : full;
  };
  const add = (key: string, shape: Shape, tokens: number) => {
    const full = shape.capacity * shape.secondsPerToken;
    budgets.set(key, {
      units: Math.min(
        full,
        balance(key, shape) + tokens * shape.secondsPerToken,
      ),
      at: now,
    });
  };
  const hasOne = (key: string, shape: Shape) =>
    balance(key, shape) >= shape.secondsPerToken;

  const decisions: Array<Decision> = [];
  const states = new Set<string>();
  for (const step of plan.steps) {
    if (step.kind === 'wait') {
      now += step.seconds;
      continue;
    }
    const account = IDENTIFIERS[step.identifier]!.trim().toLowerCase();
    const network = IPS[step.ip]![1];
    const free: Array<[string, Shape, string]> = [
      [`account:${account}`, FREE_FAILURES, 'account'],
      ['site', SITE_FAILURES, 'site'],
      ...(network
        ? [
            [`network:${network}`, FREE_FAILURES, 'network'] as [
              string,
              Shape,
              string,
            ],
          ]
        : []),
    ];
    const peek = network === null || free.some(([k, s]) => !hasOne(k, s));

    // The attempt budget, only for an attempt with a network.
    if (network !== null) {
      if (!hasOne(`attempts:${network}`, NETWORK_ATTEMPTS)) {
        decisions.push({ peek, allowed: false, captchaRequired: null });
        states.add('refused: network attempts used up');
        continue;
      }
      add(`attempts:${network}`, NETWORK_ATTEMPTS, -1);
    }
    let captchaRequired = network === null;
    const reserved: Array<[string, Shape]> = [];
    for (const [k, s, name] of free) {
      if (hasOne(k, s)) {
        add(k, s, -1);
        reserved.push([k, s]);
      } else {
        captchaRequired = true;
        states.add(`captcha: ${name} failures used up`);
      }
    }
    if (network === null) states.add('captcha: no client IP');
    decisions.push({ peek, allowed: true, captchaRequired });

    if (captchaRequired && !step.captchaSolved) {
      for (const [k, s] of reserved) add(k, s, 1);
      states.add('released: CAPTCHA stop');
    } else if (step.password === 'right') {
      for (const [k, s] of reserved) add(k, s, 1);
      if (network !== null) add(`attempts:${network}`, NETWORK_ATTEMPTS, 1);
      states.add('released: right password');
    }
  }
  return { decisions, states };
}

// --- Driver ----------------------------------------------------------------

async function signInDriver(
  plan: SignIns,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const store = createMemoryTokenBucketStore();
  let nowMs = 1_000_000_000;
  // What loginNeedsCaptcha charges: it promises to spend nothing.
  let peekCharges: Array<unknown> | null = null;
  const consume = async (options: Parameters<typeof store.consume>[0]) => {
    peekCharges?.push(options.cost);
    return store.consume(options, nowMs);
  };
  let n = 0;
  // A production error is an observation too: it ends the history at the
  // attempt that threw, and every check compares it like a wrong decision.
  try {
    for (const step of plan.steps) {
      if (step.kind === 'wait') {
        nowMs += step.seconds * 1000;
        continue;
      }
      const identifier = IDENTIFIERS[step.identifier]!;
      const ip = IPS[step.ip]![0];
      peekCharges = [];
      const peek = await loginNeedsCaptcha(identifier, ip, consume);
      const charged = peekCharges;
      peekCharges = null;
      const gate = await gateLoginAttempt(identifier, ip, consume);
      observe(`attempt ${n++}`, {
        peek,
        peekCharges: charged,
        allowed: gate.allowed,
        captchaRequired: gate.allowed ? gate.captchaRequired : null,
      });
      if (!gate.allowed) continue;
      // The sign-in procedure's protocol (trpc/procedures/auth.ts, login).
      if (gate.captchaRequired && !step.captchaSolved) {
        await releaseLoginReservation(gate.reservation, { consume });
      } else if (step.password === 'right') {
        await releaseLoginReservation(gate.reservation, {
          passwordCorrect: true,
          consume,
        });
      }
    }
  } catch (error) {
    observe(`attempt ${n}`, {
      threw:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    });
  }
}

const decisionsOf = (trace: ReadonlyArray<Observation>) =>
  trace
    .filter((o) => o.checkpoint.startsWith('attempt '))
    .map((o) => o.value as Decision);

// --- Constructed histories --------------------------------------------------

const tries = (n: number, at: (i: number) => Partial<Attempt>): Array<Step> =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'attempt' as const,
    identifier: 3,
    ip: 0,
    password: 'wrong' as const,
    captchaSolved: true,
    ...at(i),
  }));
// Keep the generated steps after the construction, so the random campaign
// still varies what follows each boundary.
const after = (g: SignIns) => g.steps.slice(0, 40);

const SIGN_IN_STATES = [
  'refused: network attempts used up',
  'captcha: account failures used up',
  'captcha: network failures used up',
  'captcha: site failures used up',
  'captcha: no client IP',
  'released: right password',
  'released: CAPTCHA stop',
] as const;

const signInHistories = {
  arbitrary: signIns,
  states: [...SIGN_IN_STATES],
  runs: 60,
  fixedSeeds: [20261221],
  bases: 2,
  constructed: [
    {
      name: 'network spends its 30 attempts',
      enters: [
        'refused: network attempts used up',
        'captcha: network failures used up',
      ],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(31, (i) => ({ identifier: 3 + (i % 3) })),
          ...after(g),
        ],
      }),
    },
    {
      name: 'account guessed from two networks',
      enters: ['captcha: account failures used up'],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(3, (i) => ({ identifier: i, ip: i === 0 ? 0 : 3 })),
          ...tries(1, () => ({ identifier: 1, ip: 5 })),
          ...after(g),
        ],
      }),
    },
    {
      name: 'site-wide failure spike',
      enters: ['captcha: site failures used up'],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(101, (i) => ({
            identifier: 3 + (i % 3),
            ip: [0, 2, 3, 5][i % 4]!,
            password: 'wrong',
          })),
          ...after(g),
        ],
      }),
    },
    {
      name: 'no client IP',
      enters: ['captcha: no client IP', 'released: CAPTCHA stop'],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(1, () => ({ ip: 6, captchaSolved: false })),
          ...after(g),
        ],
      }),
    },
    {
      name: 'right passwords from a busy network',
      enters: ['released: right password'],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(31, (i) => ({ identifier: 3 + (i % 3), password: 'right' })),
          ...after(g),
        ],
      }),
    },
    {
      name: 'CAPTCHA stops spend attempts',
      enters: [
        'released: CAPTCHA stop',
        'refused: network attempts used up',
        'captcha: network failures used up',
      ],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(3, (i) => ({ identifier: 3 + i })),
          ...tries(28, () => ({ captchaSolved: false, password: 'right' })),
          ...after(g),
        ],
      }),
    },
    {
      name: 'right password after failures, then refill',
      enters: ['released: right password', 'captcha: account failures used up'],
      build: (g: SignIns): SignIns => ({
        steps: [
          ...tries(3, () => ({ identifier: 0 })),
          ...tries(1, () => ({ identifier: 2, password: 'right' })),
          { kind: 'wait', seconds: 600 },
          ...tries(1, () => ({ identifier: 1 })),
          ...after(g),
        ],
      }),
    },
  ],
};

const signInReached = (
  _plan: SignIns,
  _trace: ReadonlyArray<Observation>,
  expected: SignInExpected,
) => expected.states;

// The calibration's corruption: flip one field of the first attempt.
const flipFirst =
  (field: keyof Decision) => (trace: ReadonlyArray<Observation>) => {
    const i = trace.findIndex((o) => o.checkpoint.startsWith('attempt '));
    if (i < 0) return undefined;
    const v = trace[i]!.value as Decision;
    return trace.map((o, j) =>
      j === i
        ? {
            ...o,
            value: {
              ...v,
              [field]:
                field === 'captchaRequired' && v[field] === null
                  ? true
                  : !v[field],
            },
          }
        : o,
    );
  };

// --- Laws ------------------------------------------------------------------

oracleProperty({
  id: 'login network attempts',
  law: {
    statement:
      "For every sign-in history, an attempt is refused exactly when its network's attempt budget (30, one back every 20 seconds, refunded by a right password) has less than one attempt left; an attempt without a client IP is never refused.",
    authority:
      'login-throttle.ts header ("every attempt spends from a per-network bucket, and gets it back if the password was right") and NETWORK_ATTEMPTS.',
    limits: 'Sequential attempts only; no interleaving of concurrent attempts.',
  },
  owns: [
    'src/util/login-throttle.ts#gateLoginAttempt',
    'src/util/login-throttle.ts#releaseLoginReservation',
  ],
  histories: signInHistories,
  reached: signInReached,
  model: signInModel,
  driver: signInDriver,
  check: (_plan, trace, expected) =>
    differs(
      'attempts',
      'network attempts',
      decisionsOf(trace).map((d) => d.allowed),
      expected.decisions.map((d) => d.allowed),
    ) ?? pass,
  calibrations: [
    {
      name: 'a refusal turned into an allow',
      law: 'network attempts',
      history: { constructed: 'network spends its 30 attempts' },
      corrupt: flipFirst('allowed'),
    },
  ],
});

oracleProperty({
  id: 'login captcha',
  law: {
    statement:
      'For every sign-in history, an allowed attempt needs a CAPTCHA exactly when it has no client IP, or its account (identifier trimmed and lowercased), its network, or the site has less than one free failure left (3, 3 and 100; one back every 10 minutes, 10 minutes and 6 seconds).',
    authority:
      'login-throttle.ts header (layer 2) and the gateLoginAttempt JSDoc; FREE_FAILURES, SITE_FAILURES.',
    limits: 'Sequential attempts only.',
  },
  owns: [
    'src/util/login-throttle.ts#gateLoginAttempt',
    'src/util/login-throttle.ts#releaseLoginReservation',
  ],
  histories: signInHistories,
  reached: signInReached,
  model: signInModel,
  driver: signInDriver,
  check: (_plan, trace, expected) =>
    differs(
      'attempts',
      'captcha',
      decisionsOf(trace).map((d) => d.captchaRequired),
      expected.decisions.map((d) => d.captchaRequired),
    ) ?? pass,
  calibrations: [
    {
      name: 'a CAPTCHA skipped',
      law: 'captcha',
      history: { constructed: 'no client IP' },
      corrupt: flipFirst('captchaRequired'),
    },
  ],
});

oracleProperty({
  id: 'login no lockout',
  law: {
    statement:
      "For every sign-in history, failures against an account never refuse an attempt: a refusal happens only when the attempt's network budget is used up.",
    authority:
      'login-throttle.ts header: "There is deliberately no hard per-account cap … failures only bring a CAPTCHA".',
    limits: 'Sequential attempts only.',
  },
  owns: ['src/util/login-throttle.ts#gateLoginAttempt'],
  histories: signInHistories,
  reached: signInReached,
  model: signInModel,
  driver: signInDriver,
  check: (_plan, trace, expected) => {
    const actual = decisionsOf(trace);
    // Each refusal must be one the network budget explains.
    const unexplained = actual.map(
      (d, i) => !d.allowed && expected.decisions[i]?.allowed !== false,
    );
    return (
      differs(
        'attempts',
        'no lockout',
        unexplained,
        actual.map(() => false),
        'an attempt was refused while its network still had attempts',
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: 'an account locked out',
      law: 'no lockout',
      history: { constructed: 'account guessed from two networks' },
      corrupt: flipFirst('allowed'),
    },
  ],
});

oracleProperty({
  id: 'login captcha prediction',
  law: {
    statement:
      'For every sign-in history, loginNeedsCaptcha(id, ip) returns the CAPTCHA answer that the next gateLoginAttempt(id, ip) gives when it is allowed.',
    authority:
      'loginNeedsCaptcha JSDoc: "Whether the next sign-in for this identifier from this IP will need a CAPTCHA, without spending anything."',
    limits:
      'Peek and gate run at the same instant; a wait between them is outside the promise.',
  },
  owns: ['src/util/login-throttle.ts#loginNeedsCaptcha'],
  histories: signInHistories,
  reached: signInReached,
  model: signInModel,
  driver: signInDriver,
  check: (_plan, trace, expected) =>
    differs(
      'attempts',
      'captcha prediction',
      decisionsOf(trace).map((d) => d.peek),
      expected.decisions.map((d) => d.peek),
    ) ??
    differs(
      'attempts',
      'captcha prediction',
      decisionsOf(trace)
        .filter((d) => d.allowed)
        .map((d) => d.peek),
      decisionsOf(trace)
        .filter((d) => d.allowed)
        .map((d) => d.captchaRequired),
      'the prediction disagreed with the gate',
    ) ??
    // "Without spending anything": every charge a prediction makes costs 0.
    differs(
      'attempts',
      'captcha prediction',
      decisionsOf(trace)
        .flatMap((d) => d.peekCharges ?? [])
        .filter((c) => c !== 0),
      [],
      'a prediction charged a budget',
    ) ??
    pass,
  calibrations: [
    {
      name: 'a wrong prediction',
      law: 'captcha prediction',
      history: { constructed: 'no client IP' },
      corrupt: flipFirst('peek'),
    },
  ],
});

oracleProperty({
  id: 'login give-backs',
  law: {
    statement:
      'For every sign-in history, a right password gives back every failure it reserved and its attempt, a CAPTCHA stop gives back the reserved failures and keeps the attempt spent, and a wrong password gives back nothing: every later decision is the one those budgets give.',
    authority:
      'releaseLoginReservation JSDoc and login-throttle.ts header ("Each attempt reserves its failure before the password is checked, and a successful sign-in gives the reservation back").',
    limits:
      'Judged through later decisions; the budgets are not read directly.',
  },
  owns: ['src/util/login-throttle.ts#releaseLoginReservation'],
  histories: signInHistories,
  reached: signInReached,
  model: signInModel,
  driver: signInDriver,
  check: (plan, trace, expected) => {
    // Decisions that follow a give-back: the attempt after a right password
    // or a CAPTCHA stop, in history order.
    const attempts = plan.steps.filter(
      (s): s is Attempt => s.kind === 'attempt',
    );
    const follows = (i: number) => {
      const prev = expected.decisions[i - 1];
      const step = attempts[i - 1];
      return (
        i > 0 &&
        prev?.allowed === true &&
        step !== undefined &&
        (step.password === 'right' ||
          (prev.captchaRequired === true && !step.captchaSolved))
      );
    };
    const pick = (ds: ReadonlyArray<Decision>) =>
      ds
        .filter((_, i) => follows(i))
        .map(({ peek, allowed, captchaRequired }) => ({
          peek,
          allowed,
          captchaRequired,
        }));
    return (
      differs(
        'attempts',
        'give-backs',
        pick(decisionsOf(trace)),
        pick(expected.decisions),
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: 'a right password not refunded',
      law: 'give-backs',
      history: { constructed: 'right password after failures, then refill' },
      corrupt: (trace) => {
        // The attempt after the right password (attempt 4) sees a CAPTCHA.
        return trace.map((o) =>
          o.checkpoint === 'attempt 4'
            ? {
                ...o,
                value: {
                  ...(o.value as Decision),
                  captchaRequired: !(o.value as Decision).captchaRequired,
                },
              }
            : o,
        );
      },
    },
  ],
});

// ===========================================================================
// Network grouping
// ===========================================================================

// An address written several ways. The model reads the 128 bits with the
// platform URL parser (WHATWG), never with production's clientNetwork.

const hex4 = fc.integer({ min: 0, max: 0xffff });
const groups8 = fc.array(hex4, { minLength: 8, maxLength: 8 });
const v4 = fc.array(fc.integer({ min: 0, max: 255 }), {
  minLength: 4,
  maxLength: 4,
});

// Writings of 8 groups: full, `::`-compressed at the longest zero run, or
// with the last 32 bits as a dotted IPv4 tail; any of them upper-cased.
const writeV6 = (g: ReadonlyArray<number>, form: number) => {
  const h = g.map((x) => x.toString(16));
  const dotted = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  const compress = (parts: Array<string>) => {
    // Longest run of '0' groups, length ≥ 2.
    let best = [-1, 0];
    for (let i = 0; i < parts.length;) {
      let j = i;
      while (j < parts.length && parts[j] === '0') j++;
      if (j - i > best[1]!) best = [i, j - i];
      i = j === i ? i + 1 : j;
    }
    if (best[1]! < 2) return parts.join(':');
    return `${parts.slice(0, best[0]).join(':')}::${parts.slice(best[0]! + best[1]!).join(':')}`;
  };
  switch (form % 4) {
    case 0:
      return h.join(':');
    case 1:
      return compress(h);
    case 2:
      return compress([...h.slice(0, 6), 'X']).replace('X', dotted);
    default:
      return compress(h).toUpperCase();
  }
};

const address = fc.oneof(
  fc.record({
    kind: fc.constant('v6' as const),
    groups: groups8,
    // form % 4 is the writing (writeV6); form >> 2 picks a zone id.
    form: fc.nat({ max: 11 }),
  }),
  fc.record({
    kind: fc.constant('v4' as const),
    octets: v4,
    // 0 plain, 1 mapped dotted, 2 mapped hex, 3 and 4: 1 and 2 with a zone id.
    form: fc.nat({ max: 4 }),
  }),
);
type Address = typeof address extends fc.Arbitrary<infer T> ? T : never;

// Zone ids (RFC 4007 §11): `isIP` accepts any text after `%`, colons too.
const ZONES = ['', '%a::b', '%a:b:c:d:e:f:1:2'] as const;
const write = (x: Address) => {
  if (x.kind === 'v6')
    return writeV6(x.groups, x.form % 4) + ZONES[x.form >> 2];
  const [a, b, c, d] = x.octets;
  // IPv4 itself, IPv4-mapped dotted, or IPv4-mapped in hex.
  if (x.form === 0) return `${a}.${b}.${c}.${d}`;
  if (x.form === 1) return `::ffff:${a}.${b}.${c}.${d}`;
  if (x.form === 3) return `::ffff:${a}.${b}.${c}.${d}%eth0`;
  const hex = `::ffff:${((a! << 8) | b!).toString(16)}:${((c! << 8) | d!).toString(16)}`;
  return x.form === 4 ? `${hex}%a::b` : hex;
};

// Two addresses. Independent pairs are almost always different networks, so
// constructed histories derive the near pairs from a generated one: the same
// /64 (or IPv4) in another writing and with another host, or the next /64.
type AddressPair = { a: Address; b: Address };
const pairs: fc.Arbitrary<AddressPair> = fc.record({ a: address, b: address });

const asV6 = (x: Address): Extract<Address, { kind: 'v6' }> =>
  x.kind === 'v6'
    ? x
    : {
        kind: 'v6',
        groups: [
          0x2001,
          0xdb8,
          x.octets[0]!,
          x.octets[1]!,
          x.octets[2]!,
          x.octets[3]!,
          0,
          1,
        ],
        form: x.form,
      };
const asV4 = (x: Address): Extract<Address, { kind: 'v4' }> =>
  x.kind === 'v4'
    ? x
    : { kind: 'v4', octets: x.groups.slice(0, 4).map((g) => g & 255), form: 0 };

// The network: the IPv4 address (also for ::ffff:a.b.c.d in any writing), or
// the first 64 bits of an IPv6 address.
function networkOf(written: string): string {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(written)) return `v4 ${written}`;
  // A zone id names the local interface, not part of the address.
  const ip = written.split('%')[0]!;
  const host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [head, tail = ''] = host.split('::');
  const l = head ? head.split(':') : [];
  const r = host.includes('::') && tail ? tail.split(':') : [];
  const g = [
    ...l,
    ...Array<string>(8 - l.length - r.length).fill('0'),
    ...r,
  ].map((x) => parseInt(x, 16));
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)
    return `v4 ${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  return `v6 ${g.slice(0, 4).join(':')}`;
}

const sameNetworkState = (p: AddressPair) =>
  networkOf(write(p.a)) === networkOf(write(p.b))
    ? 'same network'
    : 'different networks';

oracleProperty({
  id: 'login network grouping',
  law: {
    statement:
      'For every two client IP addresses, clientNetwork gives them the same network exactly when they are the same IPv4 address (IPv4-mapped IPv6 included, in dotted or hex writing) or IPv6 addresses in the same /64, whatever their writing (case, :: compression, dotted tail, zone id).',
    authority:
      'clientNetwork JSDoc: "an IPv4 address itself (IPv4-mapped IPv6 included), or an IPv6 address\'s /64". Decision by Ken Powers (GitHub knpwrs), 2026-12-21: dotted and hex-mapped writings are parsed, not rejected.',
    limits:
      'Valid addresses only (getClientIpAddress passes only what isIP accepts). A zone id is not part of the address (RFC 4007 §11); three zone writings are generated.',
  },
  owns: ['src/util/login-throttle.ts#clientNetwork'],
  histories: {
    arbitrary: pairs,
    states: ['same network', 'different networks'],
    runs: 400,
    fixedSeeds: [20261221],
    constructed: [
      {
        name: 'same /64, other writing and host',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const a = asV6(g.a);
          return {
            a,
            b: {
              kind: 'v6',
              groups: [...a.groups.slice(0, 7), (a.groups[7]! + 1) & 0xffff],
              form: (a.form + 1) % 4,
            },
          };
        },
      },
      {
        name: 'zone ids, colons included',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const a = asV6(g.a);
          return {
            a: { ...a, form: 8 + (a.form % 4) },
            b: { ...a, form: 4 + ((a.form + 1) % 4) },
          };
        },
      },
      {
        name: 'mapped IPv4 with a zone id',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const b = asV4(g.b);
          return { a: { ...b, form: 4 }, b: { ...b, form: 0 } };
        },
      },
      {
        name: 'same /64, dotted tail',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const a = asV6(g.a);
          return {
            a: {
              ...a,
              groups: [...a.groups.slice(0, 4), 0, 0, ...a.groups.slice(6)],
              form: 2,
            },
            b: { ...a, form: 1 },
          };
        },
      },
      {
        name: 'mapped IPv4, hex and dotted',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const a = asV4(g.a);
          return {
            a: { ...a, form: 2 },
            b: { ...a, form: (a.form % 2) as 0 | 1 },
          };
        },
      },
      {
        name: 'IPv4-compatible is not mapped',
        enters: ['different networks'],
        build: (g: AddressPair): AddressPair => {
          const b = asV4(g.b);
          const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = b.octets;
          return {
            a: {
              kind: 'v6',
              groups: [0, 0, 0, 0, 0, 0, (o0 << 8) | o1, (o2 << 8) | o3],
              form: 0,
            },
            b: { ...b, form: 0 },
          };
        },
      },
      {
        name: 'zero run inside the /64',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const a = asV6(g.a);
          const groups = [
            a.groups[0]! || 1,
            0,
            0,
            ...a.groups.slice(3).map((x) => x || 1),
          ];
          return {
            a: { kind: 'v6', groups, form: 1 },
            b: {
              kind: 'v6',
              groups: [...groups.slice(0, 7), (groups[7]! + 1) & 0xffff],
              form: 0,
            },
          };
        },
      },
      {
        name: 'neighbouring /64s',
        enters: ['different networks'],
        build: (g: AddressPair): AddressPair => {
          const a = asV6(g.a);
          return {
            a,
            b: {
              ...a,
              groups: [
                ...a.groups.slice(0, 3),
                (a.groups[3]! + 1) & 0xffff,
                ...a.groups.slice(4),
              ],
            },
          };
        },
      },
    ],
    fixed: [
      // The probe's smallest case: '::5:1:34:87.50.5.2' is in 0:0:0:5::/64.
      {
        name: 'probe: ::5:1:34:87.50.5.2',
        history: {
          a: {
            kind: 'v6',
            groups: [0, 0, 0, 5, 1, 0x34, (87 << 8) | 50, (5 << 8) | 2],
            form: 2,
          },
          b: { kind: 'v6', groups: [0, 0, 0, 5, 0, 0, 0, 1], form: 0 },
        } satisfies AddressPair,
      },
    ],
  },
  reached: (plan) => [sameNetworkState(plan)],
  model: (plan) => networkOf(write(plan.a)) === networkOf(write(plan.b)),
  driver: (plan, observe) => {
    observe('addresses', [write(plan.a), write(plan.b)]);
    try {
      observe(
        'same network',
        clientNetwork(write(plan.a)) === clientNetwork(write(plan.b)),
      );
    } catch (error) {
      observe('same network', {
        threw:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      });
    }
  },
  check: (_plan, trace, expected) =>
    differs(
      'same network',
      'network grouping',
      trace.find((o) => o.checkpoint === 'same network')?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: 'two /64s merged',
      law: 'network grouping',
      history: { constructed: 'neighbouring /64s' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'same network' ? { ...o, value: true } : o,
        ),
    },
  ],
});

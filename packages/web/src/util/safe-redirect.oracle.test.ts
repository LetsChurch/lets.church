/*
This oracle owns the promise that a `?redirect=` value can only send a person
somewhere on lets.church after they sign in. It checks the string that
`safeRedirect` returns, the one that login, two-factor, email sign-in and the
participation page pass to `window.location.assign`. It owns
`src/util/safe-redirect.ts`.

```ts
safeRedirect('/oidc/authorize?x=1') // → '/oidc/authorize?x=1'
safeRedirect('https://evil.example') // → undefined
safeRedirect('/a/..//evil.example') // → undefined
safeRedirect(safeRedirect(x)) // → safeRedirect(x)
isVerifyEmailRedirect('/auth/verify?token=t') // → true
```

`'/a/..//evil.example'` starts with one slash and resolves on lets.church, to
the path `//evil.example`. Returning that path is not returning "a path":
`location.assign('//evil.example')` reads it as a protocol-relative URL and
leaves the site. The input was safe to resolve, but the output is not safe to
hand back.

Three things decide the answer. The input must start with `/`. The browser's
resolution of it against the site (the WHATWG URL parser, which also turns
`\` into `/` and drops tabs and newlines) must stay on the site. And the
resolved path must not start with `//`, because the result is reused as a
relative reference.

The laws:

- Stays on site: for every string, the result is `undefined`, or a string
  that resolves on whatever http(s) origin it is used against
  (docs/security.md §7: "return a path, never an absolute URL").
- Same destination: for every accepted input, the result resolves to the same
  path, query and fragment as the input (the JSDoc's "normalized
  `pathname + search + hash`").
- Accepts internal paths: the result is defined exactly when the three
  conditions above hold (JSDoc: "Only internal absolute paths are allowed").
- Idempotent: feeding the result back in returns it unchanged.
- No throw: no string makes it throw; unsafe input gives `undefined`.
- Verify-email redirects: `isVerifyEmailRedirect` is true exactly when the
  redirect is accepted and its path is `/auth/verify`.

How the oracle knows. The model resolves the input with the platform's URL
parser against a fixed origin and applies the three conditions; it never
calls production. The histories are strings: any string without lone
surrogates, plus short strings over the characters that open-redirect tricks
use (`/`, `\`, `.`, `%`, tab, newline, a lone surrogate). Constructed
histories reach each way of being rejected, the `//` path among them. The
driver records the result, the result fed back in, `isVerifyEmailRedirect`,
and any thrown error. Each check compares one law's observation.

Limits: "stays on site" is checked against three origins, not every http(s)
origin. Callers that use the result (`redirect({ href })`,
`location.assign`) are outside this oracle.
*/
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
} from '@tanstack/oracles';
import fc from 'fast-check';

import { isVerifyEmailRedirect, safeRedirect } from './safe-redirect';

// The site the model resolves against. Any http(s) origin gives the same
// answers; the "stays on site" law checks the result against all of these.
const SITE = 'https://lets.church';
const ORIGINS = [SITE, 'http://localhost:4000', 'https://main.lc.localhost'];

type History = { input: string };

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

// Characters that open-redirect tricks are made of. Strings over them reach
// dot segments, doubled and backslashed separators, percent escapes, and
// tab/newline smuggling far more often than arbitrary text does.
const TRICK_CHARS = [
  '/',
  '/',
  '/',
  '\\',
  '.',
  '.',
  'a',
  'e',
  'v',
  '%',
  '2',
  '5',
  'c',
  'f',
  '\t',
  '\n',
  '?',
  '#',
  '@',
  ':',
  ' ',
  '\uD800',
] as const;

const arbitrary: fc.Arbitrary<History> = fc.record({
  input: fc.oneof(
    {
      weight: 3,
      arbitrary: fc.string({
        unit: fc.constantFrom(...TRICK_CHARS),
        maxLength: 14,
      }),
    },
    { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 32 }) },
  ),
});

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

type Expected = {
  /** The accepted path, or undefined when the input must be rejected. */
  result: string | undefined;
  /** Why the input is rejected, or 'accepted'. Also the history's reach. */
  state: State;
};

type State =
  | 'accepted'
  | 'rejected: no leading slash'
  | 'rejected: unparseable'
  | 'rejected: off site'
  | 'rejected: path starts with //'
  | 'accepted: verify email';

// The three conditions of the law block, in order. The platform URL parser
// is the authority on where a browser resolves a relative reference.
function model(input: string): Expected {
  if (!input.startsWith('/')) {
    return { result: undefined, state: 'rejected: no leading slash' };
  }
  let url: URL;
  try {
    url = new URL(input, SITE);
  } catch {
    return { result: undefined, state: 'rejected: unparseable' };
  }
  if (url.origin !== SITE) {
    return { result: undefined, state: 'rejected: off site' };
  }
  if (url.pathname.startsWith('//')) {
    return { result: undefined, state: 'rejected: path starts with //' };
  }
  return {
    result: `${url.pathname}${url.search}${url.hash}`,
    state:
      url.pathname === '/auth/verify' ? 'accepted: verify email' : 'accepted',
  };
}

// ---------------------------------------------------------------------------
// Driver: the real functions, every result and error recorded as data.
// ---------------------------------------------------------------------------

type Call<T> = { value: T } | { threw: string };

function call<T>(fn: () => T): Call<T> {
  try {
    return { value: fn() };
  } catch (error) {
    return {
      threw:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    };
  }
}

function driver(
  plan: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const result = call(() => safeRedirect(plan.input));
  observe('result', result);
  if ('value' in result && result.value !== undefined) {
    const accepted = result.value;
    observe(
      'again',
      call(() => safeRedirect(accepted)),
    );
  }
  observe(
    'verify',
    call(() => isVerifyEmailRedirect(plan.input)),
  );
}

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((o) => o.checkpoint === checkpoint)?.value as
    | Call<unknown>
    | undefined;

// ---------------------------------------------------------------------------
// Shared history source: constructed histories reach every state.
// ---------------------------------------------------------------------------

// Each construction keeps the generated input's characters where it can, so
// the random campaign still varies around the boundary. `tail` is a short
// path-safe word drawn from the generated input.
const tail = (g: History) => g.input.replace(/[^a-z]/g, '').slice(0, 6) || 'a';

const STATES = [
  'accepted',
  'accepted: verify email',
  'rejected: no leading slash',
  'rejected: unparseable',
  'rejected: off site',
  'rejected: path starts with //',
] as const;

const histories = {
  arbitrary,
  states: [...STATES],
  runs: 300,
  fixedSeeds: [20261221],
  constructed: [
    {
      name: 'internal path',
      enters: ['accepted'],
      build: (g: History): History => ({ input: `/${tail(g)}?x=1#h` }),
    },
    {
      name: 'verify email',
      enters: ['accepted: verify email'],
      build: (g: History): History => ({
        input: `/auth/verify?token=${tail(g)}`,
      }),
    },
    {
      name: 'no leading slash',
      enters: ['rejected: no leading slash'],
      build: (g: History): History => ({ input: `${tail(g)}.example/` }),
    },
    {
      name: 'unparseable host',
      enters: ['rejected: unparseable'],
      build: (g: History): History => ({ input: `//${tail(g)} ${tail(g)}` }),
    },
    {
      name: 'protocol-relative',
      enters: ['rejected: off site'],
      build: (g: History): History => ({ input: `/\\${tail(g)}.example` }),
    },
    {
      name: 'dot segment to //',
      enters: ['rejected: path starts with //'],
      build: (g: History): History => ({
        input: `/${tail(g)}/..//evil.example`,
      }),
    },
    {
      name: 'dot to // with backslash',
      enters: ['rejected: path starts with //'],
      build: (g: History): History => ({ input: `/.\\\\${tail(g)}` }),
    },
  ],
  fixed: [
    {
      name: 'probe: /a/..//evil.example',
      history: { input: '/a/..//evil.example' },
    },
    { name: 'probe: /.//a', history: { input: '/.//a' } },
    { name: 'probe: /..\\/', history: { input: '/..\\/' } },
  ],
};

const reached = (plan: History) => [model(plan.input).state];

// ---------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'safe-redirect stays on site',
  law: {
    statement:
      'For every string, safeRedirect returns undefined, or a string that resolves on the origin it is resolved against, for every http(s) origin.',
    authority:
      'docs/security.md §7 ("Only allow same-origin internal navigation targets … return a path, never an absolute URL"); safe-redirect.ts JSDoc.',
    limits:
      'Checked against three origins (lets.church, a localhost port, a dev host), not every origin.',
  },
  owns: ['src/util/safe-redirect.ts'],
  histories,
  reached,
  model: () => null,
  driver,
  check: (plan, trace) => {
    const result = valueAt(trace, 'result');
    if (!result || !('value' in result) || result.value === undefined)
      return pass;
    const r = result.value as string;
    for (const origin of ORIGINS) {
      let landed: string;
      try {
        landed = new URL(r, origin).origin;
      } catch {
        return violation(
          'result',
          `${JSON.stringify(r)} is not a URL a browser can navigate to from ${origin}`,
          'stays on site',
          { actual: r, expected: 'a same-origin path' },
        );
      }
      if (landed !== origin) {
        return violation(
          'result',
          `${JSON.stringify(plan.input)} → ${JSON.stringify(r)} leaves ${origin} for ${landed}`,
          'stays on site',
          { actual: landed, expected: origin },
        );
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: 'a protocol-relative result',
      law: 'stays on site',
      history: { constructed: 'internal path' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { value: '//evil.example' } }
            : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'safe-redirect same destination',
  law: {
    statement:
      'For every accepted input, the result resolves to the same path, query and fragment as the input does.',
    authority:
      'safe-redirect.ts JSDoc ("Returns the normalized `pathname + search + hash`"); safe-redirect.test.ts allowed paths.',
    limits:
      'An empty fragment (`#`) is the same fragment as none, as URL.hash reports it.',
  },
  owns: ['src/util/safe-redirect.ts'],
  histories,
  reached,
  model: (plan) => model(plan.input),
  driver,
  check: (plan, trace, expected) => {
    const result = valueAt(trace, 'result');
    if (
      !result ||
      !('value' in result) ||
      result.value === undefined ||
      expected.result === undefined
    )
      return pass;
    const at = (s: string) => {
      const u = new URL(s, SITE);
      return { pathname: u.pathname, search: u.search, hash: u.hash };
    };
    let actual: unknown;
    try {
      actual = at(result.value as string);
    } catch {
      actual = { unparseable: result.value };
    }
    return (
      differs('result', 'same destination', actual, at(plan.input)) ?? pass
    );
  },
  calibrations: [
    {
      name: 'the query dropped',
      law: 'same destination',
      history: { constructed: 'internal path' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? {
                ...o,
                value: {
                  value: String((o.value as { value: string }).value).split(
                    '?',
                  )[0],
                },
              }
            : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'safe-redirect accepts internal paths',
  law: {
    statement:
      'For every string, safeRedirect returns a path exactly when the string starts with "/", resolves on the site, and resolves to a path that does not start with "//"; that path is the resolved pathname, query and fragment.',
    authority:
      'safe-redirect.ts JSDoc ("Only internal absolute paths are allowed"); docs/security.md §1 ("Reject what you can\'t positively classify as safe"). Decision by Ken Powers (GitHub knpwrs), 2026-12-21: a path that resolves to "//…" is rejected, not collapsed.',
    limits: 'None beyond the shared grammar.',
  },
  owns: ['src/util/safe-redirect.ts'],
  histories,
  reached,
  model: (plan) => model(plan.input),
  driver,
  check: (_plan, trace, expected) => {
    const result = valueAt(trace, 'result');
    const actual = result && 'value' in result ? result.value : result;
    return (
      differs('result', 'accepts internal paths', actual, expected.result) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'an internal path rejected',
      law: 'accepts internal paths',
      history: { constructed: 'internal path' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result' ? { ...o, value: { value: undefined } } : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'safe-redirect idempotent',
  law: {
    statement:
      'For every accepted input, safeRedirect(safeRedirect(input)) returns the same string.',
    authority:
      'safe-redirect.ts JSDoc: the result is a "normalized" internal path, so it is itself an accepted input that normalizes to itself.',
    limits: 'Only accepted inputs have a result to feed back.',
  },
  owns: ['src/util/safe-redirect.ts'],
  histories,
  reached,
  model: () => null,
  driver,
  check: (_plan, trace) => {
    const result = valueAt(trace, 'result');
    const again = valueAt(trace, 'again');
    if (!result || !('value' in result) || result.value === undefined)
      return pass;
    return (
      differs('again', 'idempotent', again, { value: result.value }) ?? pass
    );
  },
  calibrations: [
    {
      name: 'the second pass rejects',
      law: 'idempotent',
      history: { constructed: 'internal path' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'again' ? { ...o, value: { value: undefined } } : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'safe-redirect no throw',
  law: {
    statement:
      'For every string, safeRedirect and isVerifyEmailRedirect return without throwing.',
    authority:
      'safe-redirect.ts JSDoc: "Returns … or `undefined` if the input is not a safe same-origin path".',
    limits: 'Strings, as the type admits; callers never pass other values.',
  },
  owns: ['src/util/safe-redirect.ts'],
  histories,
  reached,
  model: () => null,
  driver,
  check: (_plan, trace) => {
    for (const o of trace) {
      const v = o.value as Call<unknown>;
      if ('threw' in v)
        return violation(o.checkpoint, `threw ${v.threw}`, 'no throw', {
          actual: v,
          expected: 'a return value',
        });
    }
    return pass;
  },
  calibrations: [
    {
      name: 'a thrown TypeError',
      law: 'no throw',
      history: { constructed: 'unparseable host' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { threw: 'TypeError: Invalid URL' } }
            : o,
        ),
    },
  ],
});

oracleProperty({
  id: 'safe-redirect verify-email redirects',
  law: {
    statement:
      'For every string, isVerifyEmailRedirect is true exactly when safeRedirect accepts it and the accepted path is /auth/verify.',
    authority:
      'safe-redirect.ts JSDoc: "Whether a login redirect returns to an email verification link."',
    limits: 'None beyond the shared grammar.',
  },
  owns: ['src/util/safe-redirect.ts'],
  histories,
  reached,
  model: (plan) => model(plan.input),
  driver,
  check: (_plan, trace, expected) =>
    differs('verify', 'verify-email redirects', valueAt(trace, 'verify'), {
      value: expected.state === 'accepted: verify email',
    }) ?? pass,
  calibrations: [
    {
      name: 'a verify link not recognized',
      law: 'verify-email redirects',
      history: { constructed: 'verify email' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'verify' ? { ...o, value: { value: false } } : o,
        ),
    },
  ],
});

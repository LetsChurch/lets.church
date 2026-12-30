/*
This oracle owns the in-memory token bucket that every rate limit falls back
to when Valkey is unavailable (sign-in, comments, AI quotas, uploads). It
checks what `createMemoryTokenBucketStore().consume` returns for a sequence
of charges on one key. It owns `src/rate-limit.ts#createMemoryTokenBucketStore`.

```ts
consume({ capacity: 2, refillTokensPerSecond: 1 / 6, cost: 1 }) // → allowed, 1 left
consume({ ...same, cost: 2 }) // → refused, retry after 6 s: one more token takes 6 s
consume({ ...same, cost: -1 }) // → allowed: a refund, never above capacity
```

Why does a refund at a full bucket change nothing? Because the bucket's
balance is capped at capacity after every spend and every refund, so a caller
that refunds twice (two concurrent successful sign-ins) cannot bank tokens.

The balance starts at capacity, grows at its rate between charges, and never
goes above capacity. An allowed charge subtracts its cost; a refused one leaves
the balance and reports how long until the cost would fit.

The law: for every sequence of charges on one key, `consume` allows a charge
exactly when the refilled balance covers its cost; an allowed charge leaves
the balance minus the cost, capped at capacity; a refused one leaves the
balance and reports the whole seconds, at least one, until the cost fits.

How the oracle knows. The model counts the balance in exact integer units
(1 unit = 1 / (1000 × seconds per token) of a token, so a millisecond refills
one unit), so boundaries such as "exactly one refill interval later" are exact
in the model. The histories vary capacity, rate, waits and costs (refunds and
zero-cost peeks included), on a virtual clock. The driver calls `consume` with
the clock's time and records every result.

A second law covers the bound: the store holds at most `maxEntries` keys and
forgets the one used least recently, so a forgotten key starts again with a
full bucket. Its histories charge up to four keys through a store of one to
three entries.

Limits: `remainingTokens` is compared within 1e-9 of the exact balance. The
Valkey script in the web app is not driven: it reads Valkey's own clock (its
Retry-After expression was checked by hand in Valkey).
*/
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import fc from 'fast-check';
import { vi } from 'vitest';

import { createMemoryTokenBucketStore } from './rate-limit';

type Charge = { waitMs: number; cost: number };
// `clock`: 'explicit' passes each charge's time to consume; 'system' leaves it
// out, as consumeTokenBucketWithFallback does, and sets the system time.
type BucketPlan = {
  capacity: number;
  secondsPerToken: number;
  clock: 'explicit' | 'system';
  charges: Array<Charge>;
};

const bucketPlans: fc.Arbitrary<BucketPlan> = fc.record({
  capacity: fc.constantFrom(1, 2, 3, 30, 100),
  secondsPerToken: fc.constantFrom(2, 6, 20, 600),
  clock: fc.constantFrom('explicit' as const, 'system' as const),
  charges: fc.array(
    fc.record({
      waitMs: fc.constantFrom(0, 0, 1, 999, 1000, 6000, 20_000, 600_000),
      cost: fc.constantFrom(-1, 0, 1, 1, 1, 2),
    }),
    { maxLength: 40 },
  ),
});

type ChargeResult = {
  allowed: boolean;
  remainingTokens: number;
  retryAfterSeconds: number;
};

// Exact units: 1 unit = 1 / (1000 × secondsPerToken) tokens, so one
// millisecond refills one unit.
function bucketModel(plan: BucketPlan) {
  const per = 1000 * plan.secondsPerToken;
  const full = plan.capacity * per;
  let units = full;
  const results: Array<{
    allowed: boolean;
    remainingUnits: number;
    retryAfterSeconds: number;
  }> = [];
  const states = new Set<string>();
  plan.charges.forEach((c, i) => {
    if (i > 0) units = Math.min(full, units + c.waitMs);
    const cost = c.cost * per;
    if (units >= cost) {
      units = Math.min(full, units - cost);
      results.push({
        allowed: true,
        remainingUnits: units,
        retryAfterSeconds: 0,
      });
      states.add(c.cost < 0 ? 'refund' : 'allowed');
      if (c.cost < 0 && units === full)
        states.add('refund clamped at capacity');
    } else {
      // Whole seconds until the balance covers the cost; at least one.
      results.push({
        allowed: false,
        remainingUnits: units,
        retryAfterSeconds: Math.max(1, Math.ceil((cost - units) / 1000)),
      });
      states.add('refused');
    }
  });
  return { results, states, per };
}

oracleProperty({
  id: 'memory token bucket',
  law: {
    statement:
      'For every sequence of charges on one key, consume allows a charge exactly when the balance (capacity at first, refilled at its rate since the last charge, never above capacity) covers its cost; an allowed charge leaves the balance minus the cost, capped at capacity; a refused one leaves the balance and reports the whole seconds, at least one, until the cost would fit.',
    authority:
      'rate-limit.ts (TokenBucketOptions, createMemoryTokenBucketStore: "Clamp after spend/refund"); rate-limit.test.ts.',
    limits:
      'One key per history; eviction has its own law below. remainingTokens is compared to within 1e-9 of the exact balance.',
  },
  owns: ['src/rate-limit.ts#createMemoryTokenBucketStore'],
  histories: {
    arbitrary: bucketPlans,
    states: ['allowed', 'refused', 'refund', 'refund clamped at capacity'],
    runs: 300,
    fixedSeeds: [20261221],
    constructed: [
      {
        name: 'drain, refuse, refill, refund',
        enters: ['allowed', 'refused', 'refund', 'refund clamped at capacity'],
        build: (g: BucketPlan): BucketPlan => ({
          ...g,
          capacity: 2,
          charges: [
            { waitMs: 0, cost: 1 },
            { waitMs: 0, cost: 2 },
            { waitMs: 1000, cost: -1 },
            { waitMs: 0, cost: -1 },
            ...g.charges.slice(0, 20),
          ],
        }),
      },
    ],
    // One token every 2 s refills over several charges to exactly one token,
    // which summed as floats is 0.9999999999999998: the last charge fits.
    fixed: [
      {
        name: 'refilled to exactly one token, 999 + 1000 + 1 ms',
        history: {
          capacity: 3,
          secondsPerToken: 2,
          clock: 'explicit',
          charges: [
            { waitMs: 0, cost: 1 },
            { waitMs: 999, cost: 1 },
            { waitMs: 1000, cost: 1 },
            { waitMs: 1, cost: 1 },
          ],
        },
      },
      {
        name: 'refilled to exactly one token, 999 + 1 + 1000 ms',
        history: {
          capacity: 3,
          secondsPerToken: 2,
          clock: 'explicit',
          charges: [
            { waitMs: 0, cost: 1 },
            { waitMs: 999, cost: 1 },
            { waitMs: 1, cost: 1 },
            { waitMs: 1000, cost: 1 },
          ],
        },
      },
    ],
  },
  reached: (plan) => bucketModel(plan).states,
  model: bucketModel,
  driver: (plan, observe) => {
    const store = createMemoryTokenBucketStore();
    let now = 5_000_000;
    if (plan.clock === 'system') vi.useFakeTimers({ now, toFake: ['Date'] });
    try {
      plan.charges.forEach((c, i) => {
        if (i > 0) now += c.waitMs;
        const options = {
          key: 'k',
          capacity: plan.capacity,
          refillTokensPerSecond: 1 / plan.secondsPerToken,
          cost: c.cost,
        };
        if (plan.clock === 'system') vi.setSystemTime(now);
        observe(
          `charge ${i}`,
          plan.clock === 'system'
            ? store.consume(options)
            : store.consume(options, now),
        );
      });
    } catch (error) {
      // A production error is an observation; the check rejects it.
      observe(
        'threw',
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      );
    } finally {
      if (plan.clock === 'system') vi.useRealTimers();
    }
  },
  check: (_plan, trace, expected) => {
    const threw = trace.find((o) => o.checkpoint === 'threw');
    if (threw)
      return violation('threw', String(threw.value), 'bucket', {
        actual: threw.value,
        expected: 'no error',
      });
    const actual = trace.map((o) => o.value as ChargeResult);
    return (
      differs(
        'charges',
        'bucket',
        actual.map((r) => [r.allowed, r.retryAfterSeconds]),
        expected.results.map((r) => [r.allowed, r.retryAfterSeconds]),
      ) ??
      differs(
        'charges',
        'bucket',
        actual.map(
          (r, i) =>
            Math.abs(
              r.remainingTokens -
                expected.results[i]!.remainingUnits / expected.per,
            ) < 1e-9,
        ),
        actual.map(() => true),
        'remainingTokens differs from the exact balance',
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: 'a refund that overfills',
      law: 'bucket',
      history: { constructed: 'drain, refuse, refill, refund' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'charge 3'
            ? {
                ...o,
                value: { ...(o.value as ChargeResult), remainingTokens: 3 },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Eviction
// ---------------------------------------------------------------------------

type KeyedCharge = { key: number; waitMs: number; cost: number };
type EvictionPlan = { maxEntries: number; charges: Array<KeyedCharge> };

const evictionPlans: fc.Arbitrary<EvictionPlan> = fc.record({
  maxEntries: fc.constantFrom(1, 2, 3),
  charges: fc.array(
    fc.record({
      key: fc.constantFrom(0, 1, 2, 3),
      waitMs: fc.constantFrom(0, 0, 1000, 6000),
      cost: fc.constantFrom(0, 1, 2),
    }),
    { maxLength: 30 },
  ),
});

// Capacity 2, one token every 6 s, in exact units as above. The store keeps
// the keys used most recently; charging a key it doesn't hold, when full,
// forgets the one used least recently.
const EVICTION_BUCKET = { capacity: 2, secondsPerToken: 6 };
function evictionModel(plan: EvictionPlan) {
  const per = 1000 * EVICTION_BUCKET.secondsPerToken;
  const full = EVICTION_BUCKET.capacity * per;
  const held = new Map<number, { units: number; at: number }>(); // insertion order = least recent first
  const forgotten = new Set<number>();
  const results: Array<[boolean, number]> = [];
  const states = new Set<string>();
  let now = 0;
  for (const c of plan.charges) {
    now += c.waitMs;
    const previous = held.get(c.key);
    held.delete(c.key);
    if (!previous && held.size >= plan.maxEntries) {
      const [oldest] = held.keys();
      held.delete(oldest!);
      forgotten.add(oldest!);
      states.add('a key forgotten');
    }
    if (previous && held.size > 0 && held.size + 1 >= plan.maxEntries)
      states.add('a recent key kept');
    if (!previous && forgotten.has(c.key))
      states.add('a forgotten key back, full');
    const units = previous
      ? Math.min(full, previous.units + (now - previous.at))
      : full;
    const cost = c.cost * per;
    const allowed = units >= cost;
    held.set(c.key, { units: allowed ? units - cost : units, at: now });
    results.push([
      allowed,
      allowed ? 0 : Math.max(1, Math.ceil((cost - units) / 1000)),
    ]);
  }
  return { results, states };
}

oracleProperty({
  id: 'memory token bucket eviction',
  law: {
    statement:
      'For every sequence of charges over several keys, a store of maxEntries holds the maxEntries keys charged most recently: a held key keeps its balance, and charging a key it does not hold, when full, forgets the key charged least recently, which starts again with a full bucket.',
    authority:
      'rate-limit.ts createMemoryTokenBucketStore ("A bounded process-local fallback"; maxEntries). Decision by Ken Powers (GitHub knpwrs), 2026-12-21: specify the bound as least-recently-used eviction, as the store does.',
    limits:
      'One capacity and rate (2 tokens, one every 6 s); the per-key arithmetic is the law above.',
  },
  owns: ['src/rate-limit.ts#createMemoryTokenBucketStore'],
  histories: {
    arbitrary: evictionPlans,
    states: [
      'a key forgotten',
      'a recent key kept',
      'a forgotten key back, full',
    ],
    runs: 200,
    fixedSeeds: [20261221],
    constructed: [
      {
        name: 'a forgotten key comes back full',
        enters: ['a key forgotten', 'a forgotten key back, full'],
        build: (g: EvictionPlan): EvictionPlan => ({
          maxEntries: 1,
          charges: [
            { key: 0, waitMs: 0, cost: 2 },
            { key: 1, waitMs: 0, cost: 1 },
            { key: 0, waitMs: 0, cost: 2 },
            ...g.charges.slice(0, 10),
          ],
        }),
      },
      {
        name: 'recent use keeps a key',
        enters: [
          'a key forgotten',
          'a recent key kept',
          'a forgotten key back, full',
        ],
        build: (g: EvictionPlan): EvictionPlan => ({
          maxEntries: 2,
          charges: [
            { key: 0, waitMs: 0, cost: 2 },
            { key: 1, waitMs: 0, cost: 2 },
            { key: 0, waitMs: 0, cost: 0 },
            { key: 2, waitMs: 0, cost: 1 },
            { key: 0, waitMs: 0, cost: 2 },
            { key: 1, waitMs: 0, cost: 2 },
            ...g.charges.slice(0, 10),
          ],
        }),
      },
    ],
  },
  reached: (plan) => evictionModel(plan).states,
  model: evictionModel,
  driver: (plan, observe) => {
    const store = createMemoryTokenBucketStore(plan.maxEntries);
    let now = 5_000_000;
    try {
      plan.charges.forEach((c, i) => {
        now += c.waitMs;
        const r = store.consume(
          {
            key: `k${c.key}`,
            capacity: EVICTION_BUCKET.capacity,
            refillTokensPerSecond: 1 / EVICTION_BUCKET.secondsPerToken,
            cost: c.cost,
          },
          now,
        );
        observe(`charge ${i}`, [r.allowed, r.retryAfterSeconds]);
      });
    } catch (error) {
      observe(
        'threw',
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      );
    }
  },
  check: (_plan, trace, expected) => {
    const threw = trace.find((o) => o.checkpoint === 'threw');
    if (threw)
      return violation('threw', String(threw.value), 'eviction', {
        actual: threw.value,
        expected: 'no error',
      });
    return (
      differs(
        'charges',
        'eviction',
        trace.map((o) => o.value),
        expected.results,
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: 'a forgotten key remembered',
      law: 'eviction',
      history: { constructed: 'a forgotten key comes back full' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'charge 2' ? { ...o, value: [false, 6] } : o,
        ),
    },
  ],
});

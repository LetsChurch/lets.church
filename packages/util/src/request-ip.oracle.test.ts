/*
This oracle owns how client IP addresses group into networks, the client that
every per-IP limit counts. It checks which pairs of addresses `clientNetwork`
gives the same network. It owns `src/request-ip.ts#clientNetwork`.

```ts
clientNetwork('2001:db8:1:2::9') // → the same network as '2001:db8:1:2::1'
clientNetwork('2001:db8:1:3::1') // → another network
clientNetwork('::ffff:c000:201') // → the same network as '192.0.2.1'
```

Why is an IPv6 client not its address? Because one host usually holds a whole
/64 and could otherwise get a fresh budget from each of its addresses. An IPv4
address stands for itself, in whatever writing it arrives.

The law, from the comment on `clientNetwork`: two addresses are one network
exactly when they are the same IPv4 address, or IPv6 addresses in the same
/64. It is easy to get wrong where the writing hides the bits: a `::` that
starts inside the /64, a dotted IPv4 tail, a zone id with colons in it.

How the oracle knows. The model reads the 128 bits with the platform's URL
parser and compares the pair. The histories write each address several ways,
and derive the near pairs (same /64, next /64, mapped IPv4) from a generated
address.

Limits: valid addresses only, which is all `getClientIpAddress` returns.
*/
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';

import { clientNetwork } from './request-ip';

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
  owns: ['src/request-ip.ts#clientNetwork'],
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
        name: 'mapped IPv4, dotted and plain',
        enters: ['same network'],
        build: (g: AddressPair): AddressPair => {
          const a = asV4(g.a);
          // No zero octets, so a lost pair of octets changes the address.
          const octets = a.octets.map((o) => o || 1);
          return { a: { ...a, octets, form: 1 }, b: { ...a, octets, form: 0 } };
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

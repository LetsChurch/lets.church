import { isIP } from 'node:net';

import type { TokenBucketOptions } from '@/util/cache';
import {
  consumeTokenBucketWithFallback,
  rateLimitIdentifier,
  type TokenBucketConsumer,
} from '@/util/rate-limit';

// Password sign-in is guarded in two layers:
//
// 1. A rate limit, always: every attempt spends from a per-network bucket,
//    and gets it back if the password was right, so many people signing in
//    from one network (a church, a conference) aren't turned away. There is
//    deliberately no hard per-account cap: it can't tell the owner
//    from a guesser before the password is checked, so anyone could keep the
//    owner locked out. Guessing at one account is held back by layer 2.
// 2. A CAPTCHA, only once something looks off: a few failures from this
//    network or against this account, or many failures across the whole site
//    (credential stuffing from rotating addresses). Ordinary sign-ins never
//    see one.
//
// Each attempt reserves its failure *before* the password is checked, and a
// successful sign-in gives the reservation back. Charging only after the
// (slow) check would let a burst of concurrent guesses all see a full budget.
//
// Accounts are keyed by the identifier as typed (normalized), hashed, so the
// limiter reveals nothing about which accounts exist.

const NETWORK_ATTEMPTS = { capacity: 30, refillTokensPerSecond: 1 / 20 };
const FREE_FAILURES = { capacity: 3, refillTokensPerSecond: 1 / 600 };
const SITE_FAILURES = { capacity: 100, refillTokensPerSecond: 1 / 6 };

export const LOGIN_RATE_LIMIT_MESSAGE =
  'Too many sign-in attempts. Wait a few minutes and try again.';

const accountKey = (identifier: string) =>
  rateLimitIdentifier(identifier.trim().toLowerCase());

/**
 * The network a client IP stands for: an IPv4 address itself (IPv4-mapped
 * IPv6 included), or an IPv6 address's /64, which one host usually holds
 * whole and could otherwise rotate through.
 */
export function clientNetwork(clientIp: string): string {
  const ip = clientIp.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1]!;
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [
        ...left,
        ...Array<string>(8 - left.length - right.length).fill('0'),
        ...right,
      ]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

type Shape = Pick<TokenBucketOptions, 'capacity' | 'refillTokensPerSecond'>;
type Bucket = { key: string } & Shape;

const bucket = (name: string, id: string, shape: Shape): Bucket => ({
  key: `login:v2:${name}:${id}`,
  ...shape,
});

function failureBuckets(identifier: string, clientIp: string | null) {
  const account = accountKey(identifier);
  const network = clientIp
    ? rateLimitIdentifier(clientNetwork(clientIp))
    : null;
  return {
    free: [
      bucket('free-failures:account', account, FREE_FAILURES),
      bucket('free-failures:site', 'all', SITE_FAILURES),
      ...(network
        ? [bucket('free-failures:network', network, FREE_FAILURES)]
        : []),
    ],
    network,
  };
}

/**
 * What a gated attempt reserved, to give back if it succeeds: the failure
 * reservations, and the network attempt (only for a right password).
 */
export type LoginReservation = {
  refund: Array<Bucket>;
  attempt: Bucket | null;
};

export type LoginGate =
  | { allowed: false }
  | {
      allowed: true;
      captchaRequired: boolean;
      reservation: LoginReservation;
    };

/**
 * Before checking a password: spends an attempt from the network's bucket,
 * reserves a failure in every failure budget, and says whether this attempt
 * needs a CAPTCHA: when any free-failure budget was already used up, or there
 * is no client IP to tell requests apart.
 */
export async function gateLoginAttempt(
  identifier: string,
  clientIp: string | null,
  consume?: TokenBucketConsumer,
): Promise<LoginGate> {
  const { free, network } = failureBuckets(identifier, clientIp);
  const attempt = network
    ? bucket('attempts', network, NETWORK_ATTEMPTS)
    : null;
  if (attempt) {
    const spent = await consumeTokenBucketWithFallback(
      { ...attempt, cost: 1 },
      consume,
    );
    if (!spent.allowed) return { allowed: false };
  }
  const refund: Array<Bucket> = [];
  let captchaRequired = network === null;
  for (const b of free) {
    const reserved = await consumeTokenBucketWithFallback(
      { ...b, cost: 1 },
      consume,
    );
    if (reserved.allowed) refund.push(b);
    else captchaRequired = true;
  }
  return { allowed: true, captchaRequired, reservation: { refund, attempt } };
}

/**
 * Gives back what an attempt reserved: it stopped before the password was
 * checked (it still needed a CAPTCHA), or the password was right
 * (`passwordCorrect`), which also returns the network attempt. A CAPTCHA stop
 * keeps the attempt spent, so requests without a solved CAPTCHA stay limited.
 */
export async function releaseLoginReservation(
  reservation: LoginReservation,
  {
    passwordCorrect = false,
    consume,
  }: { passwordCorrect?: boolean; consume?: TokenBucketConsumer } = {},
) {
  const buckets = [...reservation.refund];
  if (passwordCorrect && reservation.attempt) buckets.push(reservation.attempt);
  for (const b of buckets) {
    await consumeTokenBucketWithFallback({ ...b, cost: -1 }, consume);
  }
}

/**
 * Whether the next sign-in for this identifier from this IP will need a
 * CAPTCHA, without spending anything. For telling the form to show one.
 */
export async function loginNeedsCaptcha(
  identifier: string,
  clientIp: string | null,
  consume?: TokenBucketConsumer,
): Promise<boolean> {
  const { free, network } = failureBuckets(identifier, clientIp);
  if (!network) return true;
  for (const b of free) {
    const peek = await consumeTokenBucketWithFallback(
      { ...b, cost: 0 },
      consume,
    );
    if (peek.remainingTokens < 1) return true;
  }
  return false;
}

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/util/cache', () => ({ cacheConsumeTokenBucket: async () => null }));

import {
  clientNetwork,
  gateLoginAttempt,
  type LoginGate,
  loginNeedsCaptcha,
  releaseLoginReservation,
} from './login-throttle';
import { createMemoryTokenBucketStore } from './rate-limit';

const store = () => {
  const memory = createMemoryTokenBucketStore();
  return async (options: Parameters<typeof memory.consume>[0]) =>
    memory.consume(options);
};

const captcha = (gate: LoginGate) =>
  gate.allowed ? gate.captchaRequired : 'refused';

describe('login throttle', () => {
  it('needs no CAPTCHA until three failures', async () => {
    const consume = store();
    for (let i = 0; i < 3; i++) {
      // A gated attempt that isn't released counts as a failure.
      expect(
        captcha(await gateLoginAttempt('alice', '203.0.113.1', consume)),
      ).toBe(false);
    }
    expect(await loginNeedsCaptcha('alice', '203.0.113.1', consume)).toBe(true);
    expect(
      captcha(await gateLoginAttempt('alice', '203.0.113.1', consume)),
    ).toBe(true);
  });

  it('counts a burst of concurrent guesses before any is checked', async () => {
    const consume = store();
    const gates = await Promise.all(
      Array.from({ length: 10 }, () =>
        gateLoginAttempt('alice', '203.0.113.1', consume),
      ),
    );
    expect(gates.filter((g) => captcha(g) === false)).toHaveLength(3);
  });

  it('gives a successful sign-in its reservation back', async () => {
    const consume = store();
    for (let i = 0; i < 5; i++) {
      const gate = await gateLoginAttempt('alice', '203.0.113.1', consume);
      expect(captcha(gate)).toBe(false);
      if (gate.allowed)
        await releaseLoginReservation(gate.reservation, {
          passwordCorrect: true,
          consume,
        });
    }
    expect(await loginNeedsCaptcha('alice', '203.0.113.1', consume)).toBe(
      false,
    );
  });

  it('asks for a CAPTCHA on an account under attack from any IP', async () => {
    const consume = store();
    for (let i = 0; i < 3; i++) {
      await gateLoginAttempt('Alice ', `203.0.113.${i}`, consume);
    }
    // A fresh IP, the same account (case and spacing don't matter).
    expect(await loginNeedsCaptcha('alice', '198.51.100.9', consume)).toBe(
      true,
    );
    // Another account from that fresh IP is unaffected.
    expect(await loginNeedsCaptcha('bob', '198.51.100.9', consume)).toBe(false);
  });

  it('asks for a CAPTCHA from a network spraying many accounts', async () => {
    const consume = store();
    for (const name of ['a', 'b', 'c']) {
      await gateLoginAttempt(name, '2001:db8:1:2::10', consume);
    }
    // Another address in the same /64 is the same network.
    expect(await loginNeedsCaptcha('d', '2001:db8:1:2:abcd::99', consume)).toBe(
      true,
    );
    expect(await loginNeedsCaptcha('d', '2001:db8:1:3::10', consume)).toBe(
      false,
    );
  });

  it('asks everyone for a CAPTCHA when failures spike across the site', async () => {
    const consume = store();
    for (let i = 0; i < 100; i++) {
      await gateLoginAttempt(`user${i}`, `10.0.${i >> 8}.${i & 255}`, consume);
    }
    expect(await loginNeedsCaptcha('fresh', '192.0.2.50', consume)).toBe(true);
  });

  it('always asks for a CAPTCHA without a client IP', async () => {
    expect(await loginNeedsCaptcha('alice', null, store())).toBe(true);
    expect(captcha(await gateLoginAttempt('alice', null, store()))).toBe(true);
  });

  it('rate limits attempts per network', async () => {
    const consume = store();
    for (let i = 0; i < 30; i++) {
      expect(
        (await gateLoginAttempt(`u${i}`, '203.0.113.2', consume)).allowed,
      ).toBe(true);
    }
    expect(await gateLoginAttempt('u', '203.0.113.2', consume)).toEqual({
      allowed: false,
    });
  });

  it('lets a whole network sign in when the passwords are right', async () => {
    const consume = store();
    for (let i = 0; i < 100; i++) {
      const gate = await gateLoginAttempt(`m${i}`, '203.0.113.3', consume);
      expect(gate.allowed).toBe(true);
      if (gate.allowed) {
        await releaseLoginReservation(gate.reservation, {
          passwordCorrect: true,
          consume,
        });
      }
    }
  });

  it('keeps the attempt spent when an attempt stops at the CAPTCHA', async () => {
    const consume = store();
    for (let i = 0; i < 30; i++) {
      const gate = await gateLoginAttempt(`c${i}`, '203.0.113.4', consume);
      if (gate.allowed) {
        await releaseLoginReservation(gate.reservation, { consume });
      }
    }
    expect(await gateLoginAttempt('c', '203.0.113.4', consume)).toEqual({
      allowed: false,
    });
  });

  it('never locks an account out: failures only bring a CAPTCHA', async () => {
    const consume = store();
    for (let i = 0; i < 50; i++) {
      await gateLoginAttempt('alice', `198.51.100.${i}`, consume);
    }
    const gate = await gateLoginAttempt('alice', '192.0.2.1', consume);
    expect(gate.allowed && gate.captchaRequired).toBe(true);
  });
});

describe('clientNetwork', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2::10', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:abcd:0:0:99', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
  ])('%s → %s', (ip, network) => {
    expect(clientNetwork(ip)).toBe(network);
  });
});

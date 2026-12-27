import { Context } from '@temporalio/activity';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { whileHeartbeating, withHeartbeat } from './heartbeat';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('whileHeartbeating', () => {
  it('heartbeats until the work settles', async () => {
    vi.useFakeTimers();
    const heartbeat = vi.fn();
    vi.spyOn(Context, 'current').mockReturnValue({
      heartbeat,
      info: { heartbeatTimeoutMs: 4000 },
    } as never);

    let finish!: (v: string) => void;
    const result = whileHeartbeating(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(heartbeat).toHaveBeenCalledTimes(4);

    finish('done');
    await expect(result).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(5000);
    expect(heartbeat).toHaveBeenCalledTimes(4);
  });

  it('stops heartbeating when the work fails', async () => {
    vi.useFakeTimers();
    const heartbeat = vi.fn();
    vi.spyOn(Context, 'current').mockReturnValue({
      heartbeat,
      info: { heartbeatTimeoutMs: 4000 },
    } as never);

    await expect(
      whileHeartbeating(() => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(5000);
    expect(heartbeat).toHaveBeenCalledTimes(1);
  });

  it('records details, including what finished just before a failure', async () => {
    const heartbeat = vi.fn();
    vi.spyOn(Context, 'current').mockReturnValue({
      heartbeat,
      info: { heartbeatTimeoutMs: 4000 },
    } as never);

    const done: string[] = [];
    await expect(
      whileHeartbeating(
        async () => {
          done.push('first');
          throw new Error('boom');
        },
        () => [...done],
      ),
    ).rejects.toThrow('boom');
    expect(heartbeat.mock.calls).toEqual([[[]], [['first']]]);
  });

  it('falls back to a 30s interval without a heartbeat timeout', async () => {
    vi.useFakeTimers();
    const heartbeat = vi.fn();
    vi.spyOn(Context, 'current').mockReturnValue({
      heartbeat,
      info: {},
    } as never);

    let finish!: () => void;
    const result = whileHeartbeating(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await vi.advanceTimersByTimeAsync(29_000);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    finish();
    await result;
  });

  it('just runs the work outside an activity', async () => {
    await expect(whileHeartbeating(async () => 42)).resolves.toBe(42);
  });
});

describe('withHeartbeat', () => {
  it('passes the arguments through and heartbeats while the call runs', async () => {
    vi.useFakeTimers();
    const heartbeat = vi.fn();
    vi.spyOn(Context, 'current').mockReturnValue({
      heartbeat,
      info: { heartbeatTimeoutMs: 4000 },
    } as never);

    let finish!: () => void;
    const activity = withHeartbeat(
      (a: number, b: string) =>
        new Promise<string>((resolve) => (finish = () => resolve(`${a}${b}`))),
    );
    const result = activity(1, 'x');
    await vi.advanceTimersByTimeAsync(2000);
    expect(heartbeat).toHaveBeenCalledTimes(3);

    finish();
    await expect(result).resolves.toBe('1x');
  });

  it('just calls through outside an activity', async () => {
    const activity = withHeartbeat(async (n: number) => n * 2);
    await expect(activity(21)).resolves.toBe(42);
  });
});

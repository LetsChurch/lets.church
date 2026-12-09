import { Context } from '@temporalio/activity';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { whileHeartbeating } from './heartbeat';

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

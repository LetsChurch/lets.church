import { afterEach, expect, test, vi } from 'vitest';

const temporal = vi.hoisted(() => ({ signalSyncListmonkUser: vi.fn() }));
vi.mock('@/temporal', () => temporal);

import { syncListmonkUser } from './listmonk-sync';

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

test('starts the sync for the account', async () => {
  await syncListmonkUser('u');
  expect(temporal.signalSyncListmonkUser).toHaveBeenCalledExactlyOnceWith('u');
});

test('never fails the change it follows', async () => {
  temporal.signalSyncListmonkUser.mockRejectedValue(new Error('down'));
  await expect(syncListmonkUser('u')).resolves.toBeUndefined();
});

test('does not wait for an unreachable Temporal', async () => {
  vi.useFakeTimers();
  temporal.signalSyncListmonkUser.mockReturnValue(new Promise(() => {}));
  const done = syncListmonkUser('u');
  await vi.advanceTimersByTimeAsync(5000);
  await expect(done).resolves.toBeUndefined();
});

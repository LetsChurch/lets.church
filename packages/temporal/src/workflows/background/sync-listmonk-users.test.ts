import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  syncListmonkUser: vi.fn(),
  reconcileListmonkUsers: vi.fn(),
}));
const workflow = vi.hoisted(() => ({ signal: () => {} }));
vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () => mocks,
  setHandler: (_signal: unknown, handler: () => void) => {
    workflow.signal = handler;
  },
}));

import { syncListmonkUserWorkflow } from './sync-listmonk-users';

beforeEach(() => vi.resetAllMocks());

test('syncs once when nothing changes meanwhile', async () => {
  await syncListmonkUserWorkflow('u');
  expect(mocks.syncListmonkUser.mock.calls).toEqual([['u']]);
});

test('syncs again after a change that arrives during a run', async () => {
  mocks.syncListmonkUser.mockImplementationOnce(async () => workflow.signal());
  await syncListmonkUserWorkflow('u');
  expect(mocks.syncListmonkUser).toHaveBeenCalledTimes(2);
});

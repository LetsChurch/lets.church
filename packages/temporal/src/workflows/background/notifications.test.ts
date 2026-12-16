import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  announceNewUploads: vi.fn(),
  deliverNotificationEmails: vi.fn(),
  deliverNotificationPushes: vi.fn(),
  pruneNotifications: vi.fn(),
}));

vi.mock('@temporalio/workflow', () => ({
  isCancellation: () => false,
  log: { error: vi.fn() },
  proxyActivities: () => mocks,
}));

import { processNotificationsWorkflow } from './notifications';

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(mocks))
    mock.mockReset().mockResolvedValue(0);
});
afterEach(() => {
  vi.useRealTimers();
});

test('goes again until a step has nothing left', async () => {
  mocks.deliverNotificationEmails.mockResolvedValueOnce(50);
  await processNotificationsWorkflow();
  expect(mocks.deliverNotificationEmails).toHaveBeenCalledTimes(2);
  expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(1);
});

test('one step failing leaves the others running', async () => {
  mocks.announceNewUploads.mockRejectedValue(new Error('down'));
  mocks.deliverNotificationPushes.mockRejectedValue(new Error('down'));
  await processNotificationsWorkflow();
  expect(mocks.deliverNotificationEmails).toHaveBeenCalledTimes(1);
});

test('a slow push service does not hold up the next run', async () => {
  mocks.deliverNotificationPushes.mockImplementation(async () => {
    vi.setSystemTime(Date.now() + 100_000);
    return 200;
  });
  await processNotificationsWorkflow();
  expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(2);
});

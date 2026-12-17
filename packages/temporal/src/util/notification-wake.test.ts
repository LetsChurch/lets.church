import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  signalAnnounceUpload: vi.fn(),
  signalDeliverNotifications: vi.fn(),
}));
vi.mock('@letschurch/db', () => ({
  db: { select: () => ({ from: () => ({ where: mocks.lookup }) }) },
  UploadRecord: {},
}));
vi.mock('../client', () => mocks);

import {
  wakeAnnouncer,
  wakeDelivery,
  wakeUploadAnnouncer,
} from './notification-wake';

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.lookup.mockResolvedValue([{ announcement: 'PENDING' }]);
});

test('wakes the announcer of an upload not settled yet', async () => {
  await wakeAnnouncer('u');
  expect(mocks.signalAnnounceUpload).toHaveBeenCalledExactlyOnceWith('u');
  for (const rows of [[{ announcement: 'ANNOUNCED' }], []]) {
    mocks.lookup.mockResolvedValue(rows);
    await wakeAnnouncer('u');
  }
  expect(mocks.signalAnnounceUpload).toHaveBeenCalledTimes(1);
});

test('signals anyway when it cannot ask', async () => {
  mocks.lookup.mockRejectedValue(new Error('down'));
  await wakeAnnouncer('u');
  expect(mocks.signalAnnounceUpload).toHaveBeenCalledTimes(1);
});

test('only the activity fails when the signal does', async () => {
  mocks.signalAnnounceUpload.mockRejectedValue(new Error('down'));
  mocks.signalDeliverNotifications.mockRejectedValue(new Error('down'));
  await wakeAnnouncer('u');
  await wakeDelivery();
  await expect(wakeUploadAnnouncer('u')).rejects.toThrow('down');
});

test('does not hold up its activity when Temporal is slow', async () => {
  vi.useFakeTimers();
  try {
    mocks.signalDeliverNotifications.mockReturnValue(new Promise(() => {}));
    const done = wakeDelivery();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
  } finally {
    vi.useRealTimers();
  }
});

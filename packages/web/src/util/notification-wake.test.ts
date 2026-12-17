import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pending: [] as Array<{ id: string; channelId: string }>,
  databaseDown: false,
  signalAnnounceUpload: vi.fn(),
  signalDeliverNotifications: vi.fn(),
  startAnnounceChannel: vi.fn(),
}));
vi.mock('@letschurch/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          if (mocks.databaseDown) throw new Error('down');
          return mocks.pending;
        },
      }),
    }),
  },
  UploadRecord: {},
}));
vi.mock('@/temporal', () => mocks);

import { wakeAnnouncers, wakeDelivery } from './notification-wake';

const uploads = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `u${i}`, channelId: 'c' }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pending = [];
  mocks.databaseDown = false;
});

test('wakes the announcer of each upload still to be announced', async () => {
  mocks.pending = uploads(2);
  await wakeAnnouncers(['u0', 'u1', 'announced']);
  expect(mocks.signalAnnounceUpload.mock.calls).toEqual([['u0'], ['u1']]);
  expect(mocks.startAnnounceChannel).not.toHaveBeenCalled();
});

test('hands a large batch to one workflow', async () => {
  mocks.pending = uploads(11);
  await wakeAnnouncers(mocks.pending.map((u) => u.id));
  expect(mocks.startAnnounceChannel).toHaveBeenCalledExactlyOnceWith('c');
  expect(mocks.signalAnnounceUpload).not.toHaveBeenCalled();
});

test('wakes them all when it cannot ask which are pending', async () => {
  mocks.databaseDown = true;
  await wakeAnnouncers(['u0', 'u1']);
  expect(mocks.signalAnnounceUpload).toHaveBeenCalledTimes(2);
});

test('never fails its caller', async () => {
  mocks.pending = uploads(1);
  mocks.signalAnnounceUpload.mockRejectedValue(new Error('down'));
  mocks.signalDeliverNotifications.mockRejectedValue(new Error('down'));
  await wakeAnnouncers(['u0']);
  await wakeDelivery();
});

test('does not keep its caller waiting for an unreachable Temporal', async () => {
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

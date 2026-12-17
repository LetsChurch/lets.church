import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  announceChannel: vi.fn(),
  announceNewUploads: vi.fn(),
  announceUpload: vi.fn(),
  deliverNotificationEmails: vi.fn(),
  deliverNotificationPushes: vi.fn(),
  deleteNotificationSchedule: vi.fn(),
  getNextNotificationDue: vi.fn(),
  startPendingAnnouncers: vi.fn(),
  wakeNotificationDelivery: vi.fn(),
  pruneNotifications: vi.fn(),
}));
const workflow = vi.hoisted(() => ({
  signal: () => {},
  // What happens during each wait; the default is that it times out.
  waits: [] as number[],
  onWait: [] as Array<() => void>,
  patched: true,
  continueAsNewSuggested: false,
}));

vi.mock('@temporalio/workflow', () => {
  const elapse = async (ms: number) => {
    workflow.waits.push(ms);
    vi.setSystemTime(Date.now() + ms);
  };
  return {
    isCancellation: () => false,
    log: { error: vi.fn() },
    patched: () => workflow.patched,
    proxyActivities: () => mocks,
    setHandler: (_signal: unknown, handler: () => void) => {
      workflow.signal = handler;
    },
    sleep: elapse,
    condition: async (_done: () => boolean, ms: number) => {
      const event = workflow.onWait.shift();
      if (!event) return elapse(ms);
      workflow.waits.push(ms);
      event();
    },
    workflowInfo: () => ({
      continueAsNewSuggested: workflow.continueAsNewSuggested,
    }),
    continueAsNew: () => {
      throw new Error('continued as new');
    },
  };
});

import {
  announceChannelWorkflow,
  announceUploadWorkflow,
  deliverNotificationsWorkflow,
  processNotificationsWorkflow,
} from './notifications';

const MINUTE = 60_000;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-16T12:00:00Z') });
  for (const mock of Object.values(mocks))
    mock.mockReset().mockResolvedValue(0);
  Object.assign(workflow, {
    waits: [],
    onWait: [],
    patched: true,
    continueAsNewSuggested: false,
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('announceUploadWorkflow', () => {
  test('exits once the upload is settled', async () => {
    mocks.announceUpload.mockResolvedValue({ waitUntil: null });
    await announceUploadWorkflow('u');
    expect(mocks.announceUpload).toHaveBeenCalledTimes(1);
    expect(workflow.waits).toEqual([]);
  });

  test('starts delivery once the upload is announced', async () => {
    mocks.announceUpload.mockResolvedValue({
      waitUntil: null,
      announced: true,
    });
    await announceUploadWorkflow('u');
    expect(mocks.wakeNotificationDelivery).toHaveBeenCalledTimes(1);
  });

  test('looks again when the limit passes', async () => {
    mocks.announceUpload
      .mockResolvedValueOnce({ waitUntil: inMs(5 * MINUTE) })
      .mockResolvedValueOnce({ waitUntil: null });
    await announceUploadWorkflow('u');
    expect(workflow.waits).toEqual([5 * MINUTE + 1000]);
    expect(mocks.announceUpload).toHaveBeenCalledTimes(2);
  });

  test('looks again when something changes, even during a check', async () => {
    workflow.onWait.push(() => workflow.signal());
    mocks.announceUpload
      .mockResolvedValueOnce({ waitUntil: inMs(5 * MINUTE) })
      .mockImplementationOnce(async () => {
        workflow.signal();
        return { waitUntil: null };
      })
      .mockResolvedValueOnce({ waitUntil: null });
    await announceUploadWorkflow('u');
    expect(mocks.announceUpload).toHaveBeenCalledTimes(3);
  });
});

test('a channel-wide announcement starts delivery', async () => {
  await announceChannelWorkflow('c');
  expect(mocks.announceChannel).toHaveBeenCalledExactlyOnceWith('c');
  expect(mocks.wakeNotificationDelivery).toHaveBeenCalledTimes(1);
});

describe('deliverNotificationsWorkflow', () => {
  test('sleeps until something is due, sends it, and exits', async () => {
    mocks.getNextNotificationDue
      .mockResolvedValueOnce(inMs(2 * MINUTE))
      .mockResolvedValueOnce(inMs(2 * MINUTE))
      .mockResolvedValueOnce(null);
    await deliverNotificationsWorkflow();
    expect(workflow.waits).toEqual([2 * MINUTE + 1000]);
    expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(1);
    expect(mocks.deliverNotificationEmails).toHaveBeenCalledTimes(1);
  });

  test('a new notification due sooner cuts the sleep short', async () => {
    workflow.onWait.push(() => workflow.signal());
    mocks.getNextNotificationDue
      .mockResolvedValueOnce(inMs(600 * MINUTE))
      .mockResolvedValueOnce(inMs(2 * MINUTE))
      .mockResolvedValueOnce(inMs(-1000))
      .mockResolvedValueOnce(null);
    await deliverNotificationsWorkflow();
    expect(workflow.waits).toEqual([600 * MINUTE + 1000, 2 * MINUTE + 1000]);
    expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(1);
  });

  test('does not spin when what is due cannot be sent', async () => {
    const due = inMs(-1000);
    mocks.deliverNotificationEmails.mockRejectedValue(new Error('down'));
    mocks.getNextNotificationDue
      .mockResolvedValueOnce(due)
      .mockResolvedValueOnce(due)
      .mockResolvedValueOnce(due)
      .mockResolvedValueOnce(due)
      .mockResolvedValueOnce(due)
      .mockResolvedValueOnce(null);
    await deliverNotificationsWorkflow();
    expect(workflow.waits).toEqual([MINUTE, MINUTE]);
    expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(3);
  });

  test('sends a burst of comments in spaced passes', async () => {
    const first = Date.now();
    // Due ten seconds apart; a pass takes everything due by then.
    const dues = [0, 10, 20, 30, 40].map((s) => first + s * 1000);
    mocks.getNextNotificationDue.mockImplementation(async () =>
      dues[0] ? new Date(dues[0]).toISOString() : null,
    );
    mocks.deliverNotificationEmails.mockImplementation(async () => {
      while (dues[0] && dues[0] <= Date.now()) dues.shift();
      return 0;
    });
    await deliverNotificationsWorkflow();
    expect(mocks.deliverNotificationEmails).toHaveBeenCalledTimes(2);
  });

  test('a notification created while it checks is not missed', async () => {
    mocks.getNextNotificationDue
      .mockImplementationOnce(async () => {
        workflow.signal();
        return null;
      })
      .mockResolvedValueOnce(null);
    await deliverNotificationsWorkflow();
    expect(mocks.getNextNotificationDue).toHaveBeenCalledTimes(2);
  });

  test('goes again until a step has nothing left', async () => {
    mocks.getNextNotificationDue
      .mockResolvedValueOnce(inMs(-1000))
      .mockResolvedValueOnce(null);
    mocks.deliverNotificationEmails.mockResolvedValueOnce(50);
    await deliverNotificationsWorkflow();
    expect(mocks.deliverNotificationEmails).toHaveBeenCalledTimes(2);
    expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(1);
  });

  test('a slow push service gives up its turn', async () => {
    mocks.getNextNotificationDue
      .mockResolvedValueOnce(inMs(-1000))
      .mockResolvedValueOnce(null);
    mocks.deliverNotificationPushes.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 100_000);
      return 200;
    });
    await deliverNotificationsWorkflow();
    expect(mocks.deliverNotificationPushes).toHaveBeenCalledTimes(2);
  });

  test('starts a fresh history when the old one is long', async () => {
    workflow.continueAsNewSuggested = true;
    await expect(deliverNotificationsWorkflow()).rejects.toThrow(
      'continued as new',
    );
  });
});

describe('processNotificationsWorkflow', () => {
  test('hands over to the events, then deletes its schedule', async () => {
    mocks.deleteNotificationSchedule.mockImplementation(async () => {
      expect(mocks.startPendingAnnouncers).toHaveBeenCalledTimes(12);
      expect(mocks.wakeNotificationDelivery).toHaveBeenCalledTimes(12);
    });
    await processNotificationsWorkflow();
    expect(mocks.deleteNotificationSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.announceNewUploads).not.toHaveBeenCalled();
  });

  test('a run from before that finishes as it began', async () => {
    workflow.patched = false;
    await processNotificationsWorkflow();
    expect(mocks.announceNewUploads).toHaveBeenCalledTimes(1);
    expect(mocks.deliverNotificationEmails).toHaveBeenCalledTimes(1);
    expect(mocks.deleteNotificationSchedule).not.toHaveBeenCalled();
  });
});

import { proxyActivities, setHandler } from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';
import { emptySignal } from '../../refs';

// Keeps trying through a listmonk outage; the nightly run covers a longer one.
const { syncListmonkUser } = proxyActivities<typeof activities>({
  startToCloseTimeout: '2 minutes',
  scheduleToCloseTimeout: '12 hours',
  taskQueue: BACKGROUND_QUEUE,
  retry: { initialInterval: '10 seconds', maximumInterval: '10 minutes' },
});

const { reconcileListmonkUsers } = proxyActivities<typeof activities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 3, initialInterval: '1 minute' },
});

/**
 * Bring the listmonk Users list in line with one account. A change that arrives
 * during a run signals it to run once more, so the last pass reads the latest
 * data.
 */
export async function syncListmonkUserWorkflow(appUserId: string) {
  let changed = false;
  setHandler(emptySignal, () => {
    changed = true;
  });
  do {
    changed = false;
    await syncListmonkUser(appUserId);
  } while (changed);
}

/** Nightly: fix whatever the per-account syncs missed. */
export async function reconcileListmonkUsersWorkflow() {
  await reconcileListmonkUsers();
}

import { isCancellation, log, proxyActivities } from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';

// Scheduled every minute, so a failed run is simply followed by the next one.
const {
  announceNewUploads,
  deliverNotificationEmails,
  deliverNotificationPushes,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 2 },
});

const { pruneNotifications } = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// Keeps one run's history small; the next run carries on.
const MAX_BATCHES = 50;
// And so that one slow step doesn't hold up the next run of the others, which
// the schedule skips while this one is going.
const MAX_DRAIN_MS = 3 * 60 * 1000;

async function drain(name: string, step: () => Promise<number>) {
  const startedAt = Date.now();
  try {
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      if ((await step()) === 0) return;
      if (Date.now() - startedAt > MAX_DRAIN_MS) return;
    }
  } catch (err) {
    if (isCancellation(err)) throw err;
    // One step failing must not hold up the others.
    log.error('Notification step failed', { step: name, error: String(err) });
  }
}

/**
 * Announce new uploads to followers, then send the push and email that are
 * due. Runs never overlap (the schedule skips while one is running), which is
 * what keeps two runs from sending the same email.
 */
export async function processNotificationsWorkflow() {
  await drain('announce', announceNewUploads);
  // Side by side, so a slow push service doesn't hold up email.
  await Promise.all([
    drain('push', deliverNotificationPushes),
    drain('email', deliverNotificationEmails),
  ]);
}

export async function pruneNotificationsWorkflow() {
  await pruneNotifications();
}

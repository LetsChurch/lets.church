import {
  condition,
  continueAsNew,
  isCancellation,
  log,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';

import type * as activities from '../../activities/background';
import { BACKGROUND_QUEUE } from '../../queues';
import { emptySignal } from '../../refs';

// A failed step is tried again by the delivery loop.
const {
  announceNewUploads,
  deliverNotificationEmails,
  deliverNotificationPushes,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 2 },
});

// Nothing else retries these, so they keep trying through an outage.
const {
  announceChannel,
  announceUpload,
  deleteNotificationSchedule,
  getNextNotificationDue,
  startPendingAnnouncers,
  wakeNotificationDelivery,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumInterval: '5 minutes' },
});

const { pruneNotifications } = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

// Keeps one pass's history small; the next pass carries on.
const MAX_BATCHES = 50;
// And so that one slow step doesn't hold up the others for long.
const MAX_DRAIN_MS = 3 * 60 * 1000;
// Wake just after something is due, so that the worker that looks for it,
// whose clock may be slightly behind, agrees that it is.
const CLOCK_SLACK_MS = 1000;
const MIN_WAIT_MS = 60 * 1000;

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
 * Tell followers about one upload once it is ready. Started when its media is
 * processed, and signalled (with start) whenever something else that decides it
 * changes: it is screened or reviewed, its details are saved, its visibility
 * changes. Each pass reads the upload's current state, so it doesn't matter
 * which event came last or whether two arrived at once.
 *
 * Ends when the upload is announced, which happens without its screen or
 * details once it has waited a day for them, or when it is too old to be news.
 */
export async function announceUploadWorkflow(uploadRecordId: string) {
  let changed = false;
  setHandler(emptySignal, () => {
    changed = true;
  });

  for (;;) {
    // The upload's state lives in the database: nothing needs carrying over.
    if (workflowInfo().continueAsNewSuggested) {
      await continueAsNew<typeof announceUploadWorkflow>(uploadRecordId);
    }
    changed = false;
    const { waitUntil, announced } = await announceUpload(uploadRecordId);
    if (announced) await wakeNotificationDelivery();
    if (waitUntil) {
      const wait = Date.parse(waitUntil) - Date.now() + CLOCK_SLACK_MS;
      await condition(() => changed, Math.max(wait, MIN_WAIT_MS));
    } else if (!changed) {
      return;
    }
  }
}

/**
 * Announce a channel's uploads when all of them may have become announceable at
 * once: it was approved, made public or excluded from moderation, or many were
 * published together.
 */
export async function announceChannelWorkflow(channelId: string) {
  await announceChannel(channelId);
  await wakeNotificationDelivery();
}

/**
 * Send push and email as they come due. There is one run at a time, signalled
 * (with start) when a notification is created: it sleeps until the next one is
 * due (a comment's two minutes, the morning digest, a retry) and exits when
 * nothing is owed.
 */
export async function deliverNotificationsWorkflow() {
  let changed = false;
  setHandler(emptySignal, () => {
    changed = true;
  });

  let nextPassAt = 0;
  for (;;) {
    // What is owed lives in the database, so nothing needs carrying over.
    if (workflowInfo().continueAsNewSuggested) {
      await continueAsNew<typeof deliverNotificationsWorkflow>();
    }
    changed = false;
    const due = await getNextNotificationDue();
    if (!due) {
      if (changed) continue;
      return;
    }
    const wait =
      Math.max(Date.parse(due) + CLOCK_SLACK_MS, nextPassAt) - Date.now();
    if (wait > 0) {
      await condition(() => changed, wait);
      continue;
    }
    // Side by side, so a slow push service doesn't hold up email.
    await Promise.all([
      drain('push', deliverNotificationPushes),
      drain('email', deliverNotificationEmails),
    ]);
    // Spaced out, so a burst of comments is a couple of emails and not one
    // each, and a failing mail server isn't tried in a tight loop.
    nextPassAt = Date.now() + MIN_WAIT_MS;
  }
}

/**
 * Retires the schedule that used to run this every minute. Its last run starts
 * the workflow of every upload still waiting, repeating that for an hour because
 * servers not yet replaced by the deploy don't signal, then deletes the
 * schedule. Remove once that has run in production.
 */
export async function processNotificationsWorkflow() {
  // Runs from before finish as they began.
  if (!patched('notification-schedule-retired-v1')) {
    await drain('announce', announceNewUploads);
    await Promise.all([
      drain('push', deliverNotificationPushes),
      drain('email', deliverNotificationEmails),
    ]);
    return;
  }
  for (let i = 0; i < 12; i += 1) {
    await startPendingAnnouncers();
    await wakeNotificationDelivery();
    await sleep(5 * MIN_WAIT_MS);
  }
  await deleteNotificationSchedule();
}

export async function pruneNotificationsWorkflow() {
  await pruneNotifications();
}

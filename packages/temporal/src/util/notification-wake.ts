import { db, UploadRecord } from '@letschurch/db';
import { eq } from 'drizzle-orm';
import { withTimeout } from 'es-toolkit';

import logger from './logger';

const moduleLogger = logger.child({ module: 'notification-wake' });

// For activities, called after their database write. Best effort: the write
// has happened. The Temporal client retries a failed call, and an activity that
// dies before signalling is retried; what still fails waits for the next event.
// The client is imported on use because it needs Temporal's settings to load.

// A slow signal must not time out the activity it is only a part of.
const MAX_WAIT_MS = 5000;

async function bestEffort(what: string, wake: () => Promise<unknown>) {
  try {
    await withTimeout(wake, MAX_WAIT_MS);
  } catch (err) {
    moduleLogger.warn(
      { err: err instanceof Error ? err : new Error(String(err)) },
      `Could not wake ${what}; it waits for the next event`,
    );
  }
}

/**
 * Something that decides whether an upload can be announced has changed. Does
 * nothing for one already announced or suppressed.
 */
export function wakeAnnouncer(uploadRecordId: string): Promise<void> {
  return bestEffort('the announcer', () => wakeUploadAnnouncer(uploadRecordId));
}

/** The same as an activity of its own: it throws, so that it is retried. */
export async function wakeUploadAnnouncer(
  uploadRecordId: string,
): Promise<void> {
  const [upload] = await db
    .select({ announcement: UploadRecord.announcement })
    .from(UploadRecord)
    .where(eq(UploadRecord.id, uploadRecordId))
    // Only saves a needless run, so failing to ask mustn't lose the signal.
    .catch(() => [{ announcement: 'PENDING' }]);
  if (upload?.announcement !== 'PENDING') return;
  const { signalAnnounceUpload } = await import('../client');
  await signalAnnounceUpload(uploadRecordId);
}

/**
 * The announcing workflows' own wake, an activity: it throws, so that it is
 * retried.
 */
export async function wakeNotificationDelivery(): Promise<void> {
  const { signalDeliverNotifications } = await import('../client');
  await signalDeliverNotifications();
}

/** A notification was created that owes someone a push or an email. */
export function wakeDelivery(): Promise<void> {
  return bestEffort('notification delivery', wakeNotificationDelivery);
}

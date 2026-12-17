import { db, UploadRecord } from '@letschurch/db';
import { and, eq, inArray } from 'drizzle-orm';

import {
  signalAnnounceUpload,
  signalDeliverNotifications,
  startAnnounceChannel,
} from '@/temporal';
import logger from '@/util/logger';

const moduleLogger = logger.child({ module: 'util/notification-wake' });

// Wake the notification workflows (docs/notifications.md). Best effort, like
// search-sync: callers have committed their write. A signal that times out
// here is still sent if Temporal comes back; one that fails waits for the next
// event.

// The Temporal client waits for an unreachable server for as long as it takes;
// the person whose change is already saved shouldn't.
const MAX_WAIT_MS = 5000;

async function bestEffort(what: string, wake: () => Promise<unknown>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      wake(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Timed out waiting for Temporal')),
          MAX_WAIT_MS,
        );
      }),
    ]);
  } catch (err) {
    moduleLogger.warn(
      { err: err instanceof Error ? err : new Error(String(err)) },
      `Could not wake ${what}; it waits for the next event`,
    );
  } finally {
    clearTimeout(timer);
  }
}

// More than this and one workflow announces them together: one statement for all
// of a channel's followers, instead of one for each upload.
const MAX_SEPARATELY = 10;

/**
 * Call after a change to what decides whether uploads can be announced: their
 * details, visibility or moderation review. Skips those already announced.
 */
export function wakeAnnouncers(uploadRecordIds: string[]): Promise<void> {
  return bestEffort('the announcer', async () => {
    if (uploadRecordIds.length === 0) return;
    const wakeEach = async (ids: string[]) => {
      const results = await Promise.allSettled(
        ids.map((id) => signalAnnounceUpload(id)),
      );
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    };
    const pending = await db
      .select({ id: UploadRecord.id, channelId: UploadRecord.channelId })
      .from(UploadRecord)
      .where(
        and(
          inArray(UploadRecord.id, uploadRecordIds),
          eq(UploadRecord.announcement, 'PENDING'),
        ),
      )
      // Only saves needless runs, so failing to ask mustn't lose the signals.
      .catch(() => null);
    if (!pending) return wakeEach(uploadRecordIds);
    if (pending.length > MAX_SEPARATELY) {
      await startAnnounceChannel(pending[0]!.channelId);
      return;
    }
    await wakeEach(pending.map(({ id }) => id));
  });
}

/**
 * Call after a change that can make a whole channel's uploads announceable:
 * it was approved, stopped being private, or was excluded from moderation.
 */
export function announceChannelUploads(channelId: string): Promise<void> {
  return bestEffort('the channel announcer', () =>
    startAnnounceChannel(channelId),
  );
}

/** Call after creating notifications that may owe someone a push or email. */
export function wakeDelivery(): Promise<void> {
  return bestEffort('notification delivery', signalDeliverNotifications);
}

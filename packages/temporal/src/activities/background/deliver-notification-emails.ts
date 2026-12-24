import { AppUser, AppUserEmail, db, Notification } from '@letschurch/db';
import { encryptPayload } from '@letschurch/util/server/encrypted-payload';
import { ApplicationFailure } from '@temporalio/activity';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  min,
} from 'drizzle-orm';
import short from 'short-uuid';
import { z } from 'zod';

import logger from '../../util/logger';
import { buildNotificationEmail } from '../../util/notification-email';
import {
  deliverableBy,
  notificationSubjects,
  visibleNotification,
  withNotificationQueue,
} from '../../util/notification-store';
import { signUnsubscribeToken } from '../../util/notification-unsubscribe';
import { isChannelAdminKind, nextDigestAt } from '../../util/notifications';
import sendEmail from './send-email';

const moduleLogger = logger.child({ module: 'deliver-notification-emails' });

const FROM = 'hello@lets.church';
const BATCH_SIZE = 50;
const RETRY_DELAY_MS = 15 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
// Stop well inside the activity's 10-minute limit when mail is slow.
const MAX_BATCH_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
// The mail server is probably down: leave the rest for a later run.
const MAX_FAILURES_PER_BATCH = 3;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const idTranslator = short(short.constants.flickrBase58);

/**
 * Send the notification emails that are due: one per user and kind, covering
 * everything of that kind still unread and still visible to them. Returns how
 * many it settled, so the workflow knows whether to go again.
 */
export async function deliverNotificationEmails(): Promise<number> {
  const { WEB_URL } = z.object({ WEB_URL: z.url() }).parse(process.env);
  const now = new Date();
  const groups = await db
    .select({ appUserId: Notification.appUserId, kind: Notification.kind })
    .from(Notification)
    .where(lte(Notification.emailDueAt, now))
    .groupBy(Notification.appUserId, Notification.kind)
    .orderBy(asc(min(Notification.emailDueAt)))
    .limit(BATCH_SIZE);

  let settled = 0;
  let failures = 0;
  for (const { appUserId, kind } of groups) {
    if (Date.now() - now.getTime() > MAX_BATCH_MS) break;
    // Claim the group before sending: a second attempt at this activity can
    // overlap the first, and a crash or failure below retries by itself.
    const claimed = await withNotificationQueue((tx) =>
      tx
        .update(Notification)
        .set({ emailDueAt: new Date(Date.now() + RETRY_DELAY_MS) })
        .where(
          and(
            eq(Notification.appUserId, appUserId),
            eq(Notification.kind, kind),
            lte(Notification.emailDueAt, now),
          ),
        )
        .returning({ id: Notification.id, createdAt: Notification.createdAt }),
    );
    const ids = claimed.map((row) => row.id);
    if (ids.length === 0) continue;

    const subjects = await notificationSubjects()
      .where(
        and(
          inArray(Notification.id, ids),
          isNull(Notification.readAt),
          visibleNotification,
          deliverableBy('email'),
        ),
      )
      .orderBy(asc(Notification.createdAt));
    const [recipient] = await db
      .select({ email: AppUserEmail.email })
      .from(AppUserEmail)
      .innerJoin(AppUser, eq(AppUser.id, AppUserEmail.appUserId))
      .where(
        and(
          eq(AppUser.id, appUserId),
          isNull(AppUser.deletedAt),
          isNull(AppUser.bannedAt),
          isNotNull(AppUserEmail.verifiedAt),
        ),
      )
      .limit(1);

    if (recipient && subjects.length > 0) {
      let built = false;
      try {
        const email = buildNotificationEmail(
          kind,
          subjects.map((subject) => ({
            ...subject,
            uploadId:
              subject.uploadId && !isChannelAdminKind(kind)
                ? idTranslator.fromUUID(subject.uploadId)
                : subject.uploadId,
          })),
          {
            webUrl: WEB_URL,
            unsubscribeToken: signUnsubscribeToken(appUserId, kind),
          },
        );
        built = true;
        // Encrypted so the address stays out of sendEmail's logs and errors.
        await sendEmail({
          kind: 'encrypted',
          payload: encryptPayload(
            JSON.stringify({ from: FROM, to: recipient.email, ...email }),
          ),
        });
      } catch (err) {
        // One that can't be put together never will be: drop it.
        const permanent =
          !built || (err instanceof ApplicationFailure && err.nonRetryable);
        moduleLogger.warn(
          {
            appUserId,
            err: err instanceof Error ? err : new Error(String(err)),
          },
          'Failed to send notification email',
        );
        if (!permanent) {
          const stillFresh = new Date(now.getTime() - MAX_AGE_MS);
          await withNotificationQueue((tx) =>
            tx
              .update(Notification)
              .set({ emailDueAt: null })
              .where(
                and(
                  inArray(Notification.id, ids),
                  lt(Notification.createdAt, stillFresh),
                ),
              ),
          );
          // Wait as long again as they have already waited, so an address
          // that keeps refusing us isn't tried every 15 minutes for days.
          const waited =
            Date.now() -
            Math.min(
              ...claimed.map(({ createdAt }) =>
                (kind === 'NEW_UPLOAD'
                  ? nextDigestAt(createdAt)
                  : createdAt
                ).getTime(),
              ),
            );
          const delay = Math.min(
            Math.max(waited, RETRY_DELAY_MS),
            MAX_RETRY_DELAY_MS,
          );
          await withNotificationQueue((tx) =>
            tx
              .update(Notification)
              .set({ emailDueAt: new Date(Date.now() + delay) })
              .where(
                and(
                  inArray(Notification.id, ids),
                  isNotNull(Notification.emailDueAt),
                ),
              ),
          );
          failures += 1;
          if (failures >= MAX_FAILURES_PER_BATCH) break;
          continue;
        }
      }
    }

    await withNotificationQueue((tx) =>
      tx
        .update(Notification)
        .set({ emailDueAt: null })
        .where(inArray(Notification.id, ids)),
    );
    settled += 1;
  }
  if (settled > 0 || failures > 0) {
    moduleLogger.info(
      { context: { settled, failures } },
      'Delivered notification emails',
    );
  }
  // Failing: stop, and let the next scheduled run pick up the rest.
  return failures >= MAX_FAILURES_PER_BATCH ? 0 : settled;
}

/** When the next push or email is owed, or null when none is. */
export async function getNextNotificationDue(): Promise<string | null> {
  // Two queries, so each can use its own index.
  const due = await Promise.all(
    [Notification.emailDueAt, Notification.pushDueAt].map((column) =>
      db
        .select({ at: column })
        .from(Notification)
        .where(isNotNull(column))
        .orderBy(asc(column))
        .limit(1)
        .then((rows) => rows[0]?.at?.getTime()),
    ),
  );
  const times = due.filter((time) => time !== undefined);
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

/** Notifications are kept for 90 days. */
export async function pruneNotifications(): Promise<void> {
  await db
    .delete(Notification)
    .where(lt(Notification.createdAt, new Date(Date.now() - RETENTION_MS)));
}

import { AppUser, db, Notification, PushSubscription } from '@letschurch/db';
import { and, asc, eq, inArray, isNull, lte } from 'drizzle-orm';
import pMap from 'p-map';
import short from 'short-uuid';
import { generateRequestDetails } from 'web-push';

import { absoluteWebUrl } from '../../util/dashboard-links';
import { safeFetch } from '../../util/import/safe-url';
import logger from '../../util/logger';
import {
  deliverableBy,
  liveSubscriptionFor,
  notificationSubjects,
  visibleNotification,
  withNotificationQueue,
} from '../../util/notification-store';
import {
  describeNotification,
  isChannelAdminKind,
} from '../../util/notifications';

const moduleLogger = logger.child({ module: 'deliver-notification-pushes' });

const BATCH_SIZE = 200;
const RETRY_DELAY_MS = 5 * 60 * 1000;
// Past this a push is old news: stop retrying, and have the push service drop
// it if the device has been offline that long.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const idTranslator = short(short.constants.flickrBase58);

function vapidDetails() {
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, WEB_URL } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return null;
  return {
    // Who a push service should contact about our traffic.
    subject: WEB_URL?.startsWith('https://')
      ? WEB_URL
      : 'mailto:hello@lets.church',
    publicKey: VAPID_PUBLIC_KEY,
    privateKey: VAPID_PRIVATE_KEY,
  };
}

type SendResult = 'sent' | 'gone' | 'retry' | 'rejected';

export async function sendWebPush(
  subscription: { endpoint: string; p256dh: string; auth: string },
  payload: {
    title: string;
    body: string;
    url: string;
    tag: string;
    seenAt: string;
  },
  vapid: NonNullable<ReturnType<typeof vapidDetails>>,
): Promise<SendResult> {
  let status: number;
  try {
    // web-push only builds the encrypted request. The endpoint came from a
    // browser, so it is sent through safeFetch (docs/security.md §2).
    const { endpoint, method, headers, body } = generateRequestDetails(
      {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      },
      JSON.stringify(payload),
      {
        vapidDetails: vapid,
        TTL: MAX_AGE_MS / 1000,
        contentEncoding: 'aes128gcm',
      },
    );
    const requestHeaders = new Headers();
    for (const [name, value] of Object.entries(headers)) {
      // fetch sets the length from the body.
      if (name.toLowerCase() !== 'content-length') {
        requestHeaders.set(name, String(value));
      }
    }
    const response = await safeFetch(
      endpoint,
      {
        method,
        headers: requestHeaders,
        body: body ? new Uint8Array(body) : null,
      },
      { maxRedirects: 0, timeoutMs: 10_000 },
    );
    status = response.status;
    await response.body?.cancel().catch(() => {});
  } catch (err) {
    // The error can quote the endpoint, which is a capability: log its name.
    const name = err instanceof Error ? err.name : 'unknown';
    moduleLogger.warn({ context: { error: name } }, 'Push request failed');
    // Includes a failed DNS lookup, so it says nothing about the subscription.
    return 'retry';
  }
  if (status >= 200 && status < 300) return 'sent';
  if (status === 404 || status === 410) return 'gone';
  if (status === 429 || status >= 500) return 'retry';
  // 400/401/403 usually mean our VAPID key is wrong or was replaced. Keep the
  // subscription: the browser renews it on its next visit.
  moduleLogger.error({ context: { status } }, 'Push service rejected request');
  return 'rejected';
}

/**
 * Send the web pushes that are due. Returns how many notifications it looked
 * at, so the workflow knows whether to go again. A push sent twice after a
 * crash replaces itself on the device (same tag).
 */
export async function deliverNotificationPushes(): Promise<number> {
  const now = new Date();
  // Claim them first: if this run dies or runs out of time they come back
  // later, instead of being picked first again and blocking everyone else's.
  const ids = (
    await withNotificationQueue((tx) =>
      tx
        .update(Notification)
        .set({ pushDueAt: new Date(now.getTime() + RETRY_DELAY_MS) })
        .where(
          inArray(
            Notification.id,
            db
              .select({ id: Notification.id })
              .from(Notification)
              .where(lte(Notification.pushDueAt, now))
              .orderBy(asc(Notification.pushDueAt))
              .limit(BATCH_SIZE),
          ),
        )
        .returning({ id: Notification.id }),
    )
  ).map((row) => row.id);
  if (ids.length === 0) return 0;

  const vapid = vapidDetails();
  const sentIds = new Set<string>();
  const retryIds = new Set<string>();
  if (vapid) {
    const recipients = await db
      .select({
        id: Notification.id,
        subscriptionId: PushSubscription.id,
        endpoint: PushSubscription.endpoint,
        p256dh: PushSubscription.p256dh,
        auth: PushSubscription.auth,
      })
      .from(Notification)
      .innerJoin(AppUser, eq(AppUser.id, Notification.appUserId))
      .innerJoin(PushSubscription, liveSubscriptionFor(AppUser.id))
      .where(
        and(
          inArray(Notification.id, ids),
          eq(PushSubscription.platform, 'WEB'),
          isNull(AppUser.deletedAt),
          isNull(AppUser.bannedAt),
        ),
      );
    const subjects = new Map(
      (
        await notificationSubjects().where(
          and(
            inArray(Notification.id, ids),
            isNull(Notification.readAt),
            visibleNotification,
            deliverableBy('push'),
          ),
        )
      ).map((n) => [n.id, n]),
    );

    const goneIds = new Set<string>();
    // One that just failed won't do better for the next notification. Skipping
    // it keeps an endpoint that never answers from using up the batch's time.
    const failingEndpoints = new Set<string>();
    await pMap(
      recipients,
      async ({ id, subscriptionId, ...subscription }) => {
        const subject = subjects.get(id);
        if (!subject) return;
        const { title, body, path } = describeNotification({
          ...subject,
          uploadId:
            subject.uploadId && !isChannelAdminKind(subject.kind)
              ? idTranslator.fromUUID(subject.uploadId)
              : subject.uploadId,
        });
        const result = failingEndpoints.has(subscription.endpoint)
          ? 'retry'
          : await sendWebPush(
              subscription,
              {
                title,
                body,
                url: absoluteWebUrl(path) ?? path,
                tag: id,
                seenAt: subject.createdAt.toISOString(),
              },
              vapid,
            );
        if (result === 'retry') failingEndpoints.add(subscription.endpoint);
        if (result === 'sent') sentIds.add(id);
        if (result === 'gone') goneIds.add(subscriptionId);
        if (
          result === 'retry' &&
          now.getTime() - subject.createdAt.getTime() < MAX_AGE_MS
        ) {
          retryIds.add(id);
        }
      },
      { concurrency: 20 },
    );
    // A retry goes to every device again, so once one has it, leave it there.
    for (const id of sentIds) retryIds.delete(id);
    if (goneIds.size > 0) {
      await db
        .delete(PushSubscription)
        .where(inArray(PushSubscription.id, [...goneIds]));
    }
  }

  const doneIds = ids.filter((id) => !retryIds.has(id));
  if (doneIds.length > 0) {
    await withNotificationQueue((tx) =>
      tx
        .update(Notification)
        .set({ pushDueAt: null })
        .where(inArray(Notification.id, doneIds)),
    );
  }
  moduleLogger.info(
    { context: { settled: doneIds.length, retrying: retryIds.size } },
    'Delivered push notifications',
  );
  return ids.length;
}

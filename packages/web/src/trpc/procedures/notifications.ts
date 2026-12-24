import { db, Notification, PushSubscription } from '@letschurch/db';
import {
  getNotificationChannels,
  notificationSubjects,
  setNotificationChannels,
  visibleNotification,
} from '@letschurch/temporal/util/notification-store';
import { verifyUnsubscribeToken } from '@letschurch/temporal/util/notification-unsubscribe';
import {
  describeNotification,
  isChannelAdminKind,
  NOTIFICATION_KIND_INFO,
  NOTIFICATION_KINDS,
} from '@letschurch/temporal/util/notifications';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, inArray, isNull, lt, lte, or } from 'drizzle-orm';

import { OutgoingIdSchema } from '@/schemas/common';
import {
  markAllReadSchema,
  markReadSchema,
  notificationListSchema,
  pushEndpointSchema,
  pushSubscriptionSchema,
  setPreferenceSchema,
  unsubscribeSchema,
} from '@/schemas/notifications';
import { appAvatarSm2x } from '@/util/avatar-sizes';
import logger from '@/util/logger';
import { imageUrl } from '@/util/server-env';

import { authProcedure, publicProcedure } from '../trpc';

const moduleLogger = logger.child({ module: 'trpc/procedures/notifications' });

const MAX_UNREAD = 100;
const MAX_PUSH_SUBSCRIPTIONS = 20;

/**
 * A failed query's error quotes its parameters, and these hold the endpoint and
 * keys that anyone could push with. Keep them out of the logs and the response.
 */
async function withoutPushSecrets<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    const code =
      cause && typeof cause === 'object' && 'code' in cause
        ? String(cause.code)
        : 'unknown';
    moduleLogger.error({ context: { code } }, 'Push subscription query failed');
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Could not update push notifications for this device.',
    });
  }
}

const inbox = (appUserId: string) =>
  and(
    eq(Notification.appUserId, appUserId),
    eq(Notification.inApp, true),
    visibleNotification,
  );

export const notificationProcedures = {
  /** Unread notifications, counted up to 100 (the badge says "99+"). */
  unreadCount: authProcedure.query(async ({ ctx }) => {
    const rows = await notificationSubjects()
      .where(and(inbox(ctx.session.appUserId), isNull(Notification.readAt)))
      .limit(MAX_UNREAD);
    return rows.length;
  }),

  list: authProcedure
    .input(notificationListSchema)
    .query(async ({ ctx, input: { cursor, limit } }) => {
      const rows = await notificationSubjects()
        .where(
          and(
            inbox(ctx.session.appUserId),
            cursor
              ? or(
                  lt(Notification.createdAt, cursor.createdAt),
                  and(
                    eq(Notification.createdAt, cursor.createdAt),
                    lt(Notification.id, cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(Notification.createdAt), desc(Notification.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map((n) => ({
          id: n.id,
          kind: n.kind,
          createdAt: n.createdAt,
          read: n.readAt !== null,
          avatarUrl: imageUrl(n.channelAvatarLocation, n.channelAvatarPath, {
            resize: appAvatarSm2x,
          }),
          channelName: n.channelName,
          ...describeNotification({
            ...n,
            uploadId:
              n.uploadId && !isChannelAdminKind(n.kind)
                ? OutgoingIdSchema.parse(n.uploadId)
                : n.uploadId,
          }),
        })),
        nextCursor:
          rows.length > limit && last
            ? { createdAt: last.createdAt, id: last.id }
            : null,
      };
    }),

  markRead: authProcedure
    .input(markReadSchema)
    .mutation(async ({ ctx, input }) => {
      await db
        .update(Notification)
        .set({ readAt: new Date() })
        .where(
          and(
            eq(Notification.appUserId, ctx.session.appUserId),
            eq(Notification.id, input.id),
            lte(Notification.createdAt, input.seenAt),
            isNull(Notification.readAt),
          ),
        );
      return { success: true };
    }),

  markAllRead: authProcedure
    .input(markAllReadSchema)
    .mutation(async ({ ctx, input }) => {
      await db
        .update(Notification)
        .set({ readAt: new Date() })
        .where(
          and(
            eq(Notification.appUserId, ctx.session.appUserId),
            // The rest were never shown, and reading them cancels their email.
            eq(Notification.inApp, true),
            lte(Notification.createdAt, input.upTo),
            isNull(Notification.readAt),
          ),
        );
      return { success: true };
    }),

  getPreferences: authProcedure.query(async ({ ctx }) => {
    const { appUserId } = ctx.session;
    return Promise.all(
      NOTIFICATION_KINDS.map(async (kind) => ({
        kind,
        channels: (await getNotificationChannels(kind, [appUserId])).get(
          appUserId,
        )!,
      })),
    );
  }),

  setPreference: authProcedure
    .input(setPreferenceSchema)
    .mutation(async ({ ctx, input }) => {
      await setNotificationChannels(ctx.session.appUserId, input.kind, {
        [input.channel]: input.enabled,
      });
      return { success: true };
    }),

  /** The key browsers subscribe with; null when web push isn't configured. */
  getPushKey: authProcedure.query(({ ctx }) => ({
    publicKey: process.env.VAPID_PUBLIC_KEY || null,
    // Whose choice the browser should remember.
    appUserId: ctx.session.appUserId,
  })),

  registerPush: authProcedure
    .input(pushSubscriptionSchema)
    .mutation(async ({ ctx, input }) => {
      const owner = {
        appUserId: ctx.session.appUserId,
        sessionId: ctx.session.id,
        updatedAt: new Date(),
      };
      await withoutPushSecrets(() =>
        db.transaction(async (tx) => {
          await tx
            .insert(PushSubscription)
            .values({ ...input, ...owner, platform: 'WEB' })
            // The browser kept its subscription while the account changed: the
            // person here now is the one who just asked for it.
            .onConflictDoUpdate({
              target: PushSubscription.endpoint,
              set: { p256dh: input.p256dh, auth: input.auth, ...owner },
            });
          const extra = await tx
            .select({ id: PushSubscription.id })
            .from(PushSubscription)
            .where(eq(PushSubscription.appUserId, owner.appUserId))
            .orderBy(
              desc(PushSubscription.updatedAt),
              desc(PushSubscription.id),
            )
            .offset(MAX_PUSH_SUBSCRIPTIONS);
          if (extra.length > 0) {
            await tx.delete(PushSubscription).where(
              inArray(
                PushSubscription.id,
                extra.map((row) => row.id),
              ),
            );
          }
        }),
      );
      return { success: true };
    }),

  /**
   * Move this browser's subscription to the current session (sign-ins expire),
   * but only if it is already this user's: someone else signing in on a shared
   * computer must not be opted in by the last person's choice.
   */
  refreshPush: authProcedure
    .input(pushEndpointSchema)
    .mutation(async ({ ctx, input }) => {
      const rows = await withoutPushSecrets(() =>
        db
          .update(PushSubscription)
          .set({ sessionId: ctx.session.id, updatedAt: new Date() })
          .where(
            and(
              eq(PushSubscription.endpoint, input.endpoint),
              eq(PushSubscription.appUserId, ctx.session.appUserId),
            ),
          )
          .returning({ id: PushSubscription.id }),
      );
      return { registered: rows.length > 0 };
    }),

  unregisterPush: authProcedure
    .input(pushEndpointSchema)
    .mutation(async ({ ctx, input }) => {
      await withoutPushSecrets(() =>
        db
          .delete(PushSubscription)
          .where(
            and(
              eq(PushSubscription.endpoint, input.endpoint),
              eq(PushSubscription.appUserId, ctx.session.appUserId),
            ),
          ),
      );
      return { success: true };
    }),

  /** From an email's link, signed out: the token is the authorization. */
  unsubscribeEmail: publicProcedure
    .input(unsubscribeSchema)
    .mutation(async ({ input }) => {
      const claim = verifyUnsubscribeToken(input.token);
      if (!claim) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This unsubscribe link is not valid.',
        });
      }
      await setNotificationChannels(claim.appUserId, claim.kind, {
        email: false,
      });
      return { label: NOTIFICATION_KIND_INFO[claim.kind].label };
    }),
};

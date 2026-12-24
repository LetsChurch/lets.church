import {
  AppSession,
  AppUser,
  Channel,
  ChannelMembership,
  ChannelSubscription,
  CommentModeration,
  db,
  Notification,
  NotificationPreference,
  PushSubscription,
  type TransactionClient,
  UploadList,
  UploadListEntry,
  UploadModeration,
  UploadRecord,
  UploadSeriesSuggestion,
  UploadUserComment,
} from '@letschurch/db';
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';

import {
  CHANNEL_ADMIN_KINDS,
  DEFAULT_NOTIFICATION_CHANNELS,
  NOTIFICATION_KINDS,
  type NotificationChannels,
  type NotificationKindValue,
} from './notifications';

// Time for the moderation screen to flag a comment, and for its author to
// think better of it, before it leaves the site by email or push.
const COMMENT_DELIVERY_DELAY_MS = 2 * 60 * 1000;

type Executor = typeof db | TransactionClient;

/**
 * Run `work` while nothing else is announcing uploads or claiming and settling
 * deliveries. Each of those changes many rows at once, so without this two
 * could deadlock, or a digest could be marked sent just as an upload is added
 * to it. Keep it short: no network calls inside.
 */
export function withNotificationQueue<T>(
  work: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('notification-queue', 0))`,
    );
    return work(tx);
  });
}

/** A user's push subscriptions whose sign-in session is still good. */
export function liveSubscriptionFor(appUserId: SQL | typeof AppUser.id) {
  return and(
    eq(PushSubscription.appUserId, appUserId),
    sql`exists (
      select 1 from ${AppSession}
      where ${AppSession.id} = ${PushSubscription.sessionId}
        and ${AppSession.appUserId} = ${PushSubscription.appUserId}
        and ${isNull(AppSession.deletedAt)}
        and ${gt(AppSession.expiresAt, new Date())}
    )`,
  );
}

/** Effective channels per user: their choice, or the default. */
export async function getNotificationChannels(
  kind: NotificationKindValue,
  appUserIds: string[],
  tx: Executor = db,
): Promise<Map<string, NotificationChannels>> {
  const out = new Map<string, NotificationChannels>(
    appUserIds.map((id) => [id, { ...DEFAULT_NOTIFICATION_CHANNELS[kind] }]),
  );
  if (appUserIds.length === 0) return out;
  const rows = await tx
    .select()
    .from(NotificationPreference)
    .where(
      and(
        eq(NotificationPreference.kind, kind),
        inArray(NotificationPreference.appUserId, appUserIds),
      ),
    );
  for (const { appUserId, inApp, email, push } of rows) {
    out.set(appUserId, { inApp, email, push });
  }
  return out;
}

/**
 * Change some of a user's channels for one kind. Turning a channel off also
 * drops what it still owed them, so an unsubscribe takes effect at once.
 */
export async function setNotificationChannels(
  appUserId: string,
  kind: NotificationKindValue,
  change: Partial<NotificationChannels>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(NotificationPreference)
      .values({
        appUserId,
        kind,
        ...DEFAULT_NOTIFICATION_CHANNELS[kind],
        ...change,
      })
      .onConflictDoUpdate({
        target: [NotificationPreference.appUserId, NotificationPreference.kind],
        set: { ...change, updatedAt: new Date() },
      });
    const dropped = {
      ...(change.email === false ? { emailDueAt: null } : {}),
      ...(change.push === false ? { pushDueAt: null } : {}),
    };
    if (Object.keys(dropped).length > 0) {
      await tx
        .update(Notification)
        .set(dropped)
        .where(
          and(
            eq(Notification.appUserId, appUserId),
            eq(Notification.kind, kind),
          ),
        );
    }
  });
}

type NewNotification = {
  appUserId: string;
  kind: NotificationKindValue;
  channelId: string;
  uploadRecordId?: string;
  commentId?: string;
  actorId?: string;
  dedupeKey: string;
};

/**
 * Create notifications for a known, small set of recipients. Followers go
 * through `announceNewUploads`, which does the same in one statement.
 * `email: false` when the caller sends its own email.
 */
async function createNotifications(
  items: NewNotification[],
  {
    deliverAt,
    email,
    repeats = false,
  }: {
    deliverAt: Date;
    email: boolean;
    /** Bring one back when the same thing happens after it was dealt with. */
    repeats?: boolean;
  },
) {
  for (const item of items) {
    const channels = (
      await getNotificationChannels(item.kind, [item.appUserId])
    ).get(item.appUserId)!;
    const emailDueAt = email && channels.email ? deliverAt : null;
    if (!channels.inApp && !emailDueAt && !channels.push) continue;
    const state = {
      inApp: channels.inApp,
      emailDueAt,
      pushDueAt: channels.push ? deliverAt : null,
    };
    const insert = db.insert(Notification).values({ ...item, ...state });
    await (repeats
      ? insert.onConflictDoUpdate({
          target: [Notification.appUserId, Notification.dedupeKey],
          set: { ...state, readAt: null, createdAt: new Date() },
          setWhere: or(
            isNotNull(Notification.readAt),
            // Never shown on the site, so it can't be read there: once its
            // push has gone out, it is done.
            and(eq(Notification.inApp, false), isNull(Notification.pushDueAt)),
          ),
        })
      : insert.onConflictDoNothing());
  }
}

/**
 * Tell the author of the parent comment about a reply, and the uploader about
 * a comment. Nobody hears about their own comment, and someone who is both
 * gets only the reply, unless they turned replies off.
 */
export async function notifyAboutComment(commentId: string): Promise<void> {
  const [comment] = await db
    .select({
      authorId: UploadUserComment.authorId,
      replyingToId: UploadUserComment.replyingToId,
      uploadRecordId: UploadUserComment.uploadRecordId,
      channelId: UploadRecord.channelId,
      uploaderId: UploadRecord.appUserId,
    })
    .from(UploadUserComment)
    .innerJoin(
      UploadRecord,
      eq(UploadRecord.id, UploadUserComment.uploadRecordId),
    )
    .where(eq(UploadUserComment.id, commentId));
  if (!comment) return;

  const [parent] = comment.replyingToId
    ? await db
        .select({ authorId: UploadUserComment.authorId })
        .from(UploadUserComment)
        .where(eq(UploadUserComment.id, comment.replyingToId))
    : [];
  // Someone who has left the channel isn't looking after its uploads.
  const [uploaderMembership] = await db
    .select({ appUserId: ChannelMembership.appUserId })
    .from(ChannelMembership)
    .where(
      and(
        eq(ChannelMembership.channelId, comment.channelId),
        eq(ChannelMembership.appUserId, comment.uploaderId),
      ),
    );

  const recipients = new Map<string, NotificationKindValue>();
  if (uploaderMembership) recipients.set(comment.uploaderId, 'UPLOAD_COMMENT');
  if (parent) {
    const replies = (
      await getNotificationChannels('COMMENT_REPLY', [parent.authorId])
    ).get(parent.authorId)!;
    if (replies.inApp || replies.email || replies.push) {
      recipients.set(parent.authorId, 'COMMENT_REPLY');
    }
  }
  recipients.delete(comment.authorId);

  await createNotifications(
    [...recipients].map(([appUserId, kind]) => ({
      appUserId,
      kind,
      channelId: comment.channelId,
      uploadRecordId: comment.uploadRecordId,
      commentId,
      actorId: comment.authorId,
      dedupeKey: `comment:${commentId}`,
    })),
    {
      deliverAt: new Date(Date.now() + COMMENT_DELIVERY_DELAY_MS),
      email: true,
    },
  );
}

/**
 * In-app and push for a failed upload or import. Its email is sent by the
 * caller, which already writes to the channel's admins, so this returns which
 * of them still want it.
 */
export async function notifyAboutFailure({
  adminIds,
  channelId,
  uploadRecordId,
  dedupeKey,
  willRetry = false,
}: {
  adminIds: string[];
  channelId: string;
  uploadRecordId?: string;
  dedupeKey: string;
  /** It may yet succeed: say nothing on the site or by push. */
  willRetry?: boolean;
}): Promise<{ emailAdminIds: string[] }> {
  await createNotifications(
    (willRetry ? [] : adminIds).map((appUserId) => ({
      appUserId,
      kind: 'PROCESSING_FAILED' as const,
      channelId,
      uploadRecordId,
      dedupeKey,
    })),
    { deliverAt: new Date(), email: false, repeats: true },
  );
  const channels = await getNotificationChannels('PROCESSING_FAILED', adminIds);
  return { emailAdminIds: adminIds.filter((id) => channels.get(id)?.email) };
}

/**
 * A SERIES_SUGGESTED notification's dedupe key, which also records the
 * series it is about.
 */
const seriesSuggestionDedupeKey = (
  uploadRecordId: string,
  uploadListId: string,
) => `series-suggested:${uploadRecordId}:${uploadListId}`;

/**
 * Tell a channel's admins that Jev picked a series for one of its imported
 * uploads. Once per admin and series: a re-run with the same pick is quiet.
 */
export async function notifyAboutSeriesSuggestion({
  adminIds,
  channelId,
  uploadRecordId,
  uploadListId,
}: {
  adminIds: string[];
  channelId: string;
  uploadRecordId: string;
  uploadListId: string;
}): Promise<void> {
  await createNotifications(
    adminIds.map((appUserId) => ({
      appUserId,
      kind: 'SERIES_SUGGESTED' as const,
      channelId,
      uploadRecordId,
      dedupeKey: seriesSuggestionDedupeKey(uploadRecordId, uploadListId),
    })),
    { deliverAt: new Date(), email: true },
  );
}

const membership = (extra?: SQL) => sql`exists (
  select 1 from ${ChannelMembership}
  where ${ChannelMembership.channelId} = ${Notification.channelId}
    and ${ChannelMembership.appUserId} = ${Notification.appUserId}
    ${extra ? sql`and ${extra}` : sql``}
)`;

/**
 * The uploads a NEW_UPLOAD notification groups that are still public and not
 * flagged by the moderation screen. Within the subquery `upload_record` is this
 * one, not the outer join's.
 */
const announcedUploads = sql`from ${UploadRecord}
  where ${UploadRecord.id} = any(${Notification.uploadRecordIds})
    and ${UploadRecord.visibility} = 'PUBLIC'
    and ${UploadRecord.deletedAt} is null
    and not exists (
      select 1 from ${UploadModeration}
      where ${UploadModeration.uploadRecordId} = ${UploadRecord.id}
        and ${UploadModeration.status} in ('PENDING', 'ACTIONED')
    )`;

/**
 * Whether the recipient may still see what a notification is about. Must be
 * applied to every read and delivery, with {@link notificationSubjects}'s
 * joins: media goes private, comments get hidden and admins leave after the
 * row was written. Mirrors `canViewMedia` in the web app.
 */
export const visibleNotification = and(
  isNull(Channel.deletedAt),
  or(
    and(
      eq(Notification.kind, 'PROCESSING_FAILED'),
      isNull(UploadRecord.deletedAt),
      membership(eq(ChannelMembership.isAdmin, true)),
    ),
    // Only while the suggestion still stands: the same pick (its key names
    // the series), not dismissed, and the upload not put in a series
    // meanwhile.
    and(
      eq(Notification.kind, 'SERIES_SUGGESTED'),
      isNull(UploadRecord.deletedAt),
      membership(eq(ChannelMembership.isAdmin, true)),
      sql`exists (
        select 1 from ${UploadSeriesSuggestion}
        inner join ${UploadList} on ${UploadList.id} = ${UploadSeriesSuggestion.uploadListId}
        where ${UploadSeriesSuggestion.uploadRecordId} = ${Notification.uploadRecordId}
          and ${UploadSeriesSuggestion.dismissedAt} is null
          and ${UploadList.type} = 'SERIES'
          and ${Notification.dedupeKey} = 'series-suggested:'
            || ${UploadSeriesSuggestion.uploadRecordId}::text || ':'
            || ${UploadSeriesSuggestion.uploadListId}::text
      )`,
      sql`not exists (
        select 1 from ${UploadListEntry}
        inner join ${UploadList} on ${UploadList.id} = ${UploadListEntry.uploadListId}
        where ${UploadListEntry.uploadRecordId} = ${Notification.uploadRecordId}
          and ${UploadList.type} = 'SERIES'
      )`,
    ),
    and(
      notInArray(Notification.kind, [...CHANNEL_ADMIN_KINDS]),
      ne(Channel.visibility, 'PRIVATE'),
      sql`${Channel.approvedAt} is not null`,
      sql`${UploadRecord.id} is not null`,
      isNull(UploadRecord.deletedAt),
      or(ne(UploadRecord.visibility, 'PRIVATE'), membership()),
      isNull(UploadUserComment.hiddenAt),
      // Hiding a comment hides the replies under it.
      sql`not exists (
        select 1 from ${UploadUserComment} as parent
        where parent.id = ${UploadUserComment.replyingToId}
          and parent.hidden_at is not null
      )`,
    ),
  ),
)!;

/**
 * Fit to leave the site by `channel`: still wanted there (they may have turned
 * it off while the row was being written), and not a comment moderation is
 * holding, nor news from a channel the recipient has since unfollowed.
 */
export function deliverableBy(channel: 'email' | 'push') {
  return and(
    sql`coalesce(
      (
        select ${NotificationPreference[channel]} from ${NotificationPreference}
        where ${NotificationPreference.appUserId} = ${Notification.appUserId}
          and ${NotificationPreference.kind} = ${Notification.kind}
      ),
      ${inArray(Notification.kind, defaultKinds(channel))}
    )`,
    sql`not exists (
      select 1 from ${CommentModeration}
      where ${CommentModeration.commentId} = ${Notification.commentId}
        and ${CommentModeration.status} in ('PENDING', 'ACTIONED')
    )`,
    or(
      ne(Notification.kind, 'NEW_UPLOAD'),
      sql`exists (
        select 1 from ${ChannelSubscription}
        where ${ChannelSubscription.channelId} = ${Notification.channelId}
          and ${ChannelSubscription.appUserId} = ${Notification.appUserId}
      )`,
    ),
  )!;
}

/** The kinds that use `channel` unless someone says otherwise. */
const defaultKinds = (channel: keyof NotificationChannels) =>
  NOTIFICATION_KINDS.filter((k) => DEFAULT_NOTIFICATION_CHANNELS[k][channel]);

/** Notifications with everything `describeNotification` needs. */
export function notificationSubjects() {
  return db
    .select({
      id: Notification.id,
      appUserId: Notification.appUserId,
      kind: Notification.kind,
      createdAt: Notification.createdAt,
      readAt: Notification.readAt,
      channelId: Notification.channelId,
      channelName: Channel.name,
      channelSlug: Channel.slug,
      channelAvatarPath: Channel.avatarPath,
      channelAvatarLocation: Channel.avatarLocation,
      uploadId: UploadRecord.id,
      uploadTitle: UploadRecord.title,
      uploadCount: sql<number>`case when ${Notification.kind} = 'NEW_UPLOAD'
        then (select count(*)::integer ${announcedUploads}) else 1 end`,
      actorName: sql<
        string | null
      >`coalesce(nullif(${AppUser.fullName}, ''), ${AppUser.username}::text)`,
      commentText: UploadUserComment.text,
      seriesTitle: sql<string | null>`(
        select ${UploadList.title} from ${UploadSeriesSuggestion}
        inner join ${UploadList} on ${UploadList.id} = ${UploadSeriesSuggestion.uploadListId}
        where ${UploadSeriesSuggestion.uploadRecordId} = ${Notification.uploadRecordId}
      )`,
    })
    .from(Notification)
    .innerJoin(Channel, eq(Channel.id, Notification.channelId))
    .leftJoin(
      UploadRecord,
      eq(
        UploadRecord.id,
        sql`coalesce(${Notification.uploadRecordId}, (
          select ${UploadRecord.id} ${announcedUploads}
          order by array_position(${Notification.uploadRecordIds}, ${UploadRecord.id}) desc
          limit 1
        ))`,
      ),
    )
    .leftJoin(
      UploadUserComment,
      eq(UploadUserComment.id, Notification.commentId),
    )
    .leftJoin(AppUser, eq(AppUser.id, Notification.actorId))
    .$dynamic();
}

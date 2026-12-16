import {
  AppUser,
  Channel,
  ChannelSubscription,
  db,
  Notification,
  NotificationPreference,
  PushSubscription,
  UploadModeration,
  UploadRecord,
} from '@letschurch/db';
import {
  and,
  asc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import { groupBy } from 'es-toolkit';

import { isJevConfigured } from '../../util/jev';
import logger from '../../util/logger';
import { liveSubscriptionFor } from '../../util/notification-store';
import {
  DEFAULT_NOTIFICATION_CHANNELS,
  isBackdated,
  nextDigestAt,
} from '../../util/notifications';

const moduleLogger = logger.child({ module: 'announce-new-uploads' });

const BATCH_SIZE = 200;

// How long an upload waits to be screened and to have its details saved,
// counted from when it became public and playable, or was last transcribed or
// edited. Screening follows
// annotation, which can queue for hours, so a shorter wait would often skip it.
const READY_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * Screened as it reads now: its whole transcript (an edit's screen can run
 * before that is stored), and any edit since. An admin's review counts for the
 * edits. Flagged uploads are held separately, without a limit.
 */
function screened() {
  if (!isJevConfigured()) return undefined;
  return or(
    eq(Channel.excludeFromModeration, true),
    and(
      // Not being transcribed again (in another language, say).
      sql`${UploadRecord.transcribingFinishedAt}
        >= coalesce(${UploadRecord.transcribingStartedAt}, ${UploadRecord.transcribingFinishedAt})`,
      exists(
        db
          .select({ one: sql`1` })
          .from(UploadModeration)
          .where(
            and(
              eq(UploadModeration.uploadRecordId, UploadRecord.id),
              gte(
                UploadModeration.transcriptScreenedAt,
                UploadRecord.transcribingFinishedAt,
              ),
              sql`greatest(${UploadModeration.screenedAt}, ${UploadModeration.reviewedAt})
                >= greatest(${UploadRecord.transcribingFinishedAt}, ${UploadRecord.metadataEditedAt})`,
            ),
          ),
      ),
    ),
  );
}

/**
 * Tell followers about uploads that have become public and playable since the
 * last sweep. One check of the upload's current state covers every way to get
 * there (a direct upload, an edit, a schedule, an import, the API) and each
 * upload is settled exactly once, in the transaction that creates its
 * notifications.
 *
 * A follower gets one notification per channel per digest day; later uploads
 * that day add to it without another push. Returns how many uploads it
 * settled, so the workflow knows whether to go again.
 */
export async function announceNewUploads(): Promise<number> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const announceable = and(
      eq(UploadRecord.visibility, 'PUBLIC'),
      isNotNull(UploadRecord.transcodingFinishedAt),
      isNull(UploadRecord.deletedAt),
    )!;
    // Kept apart from the processing timestamps, which a failed or repeated
    // run clears. Going private again starts the wait over.
    await tx
      .update(UploadRecord)
      .set({
        announceableSince: sql`case when ${announceable}
          then ${sql.param(now, UploadRecord.announceableSince)}::timestamp end`,
        // Bookkeeping, not an edit.
        updatedAt: sql`${UploadRecord.updatedAt}`,
      })
      .where(
        and(
          eq(UploadRecord.announcement, 'PENDING'),
          sql`(${announceable}) <> (${UploadRecord.announceableSince} is not null)`,
        ),
      );
    const uploads = await tx
      .select({
        id: UploadRecord.id,
        channelId: UploadRecord.channelId,
        uploaderId: UploadRecord.appUserId,
        publishedAt: UploadRecord.publishedAt,
        createdAt: UploadRecord.createdAt,
      })
      .from(UploadRecord)
      .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
      .where(
        and(
          eq(UploadRecord.announcement, 'PENDING'),
          announceable,
          ne(Channel.visibility, 'PRIVATE'),
          isNotNull(Channel.approvedAt),
          isNull(Channel.deletedAt),
          // Flagged by the moderation screen: wait for the admin's decision.
          notExists(
            tx
              .select({ one: sql`1` })
              .from(UploadModeration)
              .where(
                and(
                  eq(UploadModeration.uploadRecordId, UploadRecord.id),
                  inArray(UploadModeration.status, ['PENDING', 'ACTIONED']),
                ),
              ),
          ),
          or(
            and(eq(UploadRecord.awaitingDetails, false), screened()),
            sql`greatest(
              ${UploadRecord.announceableSince}, ${UploadRecord.transcribingStartedAt},
              ${UploadRecord.transcribingFinishedAt}, ${UploadRecord.metadataEditedAt}
            )
              < ${sql.param(new Date(now.getTime() - READY_WAIT_MS), UploadRecord.announceableSince)}::timestamp`,
          ),
        ),
      )
      .orderBy(asc(UploadRecord.publishedAt), asc(UploadRecord.id))
      .limit(BATCH_SIZE)
      .for('update', { of: UploadRecord, skipLocked: true });
    if (uploads.length === 0) return 0;

    const backdated = uploads.filter(isBackdated);
    const news = uploads.filter((u) => !isBackdated(u));
    const digestAt = nextDigestAt(now);
    const defaults = DEFAULT_NOTIFICATION_CHANNELS.NEW_UPLOAD;

    for (const group of Object.values(groupBy(news, (u) => u.channelId))) {
      const { channelId } = group[0]!;
      const ids = sql.param(group.map((u) => u.id));
      const uploaderIds = sql.param(group.map((u) => u.uploaderId));
      // Nobody is told about their own upload, only about their colleagues'.
      const othersUploads = sql`array(
        select u.id from unnest(${ids}::uuid[], ${uploaderIds}::uuid[])
          with ordinality as u(id, uploader_id, position)
        where u.uploader_id <> ${AppUser.id}
        order by u.position
      )`;
      const wantsInApp = sql`coalesce(${NotificationPreference.inApp}, ${defaults.inApp}::boolean)`;
      const wantsEmail = sql`coalesce(${NotificationPreference.email}, ${defaults.email}::boolean)`;
      const wantsPush = sql`(coalesce(${NotificationPreference.push}, ${defaults.push}::boolean) and exists (
        select 1 from ${PushSubscription} where ${liveSubscriptionFor(AppUser.id)}
      ))`;
      await tx.execute(sql`
        insert into ${Notification} (
          app_user_id, kind, in_app, channel_id, upload_record_ids,
          dedupe_key, email_due_at, push_due_at, created_at
        )
        select
          ${AppUser.id}, 'NEW_UPLOAD', ${wantsInApp}, ${channelId}::uuid,
          ${othersUploads},
          ${`new-upload:${channelId}:${digestAt.toISOString().slice(0, 10)}`},
          case when ${wantsEmail} then ${sql.param(digestAt, Notification.emailDueAt)}::timestamp end,
          case when ${wantsPush} then ${sql.param(now, Notification.pushDueAt)}::timestamp end,
          ${sql.param(now, Notification.createdAt)}::timestamp
        from ${ChannelSubscription}
        inner join ${AppUser} on ${AppUser.id} = ${ChannelSubscription.appUserId}
        left join ${NotificationPreference}
          on ${NotificationPreference.appUserId} = ${AppUser.id}
          and ${NotificationPreference.kind} = 'NEW_UPLOAD'
        where ${ChannelSubscription.channelId} = ${channelId}::uuid
          and cardinality(${othersUploads}) > 0
          and ${AppUser.deletedAt} is null
          and ${AppUser.bannedAt} is null
          and (${wantsInApp} or ${wantsEmail} or ${wantsPush})
        on conflict (app_user_id, dedupe_key) do update set
          -- Start over once the earlier ones were read.
          upload_record_ids = case
            when ${Notification.readAt} is null
              then ${Notification.uploadRecordIds} || excluded.upload_record_ids
            else excluded.upload_record_ids
          end,
          in_app = excluded.in_app,
          email_due_at = excluded.email_due_at,
          created_at = excluded.created_at,
          read_at = null
      `);
    }

    for (const [announcement, rows] of [
      ['ANNOUNCED', news],
      ['SUPPRESSED', backdated],
    ] as const) {
      if (rows.length === 0) continue;
      await tx
        .update(UploadRecord)
        // Bookkeeping, not an edit: leave updatedAt alone.
        .set({ announcement, updatedAt: sql`${UploadRecord.updatedAt}` })
        .where(
          inArray(
            UploadRecord.id,
            rows.map((u) => u.id),
          ),
        );
    }

    moduleLogger.info(
      { context: { announced: news.length, backdated: backdated.length } },
      'Announced new uploads',
    );
    return uploads.length;
  });
}

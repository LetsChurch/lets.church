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
  type SQL,
  sql,
} from 'drizzle-orm';
import { chunk, groupBy } from 'es-toolkit';

import { isJevConfigured } from '../../util/jev';
import logger from '../../util/logger';
import {
  liveSubscriptionFor,
  withNotificationQueue,
} from '../../util/notification-store';
import {
  DEFAULT_NOTIFICATION_CHANNELS,
  isBackdated,
  nextDigestAt,
} from '../../util/notifications';

const moduleLogger = logger.child({ module: 'announce-new-uploads' });

const BATCH_SIZE = 200;

// Uploads published together are announced one by one, seconds apart. Holding
// the push this long lets it say "5 new uploads" instead of naming the first.
const PUSH_DELAY_MS = 60 * 1000;

// How long an upload waits to be screened and to have its details saved,
// counted from when it became public and playable, or was last transcribed or
// edited. Screening follows
// annotation, which can queue for hours, so a shorter wait would often skip it.
const READY_WAIT_MS = 24 * 60 * 60 * 1000;

// Only recent uploads are news. One that still can't be announced this long
// after it was added, or after the date it was published or is scheduled for,
// never is.
const CUTOFF_DAYS = 30;
const datedAt = sql`greatest(
  ${UploadRecord.createdAt}, ${UploadRecord.publishedAt},
  ${UploadRecord.scheduledPublishAt}
)`.mapWith(UploadRecord.createdAt);
const cutoff =
  sql`(${datedAt} + ${sql.raw(`interval '${CUTOFF_DAYS} days'`)})`.mapWith(
    UploadRecord.createdAt,
  );

/**
 * Screened as it reads now: its whole transcript (an edit's screen can run
 * before that is stored), and any edit since. An admin's review counts for the
 * edits. Flagged uploads are held separately, until the cutoff.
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

const playable = and(
  eq(UploadRecord.visibility, 'PUBLIC'),
  isNotNull(UploadRecord.transcodingFinishedAt),
  isNull(UploadRecord.deletedAt),
)!;

/** Waiting for nothing but its screen and its details, which have a limit. */
const announceable = and(
  eq(UploadRecord.announcement, 'PENDING'),
  playable,
  ne(Channel.visibility, 'PRIVATE'),
  isNotNull(Channel.approvedAt),
  isNull(Channel.deletedAt),
  // Flagged by the moderation screen: wait for the admin's decision.
  notExists(
    db
      .select({ one: sql`1` })
      .from(UploadModeration)
      .where(
        and(
          eq(UploadModeration.uploadRecordId, UploadRecord.id),
          inArray(UploadModeration.status, ['PENDING', 'ACTIONED']),
        ),
      ),
  ),
)!;

const waitingSince = sql`greatest(
  ${UploadRecord.announceableSince}, ${UploadRecord.transcribingStartedAt},
  ${UploadRecord.transcribingFinishedAt}, ${UploadRecord.metadataEditedAt}
)`.mapWith(UploadRecord.announceableSince);

/**
 * Announce one upload if it is ready. Otherwise says when to look again if
 * nothing happens first: when the limit on its screen and details runs out, or
 * at the cutoff. Null when it is settled or gone. `announced` is its state, not
 * whether this call did it, so that a retry after the commit says so too.
 */
export async function announceUpload(
  uploadRecordId: string,
): Promise<{ waitUntil: string | null; announced: boolean }> {
  const read = async () => {
    const [row] = await db
      .select({
        announcement: UploadRecord.announcement,
        deletedAt: UploadRecord.deletedAt,
        cutoff,
      })
      .from(UploadRecord)
      .where(eq(UploadRecord.id, uploadRecordId));
    return row;
  };
  let upload = await read();
  // Most are settled when a whole channel's are woken: don't queue for those.
  if (upload?.announcement === 'PENDING' && !upload.deletedAt) {
    await announceNewUploads({ uploadRecordId });
    upload = await read();
  }
  if (upload?.announcement !== 'PENDING' || upload.deletedAt) {
    return { waitUntil: null, announced: upload?.announcement === 'ANNOUNCED' };
  }
  const [waiting] = await db
    .select({ since: waitingSince })
    .from(UploadRecord)
    .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
    .where(and(eq(UploadRecord.id, uploadRecordId), announceable));
  return {
    waitUntil: (waiting
      ? new Date(waiting.since.getTime() + READY_WAIT_MS)
      : upload.cutoff
    ).toISOString(),
    announced: false,
  };
}

/**
 * Announce what is ready in a channel whose uploads may all have become
 * announceable at once (it was approved, say): together, instead of each in its
 * own pass over the followers. Then have each upload's own workflow look again:
 * to finish, or to wait for whatever it still needs.
 */
export async function announceChannel(channelId: string): Promise<void> {
  const pending = await pendingUploads(eq(UploadRecord.channelId, channelId));
  while ((await announceNewUploads({ channelId })) > 0);
  await signalAnnouncers(pending);
}

async function pendingUploads(where?: SQL) {
  const rows = await db
    .select({ id: UploadRecord.id })
    .from(UploadRecord)
    .where(
      and(
        where,
        eq(UploadRecord.announcement, 'PENDING'),
        isNull(UploadRecord.deletedAt),
      ),
    );
  return rows.map((row) => row.id);
}

async function signalAnnouncers(uploadRecordIds: string[]) {
  // Imported on use: it needs Temporal's settings to load.
  const { signalAnnounceUpload } = await import('../../client');
  for (const ids of chunk(uploadRecordIds, 20)) {
    await Promise.all(ids.map((id) => signalAnnounceUpload(id)));
  }
}

/**
 * Start the workflow of every upload not settled yet. Only for moving off the
 * every-minute sweep (see processNotificationsWorkflow); remove with it.
 */
export async function startPendingAnnouncers(): Promise<void> {
  await signalAnnouncers(await pendingUploads());
}

/** Remove the old sweep's schedule, once nothing needs it. */
export async function deleteNotificationSchedule(): Promise<void> {
  const { client } = await import('../../client');
  try {
    await (await client).schedule.getHandle('process-notifications').delete();
  } catch (err) {
    if (!(err instanceof Error && err.name === 'ScheduleNotFoundError')) {
      throw err;
    }
  }
}

/**
 * Tell followers about uploads that have become public and playable: the one
 * given, or a channel's. One check of the upload's current state
 * covers every way to get there (a direct upload, an edit, a schedule, an
 * import, the API) and each upload is settled exactly once, in the transaction
 * that creates its notifications.
 *
 * A follower gets one notification per channel per digest day; later uploads
 * that day add to it without another push. Returns how many uploads it
 * settled, so the workflow knows whether to go again.
 */
export async function announceNewUploads({
  uploadRecordId,
  channelId: onlyChannelId,
}: {
  uploadRecordId?: string;
  channelId?: string;
} = {}): Promise<number> {
  const only = and(
    uploadRecordId ? eq(UploadRecord.id, uploadRecordId) : undefined,
    onlyChannelId ? eq(UploadRecord.channelId, onlyChannelId) : undefined,
  );
  return withNotificationQueue(async (tx) => {
    // Everyone else waits while this does, so don't wait long for an upload
    // someone is saving: fail, and be retried.
    await tx.execute(sql`set local lock_timeout = '5s'`);
    // Read once the queue is ours: it decides which digest this makes.
    const now = new Date();
    // A channel has many uploads, so this skips any that are busy: to wait for
    // one while holding others could deadlock with a bulk edit.
    const lock = uploadRecordId
      ? ({ of: UploadRecord } as const)
      : ({ of: UploadRecord, skipLocked: true } as const);
    // Kept apart from the processing timestamps, which a failed or repeated
    // run clears. Going private again starts the wait over.
    await tx
      .update(UploadRecord)
      .set({
        announceableSince: sql`case when ${playable}
          then ${sql.param(now, UploadRecord.announceableSince)}::timestamp end`,
        // Bookkeeping, not an edit.
        updatedAt: sql`${UploadRecord.updatedAt}`,
      })
      .where(
        inArray(
          UploadRecord.id,
          tx
            .select({ id: UploadRecord.id })
            .from(UploadRecord)
            .where(
              and(
                only,
                eq(UploadRecord.announcement, 'PENDING'),
                sql`(${playable}) <> (${UploadRecord.announceableSince} is not null)`,
              ),
            )
            .for('update', lock),
        ),
      );
    // Past the cutoff, only one that was public in time and is just waiting for
    // its screen and details still counts.
    await tx
      .update(UploadRecord)
      .set({
        announcement: 'SUPPRESSED',
        updatedAt: sql`${UploadRecord.updatedAt}`,
      })
      .where(
        inArray(
          UploadRecord.id,
          tx
            .select({ id: UploadRecord.id })
            .from(UploadRecord)
            .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
            .where(
              and(
                only,
                eq(UploadRecord.announcement, 'PENDING'),
                sql`${cutoff} <= ${sql.param(now, UploadRecord.createdAt)}::timestamp`,
                sql`(${announceable} and ${UploadRecord.announceableSince} <= ${cutoff}) is not true`,
              ),
            )
            .for('update', lock),
        ),
      );
    const ready = and(
      only,
      announceable,
      or(
        and(eq(UploadRecord.awaitingDetails, false), screened()),
        sql`${waitingSince}
              < ${sql.param(new Date(now.getTime() - READY_WAIT_MS), UploadRecord.announceableSince)}::timestamp`,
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
      .where(ready)
      .orderBy(asc(UploadRecord.publishedAt), asc(UploadRecord.id))
      .limit(BATCH_SIZE)
      .for('update', lock);
    if (uploads.length === 0) {
      const [busy] = uploadRecordId
        ? []
        : await tx
            .select({ id: UploadRecord.id })
            .from(UploadRecord)
            .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
            .where(ready)
            .limit(1);
      // Retried in a moment.
      if (busy) throw new Error('An upload to announce is being edited');
      return 0;
    }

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
          case when ${wantsPush} then ${sql.param(new Date(now.getTime() + PUSH_DELAY_MS), Notification.pushDueAt)}::timestamp end,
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
          -- Never back or the same: marking as read spares what is newer than
          -- the page showed.
          created_at = greatest(
            excluded.created_at,
            ${Notification.createdAt} + interval '1 millisecond'
          ),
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

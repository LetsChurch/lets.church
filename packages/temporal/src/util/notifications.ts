/**
 * What each notification kind is, who gets which channel by default, and how a
 * notification reads. Dependency-free so the browser, the web server and the
 * background worker share one wording. See docs/notifications.md.
 */

export const NOTIFICATION_KINDS = [
  'NEW_UPLOAD',
  'COMMENT_REPLY',
  'UPLOAD_COMMENT',
  'PROCESSING_FAILED',
  'SERIES_SUGGESTED',
] as const;

export type NotificationKindValue = (typeof NOTIFICATION_KINDS)[number];

/**
 * Kinds for a channel's admins about its uploads: they link to the dashboard,
 * which takes the upload's UUID, and only admins may see them.
 */
export const CHANNEL_ADMIN_KINDS = [
  'PROCESSING_FAILED',
  'SERIES_SUGGESTED',
] as const satisfies ReadonlyArray<NotificationKindValue>;

export function isChannelAdminKind(kind: NotificationKindValue) {
  return (CHANNEL_ADMIN_KINDS as ReadonlyArray<string>).includes(kind);
}

export const NOTIFICATION_CHANNELS = ['inApp', 'email', 'push'] as const;

export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export type NotificationChannels = Record<NotificationChannel, boolean>;

/**
 * Used when a user has no `notification_preference` row for a kind. New-upload
 * email is opt-in: people followed channels before following sent any email.
 * Push is on here because it also needs a browser the user enabled it on.
 */
export const DEFAULT_NOTIFICATION_CHANNELS: Record<
  NotificationKindValue,
  NotificationChannels
> = {
  NEW_UPLOAD: { inApp: true, email: false, push: true },
  COMMENT_REPLY: { inApp: true, email: true, push: true },
  UPLOAD_COMMENT: { inApp: true, email: true, push: true },
  PROCESSING_FAILED: { inApp: true, email: true, push: true },
  SERIES_SUGGESTED: { inApp: true, email: true, push: false },
};

export const NOTIFICATION_KIND_INFO: Record<
  NotificationKindValue,
  { label: string; description: string }
> = {
  NEW_UPLOAD: {
    label: 'New uploads',
    description:
      'A channel you follow publishes something. Email is one daily digest.',
  },
  COMMENT_REPLY: {
    label: 'Replies to your comments',
    description: 'Someone replies to a comment you wrote.',
  },
  UPLOAD_COMMENT: {
    label: 'Comments on your uploads',
    description: 'Someone comments on media you uploaded.',
  },
  PROCESSING_FAILED: {
    label: 'Failed uploads and imports',
    description: 'An upload or import fails in a channel you administer.',
  },
  SERIES_SUGGESTED: {
    label: 'Series suggestions',
    description:
      'A new imported upload in a channel you administer looks like the next part of one of its series.',
  },
};

export type NotificationSubject = {
  kind: NotificationKindValue;
  channelId: string;
  channelName: string;
  channelSlug: string;
  uploadId: string | null;
  uploadTitle: string | null;
  uploadCount: number;
  actorName: string | null;
  commentText: string | null;
  /** The suggested series, for SERIES_SUGGESTED. */
  seriesTitle?: string | null;
};

const MAX_TEXT = 200;

function clip(text: string, max = MAX_TEXT) {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  const chars = [...oneLine];
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
    : oneLine;
}

/**
 * Plain text: callers encode it for their sink. `path` is relative to the web
 * origin.
 */
export function describeNotification(n: NotificationSubject): {
  title: string;
  body: string;
  path: string;
} {
  const uploadTitle = clip(n.uploadTitle || 'Untitled', 120);
  const channelName = clip(n.channelName, 80);
  const actor = clip(n.actorName || 'Someone', 60);
  const mediaPath = n.uploadId ? `/media/${n.uploadId}` : '/';
  switch (n.kind) {
    case 'NEW_UPLOAD': {
      if (n.uploadCount <= 1) {
        return {
          title: `New from ${channelName}`,
          body: uploadTitle,
          path: mediaPath,
        };
      }
      return {
        title: `${n.uploadCount} new uploads from ${channelName}`,
        body: `${uploadTitle} and ${n.uploadCount - 1} more`,
        path: `/channel/${encodeURIComponent(n.channelSlug)}`,
      };
    }
    case 'COMMENT_REPLY':
      return {
        title: `${actor} replied to your comment on “${uploadTitle}”`,
        body: clip(n.commentText ?? ''),
        path: mediaPath,
      };
    case 'UPLOAD_COMMENT':
      return {
        title: `${actor} commented on “${uploadTitle}”`,
        body: clip(n.commentText ?? ''),
        path: mediaPath,
      };
    case 'PROCESSING_FAILED':
      return n.uploadId
        ? {
            title: 'Upload failed to process',
            body: `“${uploadTitle}” in ${channelName}`,
            path: `/dashboard/channels/${n.channelId}/uploads/${n.uploadId}`,
          }
        : {
            title: 'Import failed',
            body: `An import source for ${channelName} stopped with an error.`,
            path: `/dashboard/channels/${n.channelId}`,
          };
    case 'SERIES_SUGGESTED':
      return {
        title: `Add “${uploadTitle}” to a series?`,
        body: n.seriesTitle
          ? `It looks like the next part of “${clip(n.seriesTitle, 120)}” in ${channelName}.`
          : `It looks like part of a series in ${channelName}.`,
        path: `/dashboard/channels/${n.channelId}/uploads/${n.uploadId}`,
      };
  }
}

const DIGEST_HOUR = 8;
const DIGEST_TIME_ZONE = 'America/New_York';

/** The next 8:00 Eastern strictly after `now`: when new-upload emails go out. */
export function nextDigestAt(now: Date): Date {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: DIGEST_TIME_ZONE,
    hour: 'numeric',
    hourCycle: 'h23',
  });
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  // Hour steps handle daylight saving: at most 25 to the next 8:00.
  do {
    next.setUTCHours(next.getUTCHours() + 1);
  } while (Number(hour.format(next)) !== DIGEST_HOUR);
  return next;
}

const BACKDATED_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Uploads dated well before they were added are a back catalog being imported,
 * not news.
 */
export function isBackdated(upload: { publishedAt: Date; createdAt: Date }) {
  return (
    upload.createdAt.getTime() - upload.publishedAt.getTime() > BACKDATED_MS
  );
}

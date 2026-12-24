import { escape } from 'es-toolkit';

import { absoluteWebUrl, dashboardPaths } from './dashboard-links';
import { emailHtml } from './email';
import {
  describeNotification,
  NOTIFICATION_KIND_INFO,
  type NotificationKindValue,
  type NotificationSubject,
} from './notifications';

const MAX_LISTED = 25;
const linkStyle = 'color:#4f46e5';

function subjectLine(
  kind: NotificationKindValue,
  subjects: ReadonlyArray<NotificationSubject>,
) {
  const [first] = subjects;
  if (subjects.length === 1 && first) return describeNotification(first).title;
  switch (kind) {
    case 'NEW_UPLOAD':
      return `New from ${subjects.length} channels you follow`;
    case 'COMMENT_REPLY':
      return `${subjects.length} new replies to your comments`;
    case 'UPLOAD_COMMENT':
      return `${subjects.length} new comments on your uploads`;
    case 'PROCESSING_FAILED':
      return `${subjects.length} failed uploads or imports`;
    case 'SERIES_SUGGESTED':
      return `${subjects.length} imported uploads to add to a series`;
  }
}

/**
 * One email covering a user's due notifications of one kind. Names, titles
 * and comments are user-written: everything interpolated into the HTML goes
 * through sanitizeForHtml.
 */
export function buildNotificationEmail(
  kind: NotificationKindValue,
  subjects: ReadonlyArray<NotificationSubject>,
  { webUrl, unsubscribeToken }: { webUrl: string; unsubscribeToken: string },
) {
  const url = (path: string) => absoluteWebUrl(path, webUrl) ?? path;
  const unsubscribeUrl = url(
    `/notifications/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`,
  );
  const manageUrl = url(dashboardPaths.accountNotifications());
  const subject = subjectLine(kind, subjects);
  const items = subjects.slice(0, MAX_LISTED).map((n) => {
    const { title, body, path } = describeNotification(n);
    return { title, body, url: url(path) };
  });
  const unlisted = subjects.length - items.length;
  const more = unlisted > 0 ? `…and ${unlisted} more on Let's Church.` : null;
  const reason = `You get this email because “${NOTIFICATION_KIND_INFO[kind].label}” is on in your notification settings.`;

  const text = [
    ...items.map((item) =>
      [item.title, item.body, item.url].filter(Boolean).join('\n'),
    ),
    ...(more ? [more] : []),
    "In Christ,\nThe Let's Church team",
    `${reason}\nUnsubscribe: ${unsubscribeUrl}\nAll notification settings: ${manageUrl}`,
  ].join('\n\n');

  const link = (href: string, label: string) =>
    `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">${escape(label)}</a>`;
  // Escaped rather than stripped: people write "<3", and emailHtml also puts
  // the title in an attribute, where a bare quote breaks the page.
  const { html } = emailHtml(
    escape(subject),
    [
      ...items.map((item) =>
        [
          `<strong>${link(item.url, item.title)}</strong>`,
          ...(item.body ? [escape(item.body)] : []),
        ].join('<br>'),
      ),
      ...(more ? [escape(more)] : []),
      "In Christ,<br>The Let's Church team",
      `<span style="font-size:12px;color:#666666">${escape(reason)}<br>${link(unsubscribeUrl, 'Unsubscribe')} · ${link(manageUrl, 'All notification settings')}</span>`,
    ].join('\n\n'),
  );

  return {
    subject,
    text,
    html,
    // RFC 8058: lets the mail app show its own unsubscribe button.
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

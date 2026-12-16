import { describe, expect, test } from 'vitest';

import { buildNotificationEmail } from './notification-email';
import type { NotificationSubject } from './notifications';

const options = { webUrl: 'https://example.test', unsubscribeToken: 'v1.a.b' };
const subject: NotificationSubject = {
  kind: 'COMMENT_REPLY',
  channelId: 'c',
  channelName: 'Grace Church',
  channelSlug: 'grace',
  uploadId: 'abc',
  uploadTitle: 'Romans 8',
  uploadCount: 1,
  actorName: 'Jane',
  commentText: 'Amen',
};

describe('buildNotificationEmail', () => {
  test('links, signs off, and can be unsubscribed from in one click', () => {
    const email = buildNotificationEmail('COMMENT_REPLY', [subject], options);
    const unsubscribe =
      'https://example.test/notifications/unsubscribe?token=v1.a.b';
    expect(email.subject).toBe('Jane replied to your comment on “Romans 8”');
    expect(email.text).toContain('https://example.test/media/abc');
    expect(email.text).toContain("In Christ,\nThe Let's Church team");
    expect(email.text).toContain(unsubscribe);
    expect(email.html).toContain('https://example.test/media/abc');
    expect(email.html).toContain(unsubscribe);
    expect(email.headers).toEqual({
      'List-Unsubscribe': `<${unsubscribe}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });

  test('shows what people wrote, as text', () => {
    const { subject: line, html } = buildNotificationEmail(
      'COMMENT_REPLY',
      [
        {
          ...subject,
          actorName: '<img src=x onerror=alert(1)>John "Jack" Doe',
          uploadTitle: 'What Is "Grace"?',
          commentText: 'I <3 this & <a href="https://evil.test">free</a>',
        },
      ],
      options,
    );
    expect(line).toContain('What Is "Grace"?');
    expect(html).toContain('What Is &quot;Grace&quot;?');
    expect(html).toContain('I &lt;3 this &amp; &lt;a href');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toMatch(/<a[^>]*evil\.test/);
  });

  test('covers several channels in one digest and caps the list', () => {
    const subjects = Array.from({ length: 30 }, (_, i) => ({
      ...subject,
      kind: 'NEW_UPLOAD' as const,
      channelName: `Church ${i}`,
    }));
    const email = buildNotificationEmail('NEW_UPLOAD', subjects, options);
    expect(email.subject).toBe('New from 30 channels you follow');
    expect(email.text).toContain('New from Church 24');
    expect(email.text).not.toContain('New from Church 25');
    expect(email.text).toContain('…and 5 more');
  });
});

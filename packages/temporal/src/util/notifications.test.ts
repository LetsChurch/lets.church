import { describe, expect, test } from 'vitest';

import {
  describeNotification,
  isBackdated,
  nextDigestAt,
  type NotificationSubject,
} from './notifications';

const base: NotificationSubject = {
  kind: 'NEW_UPLOAD',
  channelId: 'channel-id',
  channelName: 'Grace Church',
  channelSlug: 'grace',
  uploadId: 'abc',
  uploadTitle: 'Romans 8',
  uploadCount: 1,
  actorName: 'Jane',
  commentText: 'Thank you\nfor this',
};

describe('describeNotification', () => {
  test('links one new upload to its page', () => {
    expect(describeNotification(base)).toEqual({
      title: 'New from Grace Church',
      body: 'Romans 8',
      path: '/media/abc',
    });
  });

  test('links several to the channel', () => {
    expect(describeNotification({ ...base, uploadCount: 3 })).toEqual({
      title: '3 new uploads from Grace Church',
      body: 'Romans 8 and 2 more',
      path: '/channel/grace',
    });
  });

  test('quotes a reply on one line', () => {
    expect(describeNotification({ ...base, kind: 'COMMENT_REPLY' })).toEqual({
      title: 'Jane replied to your comment on “Romans 8”',
      body: 'Thank you for this',
      path: '/media/abc',
    });
  });

  test('tells a failed import from a failed upload', () => {
    const failed = { ...base, kind: 'PROCESSING_FAILED' } as const;
    expect(describeNotification(failed).path).toBe(
      '/dashboard/channels/channel-id/uploads/abc',
    );
    expect(describeNotification({ ...failed, uploadId: null })).toMatchObject({
      title: 'Import failed',
      path: '/dashboard/channels/channel-id',
    });
  });

  test('names the suggested series and links to the upload in the dashboard', () => {
    expect(
      describeNotification({
        ...base,
        kind: 'SERIES_SUGGESTED',
        uploadTitle: 'The Grand Adventure',
        seriesTitle: 'Luke (2023–2026)',
      }),
    ).toEqual({
      title: 'Add “The Grand Adventure” to a series?',
      body: 'It looks like the next part of “Luke (2023–2026)” in Grace Church.',
      path: '/dashboard/channels/channel-id/uploads/abc',
    });
  });

  test('keeps the longest push payload well under the 4 KB limit', () => {
    const long = '🙏'.repeat(5000);
    const { title, body } = describeNotification({
      ...base,
      kind: 'COMMENT_REPLY',
      uploadTitle: long,
      actorName: long,
      commentText: long,
    });
    expect(Buffer.byteLength(title + body)).toBeLessThan(2500);
    expect(body.endsWith('🙏…')).toBe(true);
  });
});

describe('nextDigestAt', () => {
  test.each([
    // Standard time: 8:00 Eastern is 13:00 UTC.
    ['2026-12-15T12:59:00Z', '2026-12-15T13:00:00.000Z'],
    ['2026-12-15T13:00:00Z', '2026-12-16T13:00:00.000Z'],
    // Daylight time: 12:00 UTC.
    ['2026-07-01T11:00:00Z', '2026-07-01T12:00:00.000Z'],
    // The nights the clocks change.
    ['2026-03-07T14:00:00Z', '2026-03-08T12:00:00.000Z'],
    ['2026-10-31T13:00:00Z', '2026-11-01T13:00:00.000Z'],
  ])('after %s is %s', (now, expected) => {
    expect(nextDigestAt(new Date(now)).toISOString()).toBe(expected);
  });
});

describe('isBackdated', () => {
  const createdAt = new Date('2026-12-15T00:00:00Z');
  test.each([
    ['2026-12-15T00:00:00Z', false],
    // Last Sunday's sermon, uploaded this week.
    ['2026-12-06T00:00:00Z', false],
    ['2026-11-01T00:00:00Z', true],
    // Scheduled.
    ['2027-01-01T00:00:00Z', false],
  ])('dated %s: %s', (publishedAt, expected) => {
    expect(isBackdated({ publishedAt: new Date(publishedAt), createdAt })).toBe(
      expected,
    );
  });
});

import { describe, expect, test } from 'vitest';

import {
  buildSiteDigestEmail,
  easternDayStart,
  type SiteDigest,
} from './site-digest';

const WEB_URL = 'https://lets.church/';

const stats = (
  overrides: Partial<SiteDigest['yesterday']> = {},
): SiteDigest['yesterday'] => ({
  views: 1_234,
  watchSeconds: 56 * 3600,
  accounts: 3,
  uploadsFinalized: 12,
  transcoded: 11,
  transcribed: 10,
  ...overrides,
});

const quiet = {
  notTranscoded: 0,
  notTranscribed: 0,
  unprobed: 0,
  staleDrafts: 0,
};

describe('easternDayStart', () => {
  test('is midnight Eastern in winter and summer', () => {
    // 9:00 EST on Dec 18 and 9:00 EDT on Jul 4.
    expect(
      easternDayStart(new Date('2026-12-18T14:00:00Z')).toISOString(),
    ).toBe('2026-12-18T05:00:00.000Z');
    expect(
      easternDayStart(new Date('2026-07-04T13:00:00Z')).toISOString(),
    ).toBe('2026-07-04T04:00:00.000Z');
  });

  test('steps back whole days across a clock change', () => {
    // 9:00 EDT on Mar 9, the day after clocks went forward.
    const now = new Date('2026-03-09T13:00:00Z');
    expect(easternDayStart(now, -1).toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    );
    // 9:00 EST on Nov 2, the day after clocks went back.
    const fall = new Date('2026-11-02T14:00:00Z');
    expect(easternDayStart(fall, -1).toISOString()).toBe(
      '2026-11-01T04:00:00.000Z',
    );
  });

  test('a late evening belongs to its own Eastern day', () => {
    // 23:30 EST on Dec 17 is already Dec 18 in UTC.
    expect(
      easternDayStart(new Date('2026-12-18T04:30:00Z')).toISOString(),
    ).toBe('2026-12-17T05:00:00.000Z');
  });
});

describe('buildSiteDigestEmail', () => {
  const day = new Date('2026-12-17T05:00:00Z');

  test('the subject sums up the day', () => {
    const email = buildSiteDigestEmail(
      { day, yesterday: stats(), week: stats(), health: quiet },
      WEB_URL,
    );
    expect(email.subject).toBe(
      'Thu, Dec 17: 1,234 views, 56h watched, 3 new accounts',
    );
  });

  test('singular counts and short watch times read naturally', () => {
    const email = buildSiteDigestEmail(
      {
        day,
        yesterday: stats({ views: 1, watchSeconds: 5400, accounts: 1 }),
        week: stats(),
        health: quiet,
      },
      WEB_URL,
    );
    expect(email.subject).toBe(
      'Thu, Dec 17: 1 view, 1.5h watched, 1 new account',
    );
  });

  test('counts processing work separately from new uploads', () => {
    const email = buildSiteDigestEmail(
      {
        day,
        yesterday: stats({
          uploadsFinalized: 2,
          transcoded: 1,
          transcribed: 1,
        }),
        week: stats(),
        health: quiet,
      },
      WEB_URL,
    );
    expect(email.text).toContain(
      'Uploads: 2\nProcessing finished: 1 transcode, 1 transcription',
    );
  });

  test('lists only what processing owes', () => {
    const email = buildSiteDigestEmail(
      {
        day,
        yesterday: stats(),
        week: stats(),
        health: { ...quiet, notTranscribed: 4, staleDrafts: 1 },
      },
      WEB_URL,
    );
    expect(email.text).toContain(
      'Pipeline: 4 not transcribed, 1 abandoned draft.',
    );
    expect(email.text).not.toContain('not transcoded');
  });

  test('says when nothing is waiting, and links the dashboard', () => {
    const email = buildSiteDigestEmail(
      { day, yesterday: stats(), week: stats(), health: quiet },
      WEB_URL,
    );
    expect(email.text).toContain('Pipeline: nothing waiting.');
    expect(email.text).toContain(
      'Analytics: https://lets.church/dashboard/admin/analytics',
    );
    expect(email.html).toContain(
      'href="https://lets.church/dashboard/admin/analytics"',
    );
  });
});

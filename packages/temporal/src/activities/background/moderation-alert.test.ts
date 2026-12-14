import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  sentLastHour: 0,
  claimed: true,
}));

vi.mock('@letschurch/db', () => {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => (mocks.row ? [mocks.row] : []),
  };
  return {
    db: {
      select: () => chain,
      $count: async () => mocks.sentLastHour,
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () =>
              mocks.claimed ? [{ uploadRecordId: 'x' }] : [],
          }),
        }),
      }),
    },
    Channel: {},
    UploadModeration: {},
    UploadRecord: {},
  };
});

import {
  buildModerationAlertEmail,
  MAX_MODERATION_ALERTS_PER_HOUR,
} from './moderation-alert';

const ID = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
  vi.stubEnv('WEB_URL', 'https://example.test');
  mocks.sentLastHour = 0;
  mocks.claimed = true;
  mocks.row = {
    status: 'PENDING',
    screenDecision: 'reject',
    screenAreas: { spam_fraud: 0.9, trinity_christ: 0.1 },
    llmDecision: null,
    llmConfidence: null,
    llmRationale: null,
    reviewedAt: null,
    alertedAt: null,
    title: 'Free <b>crypto</b>\nBcc: victim@example.com',
    channelName: 'A <script>alert(1)</script> channel',
  };
});

describe('buildModerationAlertEmail', () => {
  test('nothing to send once the upload is out of the queue', async () => {
    mocks.row = { ...mocks.row, status: 'DISMISSED' };
    expect(await buildModerationAlertEmail(ID)).toBeNull();
  });

  test('announces an upload once between admin decisions', async () => {
    mocks.row = { ...mocks.row, alertedAt: new Date('2026-12-01') };
    expect(await buildModerationAlertEmail(ID)).toBeNull();
    mocks.row = { ...mocks.row, reviewedAt: new Date('2026-12-02') };
    expect(await buildModerationAlertEmail(ID)).not.toBeNull();
  });

  test('stops at the hourly cap and says so in the last alert', async () => {
    mocks.sentLastHour = MAX_MODERATION_ALERTS_PER_HOUR;
    expect(await buildModerationAlertEmail(ID)).toBeNull();
    mocks.sentLastHour = MAX_MODERATION_ALERTS_PER_HOUR - 1;
    expect((await buildModerationAlertEmail(ID))?.text).toContain(
      'alerts are paused',
    );
  });

  test('nothing to send when another screen claimed the alert', async () => {
    mocks.claimed = false;
    expect(await buildModerationAlertEmail(ID)).toBeNull();
  });

  test('keeps untrusted text on one line and out of the markup', async () => {
    const email = await buildModerationAlertEmail(ID);
    expect(email?.to).toBe('admin@example.com');
    expect(email?.subject).toBe(
      'Needs review: Free <b>crypto</b> Bcc: victim@example.com',
    );
    expect(email?.text).toContain('Flagged areas: Spam');
    expect(email?.text).not.toContain('Trinity');
    expect(email?.text).toContain('Second opinion: not in yet');
    expect(String(email?.html)).not.toContain('<script');
    expect(String(email?.html)).not.toContain('<b>crypto');
    expect(String(email?.html)).toContain(
      `https://example.test/dashboard/admin/moderation`,
    );
  });
});

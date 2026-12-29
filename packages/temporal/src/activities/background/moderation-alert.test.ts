import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  // Alerts sent in the last hour, per table.
  sentLastHour: new Map<unknown, number>(),
  claimed: true,
}));

vi.mock('@letschurch/db', () => {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    limit: async () => (mocks.row ? [mocks.row] : []),
  };
  return {
    db: {
      select: () => chain,
      $count: async (table: unknown) => mocks.sentLastHour.get(table) ?? 0,
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () =>
              mocks.claimed ? [{ uploadRecordId: 'x' }] : [],
          }),
        }),
      }),
    },
    AppUser: {},
    Channel: {},
    CommentModeration: { table: 'comment_moderation' },
    ImageModeration: { table: 'image_moderation' },
    Organization: {},
    UploadModeration: { table: 'upload_moderation' },
    UploadRecord: {},
    UploadUserComment: {},
  };
});

import {
  CommentModeration,
  ImageModeration,
  UploadModeration,
} from '@letschurch/db';

import {
  buildCommentModerationAlertEmail,
  buildImageModerationAlertEmail,
  buildModerationAlertEmail,
  defangLinks,
  MAX_MODERATION_ALERTS_PER_HOUR,
} from './moderation-alert';

const ID = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
  vi.stubEnv('WEB_URL', 'https://example.test');
  mocks.sentLastHour = new Map();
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
    mocks.sentLastHour.set(UploadModeration, MAX_MODERATION_ALERTS_PER_HOUR);
    expect(await buildModerationAlertEmail(ID)).toBeNull();
    mocks.sentLastHour.set(
      UploadModeration,
      MAX_MODERATION_ALERTS_PER_HOUR - 1,
    );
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
      'Needs review: Free <b>crypto</b> Bcc: victim@example[.]com',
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

describe('buildCommentModerationAlertEmail', () => {
  beforeEach(() => {
    mocks.row = {
      status: 'PENDING',
      screenDecision: 'reject',
      screenAreas: { spam_fraud: 0.95 },
      llmDecision: 'reject',
      llmConfidence: 0.9,
      llmRationale: 'Crypto solicitation linking https://scam.example.',
      reviewedAt: null,
      alertedAt: null,
      text: 'Earn <b>$5k</b> a day\nBcc: victim@example.com',
      uploadRecordId: ID,
      authorUsername: 'spammer',
      title: 'Romans 8',
    };
  });

  test('nothing to send once the comment is out of the queue', async () => {
    mocks.row = { ...mocks.row, status: 'CLEAR' };
    expect(await buildCommentModerationAlertEmail(ID)).toBeNull();
  });

  test('has its own hourly cap, apart from upload alerts', async () => {
    mocks.sentLastHour.set(UploadModeration, MAX_MODERATION_ALERTS_PER_HOUR);
    expect(await buildCommentModerationAlertEmail(ID)).not.toBeNull();
    mocks.sentLastHour.set(CommentModeration, MAX_MODERATION_ALERTS_PER_HOUR);
    expect(await buildCommentModerationAlertEmail(ID)).toBeNull();
    mocks.sentLastHour.set(
      CommentModeration,
      MAX_MODERATION_ALERTS_PER_HOUR - 1,
    );
    expect((await buildCommentModerationAlertEmail(ID))?.text).toContain(
      'alerts are paused',
    );
  });

  test('quotes the comment on one line, escaped in the markup', async () => {
    const email = await buildCommentModerationAlertEmail(ID);
    expect(email?.subject).toBe('Comment needs review: spammer on Romans 8');
    expect(email?.text).toContain(
      'Comment: Earn <b>$5k</b> a day Bcc: victim@example[.]com',
    );
    expect(email?.text).toContain('Second opinion: reject, 90% confident');
    expect(email?.text).toContain(
      'Why: Crypto solicitation linking hxxps[://]scam[.]example.',
    );
    expect(String(email?.html)).not.toContain('<b>$5k');
    expect(String(email?.html)).toContain(
      'https://example.test/dashboard/admin/moderation?kind=comments',
    );
  });
});

describe('buildImageModerationAlertEmail', () => {
  beforeEach(() => {
    mocks.row = {
      status: 'PENDING',
      imageType: 'PROFILE_AVATAR',
      screenDecision: 'reject',
      screenAreas: { obscene: 0.97, spam: 0.1 },
      alertedAt: null,
      owner: 'bob.evil.com <b>x</b>',
    };
  });

  test('says whose image it is and why, with links disabled', async () => {
    const email = await buildImageModerationAlertEmail('u/a.png');
    expect(email?.subject).toBe(
      'Image needs review: Profile avatar of bob[.]evil[.]com <b>x</b>',
    );
    expect(email?.text).toContain(
      'Flagged areas: Nudity, sexual or obscene content (97%)',
    );
    expect(email?.text).toContain('/dashboard/admin/moderation?kind=images');
    expect(String(email?.html)).not.toContain('<b>x</b>');
  });

  test('is sent once, and only while the image waits', async () => {
    mocks.row = { ...mocks.row, alertedAt: new Date() };
    expect(await buildImageModerationAlertEmail('u/a.png')).toBeNull();
    mocks.row = { ...mocks.row, alertedAt: null, status: 'CLEAR' };
    expect(await buildImageModerationAlertEmail('u/a.png')).toBeNull();
  });

  test('has its own hourly cap', async () => {
    mocks.sentLastHour.set(UploadModeration, MAX_MODERATION_ALERTS_PER_HOUR);
    expect(await buildImageModerationAlertEmail('u/a.png')).not.toBeNull();
    mocks.sentLastHour.set(ImageModeration, MAX_MODERATION_ALERTS_PER_HOUR);
    expect(await buildImageModerationAlertEmail('u/a.png')).toBeNull();
  });
});

describe('defangLinks', () => {
  test('disables schemes and domain dots', () => {
    expect(
      defangLinks(
        'Re-verify at https://lets-church.example/login or www.evil.com now',
      ),
    ).toBe(
      'Re-verify at hxxps[://]lets-church[.]example/login or www[.]evil[.]com now',
    );
    expect(defangLinks('mail me: bob@scam.io')).toBe('mail me: bob@scam[.]io');
  });

  test('leaves ordinary text and verse references alone', () => {
    expect(defangLinks('Romans 8.28, e.g. this. Amen!')).toBe(
      'Romans 8.28, e.g. this. Amen!',
    );
  });
});

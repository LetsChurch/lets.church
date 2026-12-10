import { describe, expect, it } from 'vitest';

import { mergeUploadRecordPatch, uploadFormSchema } from './channel';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const NEXT_WEEK = new Date('2026-06-08T12:00:00.000Z');

// Input is the upload row: includes scheduledVisibility (folded into the
// result's visibility) and no seriesId. The merge result is form-shaped:
// no scheduledVisibility, and seriesId: null for uploadFormSchema only.
const base = {
  title: 'Sunday service',
  description: 'Morning sermon',
  license: 'STANDARD' as const,
  publishedAt: new Date('2026-05-31T10:00:00.000Z'),
  visibility: 'PUBLIC' as const,
  scheduledPublishAt: null,
  scheduledVisibility: null,
  userCommentsEnabled: true,
  downloadsEnabled: false,
};

describe('mergeUploadRecordPatch', () => {
  it('keeps omitted fields from the current row', () => {
    const merged = mergeUploadRecordPatch(
      base,
      { title: 'Evening service' },
      NOW,
    );

    expect(merged).toEqual({
      title: 'Evening service',
      description: base.description,
      license: base.license,
      publishedAt: base.publishedAt,
      visibility: base.visibility,
      scheduledPublishAt: null,
      userCommentsEnabled: true,
      downloadsEnabled: false,
      seriesId: null,
    });
    expect(merged).not.toHaveProperty('scheduledVisibility');
  });

  it('uses go-live visibility while a schedule is set', () => {
    const scheduled = {
      ...base,
      visibility: 'PRIVATE' as const,
      scheduledVisibility: 'UNLISTED' as const,
      scheduledPublishAt: NEXT_WEEK,
      publishedAt: NEXT_WEEK,
    };

    expect(
      mergeUploadRecordPatch(scheduled, { downloadsEnabled: true }, NOW),
    ).toMatchObject({
      visibility: 'UNLISTED',
      scheduledPublishAt: NEXT_WEEK,
      publishedAt: NEXT_WEEK,
      downloadsEnabled: true,
    });
  });

  it('dates now when clearing a future schedule without a new publishedAt', () => {
    const scheduled = {
      ...base,
      visibility: 'PRIVATE' as const,
      scheduledVisibility: 'PUBLIC' as const,
      scheduledPublishAt: NEXT_WEEK,
      publishedAt: NEXT_WEEK,
    };

    expect(
      mergeUploadRecordPatch(scheduled, { scheduledPublishAt: null }, NOW),
    ).toMatchObject({
      visibility: 'PUBLIC',
      scheduledPublishAt: null,
      publishedAt: NOW,
    });
  });

  it('rejects scheduling a private upload after merge', () => {
    const form = mergeUploadRecordPatch(
      { ...base, visibility: 'PRIVATE' },
      { scheduledPublishAt: NEXT_WEEK },
      NOW,
    );

    expect(uploadFormSchema.safeParse(form).success).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';

import { createChurchSchema } from '@/schemas/dashboard/church';

import { formErrors } from './form-errors';

describe('formErrors', () => {
  it('returns nothing for valid values', () => {
    expect(
      formErrors(createChurchSchema, {
        name: 'Grace',
        slug: '',
        websiteUrl: 'https://grace.example',
      }),
    ).toBeUndefined();
  });

  // What a visitor hit on the Add Church page: a raw JSON error, four times.
  it('names each field that is wrong, once', () => {
    expect(
      formErrors(createChurchSchema, {
        name: '',
        slug: 'grace church',
        websiteUrl: 'www.grace.example',
      }),
    ).toEqual({
      fields: {
        name: 'Name is required',
        slug: 'Slug can only contain letters, numbers, underscores, and hyphens',
        websiteUrl: 'Enter the full address, starting with https://',
      },
    });
  });
});

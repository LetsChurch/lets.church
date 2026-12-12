import { describe, expect, test } from 'vitest';

import { effectiveLanguage } from './upload-language';

describe('effectiveLanguage', () => {
  test('prefers the override, then the detected language, then the channel default', () => {
    expect(
      effectiveLanguage({
        override: 'SV',
        detected: 'en',
        channelDefault: 'he',
      }),
    ).toBe('sv');
    expect(
      effectiveLanguage({
        override: null,
        detected: 'EN',
        channelDefault: 'he',
      }),
    ).toBe('en');
    expect(
      effectiveLanguage({
        override: null,
        detected: null,
        channelDefault: 'He',
      }),
    ).toBe('he');
  });

  test('is null when nothing is known, treating blanks as unset', () => {
    expect(
      effectiveLanguage({
        override: null,
        detected: null,
        channelDefault: null,
      }),
    ).toBeNull();
    expect(
      effectiveLanguage({ override: '', detected: null, channelDefault: 'sv' }),
    ).toBe('sv');
  });
});

import { describe, expect, test } from 'vitest';

import {
  SPOKEN_LANGUAGES,
  spokenLanguageName,
  spokenLanguageOptions,
  spokenLanguageSchema,
} from './spoken-languages';

describe('spoken languages', () => {
  test('accepts Whisper codes and rejects anything else', () => {
    expect(spokenLanguageSchema.parse('sv')).toBe('sv');
    expect(spokenLanguageSchema.parse('haw')).toBe('haw');
    expect(spokenLanguageSchema.safeParse('yue').success).toBe(false);
    expect(spokenLanguageSchema.safeParse('xx').success).toBe(false);
    expect(spokenLanguageSchema.safeParse('SV').success).toBe(false);
  });

  test('names every language and sorts the options by name', () => {
    const options = spokenLanguageOptions();
    expect(options).toHaveLength(SPOKEN_LANGUAGES.length);
    expect(options.find((o) => o.value === 'sv')?.label).toBe('Swedish');
    expect(spokenLanguageName('jw')).toBe('Javanese');
    const labels = options.map((o) => o.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
  });
});

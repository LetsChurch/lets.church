import { z } from 'zod';

import { languageName } from './transcript-translation';

/**
 * The languages Whisper can transcribe (faster-whisper's language codes), so
 * an upload's language can be forced to any of them. Mostly ISO 639-1; Whisper
 * also uses `haw` (Hawaiian), and `jw` for Javanese. Not `yue` (Cantonese):
 * prod's large-v2 model doesn't know it, and forcing it fails the run.
 */
export const SPOKEN_LANGUAGES = [
  'af',
  'am',
  'ar',
  'as',
  'az',
  'ba',
  'be',
  'bg',
  'bn',
  'bo',
  'br',
  'bs',
  'ca',
  'cs',
  'cy',
  'da',
  'de',
  'el',
  'en',
  'es',
  'et',
  'eu',
  'fa',
  'fi',
  'fo',
  'fr',
  'gl',
  'gu',
  'ha',
  'haw',
  'he',
  'hi',
  'hr',
  'ht',
  'hu',
  'hy',
  'id',
  'is',
  'it',
  'ja',
  'jw',
  'ka',
  'kk',
  'km',
  'kn',
  'ko',
  'la',
  'lb',
  'ln',
  'lo',
  'lt',
  'lv',
  'mg',
  'mi',
  'mk',
  'ml',
  'mn',
  'mr',
  'ms',
  'mt',
  'my',
  'ne',
  'nl',
  'nn',
  'no',
  'oc',
  'pa',
  'pl',
  'ps',
  'pt',
  'ro',
  'ru',
  'sa',
  'sd',
  'si',
  'sk',
  'sl',
  'sn',
  'so',
  'sq',
  'sr',
  'su',
  'sv',
  'sw',
  'ta',
  'te',
  'tg',
  'th',
  'tk',
  'tl',
  'tr',
  'tt',
  'uk',
  'ur',
  'uz',
  'vi',
  'yi',
  'yo',
  'zh',
] as const;

export const spokenLanguageSchema = z.enum(SPOKEN_LANGUAGES);

export type SpokenLanguage = z.infer<typeof spokenLanguageSchema>;

export function isSpokenLanguage(code: string): code is SpokenLanguage {
  return (SPOKEN_LANGUAGES as readonly string[]).includes(code);
}

/** Display name of a language code. */
export function spokenLanguageName(code: string): string {
  return languageName(code);
}

/** Select options for every spoken language, sorted by name. */
export function spokenLanguageOptions(): Array<{
  value: string;
  label: string;
}> {
  // Built once: naming each needs an Intl.DisplayNames lookup.
  options ??= SPOKEN_LANGUAGES.map((value) => ({
    value,
    label: spokenLanguageName(value),
  })).sort((a, b) => a.label.localeCompare(b.label));
  return options;
}

let options: Array<{ value: string; label: string }> | undefined;

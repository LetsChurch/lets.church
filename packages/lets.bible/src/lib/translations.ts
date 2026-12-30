/**
 * The translations the app ships, by `bible_translation` id. Code that takes a
 * translation from a request checks it against this list; build-flex-index.ts
 * must build assets for exactly these.
 */
export const TRANSLATION_IDS = ['BSB', 'MSB', 'KJV', 'WEB'] as const;

export type TranslationId = (typeof TRANSLATION_IDS)[number];

import { createHash } from 'node:crypto';

/** The language uploads and their transcripts are translated into. */
export const TRANSLATION_LANGUAGE = 'en';

export type UploadMetadata = {
  title: string | null;
  description: string | null;
  summary: string | null;
};

// Unit separator: can't occur in the text, so field boundaries stay apart.
const SEPARATOR = '\u001f';

/**
 * Hash of the original text an upload's translated metadata is made from
 * (`upload_translation.source_hash`), so an edit to any of it shows the
 * translation is stale. A missing field hashes like an empty one: neither has
 * anything to translate. `metadataSourceHashSql` in
 * activities/background/backfill-upload-translations.ts computes the same
 * value in Postgres; keep them in step.
 */
export function metadataSourceHash({
  title,
  description,
  summary,
}: UploadMetadata): string {
  return textHash(
    [title, description, summary].map((t) => t ?? '').join(SEPARATOR),
  );
}

/** sha256 hex of UTF-8 text, as Postgres's encode(sha256(convert_to(…))). */
export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The language an upload is in, for search: an editor's override, else the
 * language Whisper detected, else the channel's default. Lowercased ISO 639-1,
 * or null when none is known. `effectiveLanguageSql` in
 * activities/background/backfill-upload-translations.ts computes the same
 * value in Postgres; keep them in step.
 */
export function effectiveLanguage({
  override,
  detected,
  channelDefault,
}: {
  override: string | null;
  detected: string | null;
  channelDefault: string | null;
}): string | null {
  return (
    override?.toLowerCase() ||
    detected?.toLowerCase() ||
    channelDefault?.toLowerCase() ||
    null
  );
}

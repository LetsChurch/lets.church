/**
 * The first `max` characters, safe to store as jsonb or send as JSON: never
 * half an emoji, and no null bytes. Postgres rejects both.
 */
export function clipText(text: string, max: number): string {
  return (
    text
      .replaceAll('\0', '')
      .slice(0, max)
      // With the u flag, this matches only the halves that aren't a pair.
      .replace(/\p{Surrogate}/gu, '')
  );
}

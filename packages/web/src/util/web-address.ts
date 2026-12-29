import { httpUrlSchema } from '@/schemas/dashboard/approval';

/** What people type for a web address ("mychurch.org"), as a full URL. */
export function completeWebAddress(value: string): string {
  const trimmed = value.trim();
  // An @name isn't an address, though "https://@grace.church" would be one.
  if (
    !trimmed ||
    trimmed.startsWith('@') ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
  )
    return trimmed;
  return `https://${trimmed.replace(/^\/+/, '')}`;
}

/**
 * The message for an address the server would refuse; blank is fine. Fields
 * complete theirs on blur, so one submitted before that needs its https://.
 */
export function webAddressError(value: string | undefined): string | undefined {
  const url = value?.trim();
  if (!url) return undefined;
  return httpUrlSchema.safeParse(url).success &&
    new URL(url).hostname.includes('.')
    ? undefined
    : 'Enter a full web address, like https://example.org';
}

/**
 * The visitor's country as an ISO 3166-1 alpha-2 code, from the header
 * Cloudflare adds to proxied requests. Cloudflare reports `XX` when it has no
 * country for the address and `T1` for Tor, so neither is treated as a
 * country. Off Cloudflare (local dev) the header is absent and this is null.
 */
export function getRequestCountry(headers: Headers): string | null {
  const value = headers.get('CF-IPCountry')?.trim().toUpperCase();
  if (!value || !/^[A-Z]{2}$/.test(value)) return null;
  if (value === 'XX' || value === 'T1') return null;
  return value;
}

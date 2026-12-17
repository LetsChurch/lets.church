const REDACTED_KEYS = new Set([
  // A push subscription (endpoint URL and keys): enough to message the device.
  'auth',
  'endpoint',
  'p256dh',
  'authorization',
  // Two-factor codes (TOTP or recovery) and WebAuthn responses.
  'code',
  'confirmpassword',
  'cookie',
  'csv',
  'currentpassword',
  'donoremail',
  'donorname',
  'email',
  'fullname',
  'hcaptchatoken',
  'identifier',
  'mappingcsv',
  'name',
  'newpassword',
  'password',
  'planscsv',
  'linkscsv',
  // A signed list of search results (search.recordShown).
  'receipt',
  'refreshtoken',
  'response',
  'secret',
  'streamkey',
  'token',
]);

export function redactLogInput(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.map((entry) => redactLogInput(entry, depth + 1));
  }
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      REDACTED_KEYS.has(key.toLowerCase())
        ? '[REDACTED]'
        : redactLogInput(entry, depth + 1),
    ]),
  );
}

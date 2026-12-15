import { createHash, randomBytes } from 'node:crypto';

// Crockford base32, lowercase: no i, l, o or u, so a code read off paper
// can't be mistyped as a lookalike. 32 symbols, so 5 random bits pick one
// with no bias.
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const CODE_LENGTH = 10; // 50 bits
export const RECOVERY_CODE_COUNT = 10;

/** A fresh recovery code, shown as `xxxxx-xxxxx`. */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let code = '';
  for (const byte of bytes) {
    code += ALPHABET[byte & 31];
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  return Array.from({ length: count }, generateRecoveryCode);
}

/**
 * The canonical form of a typed recovery code: lowercase, separators
 * dropped, and the lookalikes Crockford base32 leaves out read as the
 * symbols they resemble. Null when it can't be a recovery code.
 */
export function normalizeRecoveryCode(input: string): string | null {
  const code = input
    .toLowerCase()
    .replaceAll(/[\s-]/g, '')
    .replaceAll('o', '0')
    .replaceAll(/[il]/g, '1');
  if (code.length !== CODE_LENGTH) return null;
  for (const char of code) {
    if (!ALPHABET.includes(char)) return null;
  }
  return code;
}

/**
 * Recovery codes carry 50 random bits, so a plain SHA-256 is enough to keep
 * the stored form useless; a slow password hash would add nothing.
 */
export function hashRecoveryCode(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex');
}

/** A six-digit authenticator code, spaces allowed; null otherwise. */
export function parseTotpCode(input: string): string | null {
  const code = input.replaceAll(/\s/g, '');
  return /^\d{6}$/.test(code) ? code : null;
}

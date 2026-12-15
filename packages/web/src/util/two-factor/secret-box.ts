import {
  decryptWithKeyring,
  encryptWithKeyring,
  type Keyring,
  parseKeyring,
} from '@letschurch/util/server/encrypted-payload';
import type { EncryptedPayload } from '@letschurch/util/server/encrypted-payload-types';

/**
 * TOTP secrets get a keyring of their own, separate from the key that
 * protects email payloads, so either can be rotated without the other.
 * Format: `<key-id>:<32-byte-base64url-key>[,<older-id>:<older-key>...]`.
 * The first key encrypts; the rest only decrypt, and a secret under one of
 * them is re-encrypted with the first on its next successful use.
 */
export const TWO_FACTOR_ENCRYPTION_KEYS_ENV = 'TWO_FACTOR_ENCRYPTION_KEYS';

let cached: { value: string | undefined; keyring: Keyring } | null = null;

function keyring(): Keyring {
  const value = process.env[TWO_FACTOR_ENCRYPTION_KEYS_ENV];
  if (!cached || cached.value !== value) {
    cached = {
      value,
      keyring: parseKeyring(value, TWO_FACTOR_ENCRYPTION_KEYS_ENV),
    };
  }
  return cached.keyring;
}

// Binds each ciphertext to its owner, so a secret copied onto another
// account's row doesn't decrypt.
const context = (appUserId: string) => `totp-secret:${appUserId}`;

export function encryptTotpSecret(
  appUserId: string,
  secret: string,
): EncryptedPayload {
  return encryptWithKeyring(secret, keyring(), context(appUserId));
}

/** The secret, and whether it should be re-encrypted with the active key. */
export function decryptTotpSecret(
  appUserId: string,
  stored: EncryptedPayload,
): { secret: string; stale: boolean } {
  const ring = keyring();
  return {
    secret: decryptWithKeyring(stored, ring, context(appUserId)),
    stale: stored.keyId !== ring.active.keyId,
  };
}

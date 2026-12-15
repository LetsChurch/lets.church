import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import type { EncryptedPayload } from './encrypted-payload-types';

export const PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV =
  'PASSWORDLESS_EMAIL_ENCRYPTION_KEY';

const VERSION = 1 as const;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

type ParsedKey = {
  keyId: string;
  key: Buffer;
};

function invalidKeyConfiguration(
  name = PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV,
): never {
  throw new Error(`${name} must be <key-id>:<32-byte-base64url-key>`);
}

function decodeBase64Url(value: string, bytes: number): Buffer {
  if (!BASE64URL_PATTERN.test(value)) {
    throw new Error('Invalid encrypted payload');
  }

  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== bytes || decoded.toString('base64url') !== value) {
    throw new Error('Invalid encrypted payload');
  }
  return decoded;
}

function parseKey(
  secret: string | undefined,
  name = PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV,
): ParsedKey {
  if (!secret) invalidKeyConfiguration(name);

  const separator = secret.indexOf(':');
  if (separator <= 0 || separator !== secret.lastIndexOf(':')) {
    invalidKeyConfiguration(name);
  }

  const keyId = secret.slice(0, separator);
  const encodedKey = secret.slice(separator + 1);
  if (!KEY_ID_PATTERN.test(keyId) || !BASE64URL_PATTERN.test(encodedKey)) {
    invalidKeyConfiguration(name);
  }

  const key = Buffer.from(encodedKey, 'base64url');
  if (key.length !== KEY_BYTES || key.toString('base64url') !== encodedKey) {
    invalidKeyConfiguration(name);
  }
  return { keyId, key };
}

function additionalData(version: number, keyId: string): Buffer {
  return Buffer.from(JSON.stringify([version, keyId]));
}
export function validateEncryptedPayloadKey(
  secret = process.env[PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV],
): void {
  parseKey(secret);
}

export function encryptPayload(
  plaintext: string,
  secret = process.env[PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV],
): EncryptedPayload {
  const { keyId, key } = parseKey(secret);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(additionalData(VERSION, keyId));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);

  return {
    version: VERSION,
    keyId,
    nonce: nonce.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
  };
}

export function decryptPayload(
  payload: EncryptedPayload,
  secret = process.env[PASSWORDLESS_EMAIL_ENCRYPTION_KEY_ENV],
): string {
  const { keyId, key } = parseKey(secret);

  try {
    if (
      payload.version !== VERSION ||
      payload.keyId !== keyId ||
      !KEY_ID_PATTERN.test(payload.keyId)
    ) {
      throw new Error('Invalid encrypted payload');
    }

    const nonce = decodeBase64Url(payload.nonce, NONCE_BYTES);
    const tag = decodeBase64Url(payload.tag, TAG_BYTES);
    if (!BASE64URL_PATTERN.test(payload.ciphertext)) {
      throw new Error('Invalid encrypted payload');
    }
    const ciphertext = Buffer.from(payload.ciphertext, 'base64url');
    if (ciphertext.toString('base64url') !== payload.ciphertext) {
      throw new Error('Invalid encrypted payload');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(additionalData(payload.version, payload.keyId));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new Error('Invalid encrypted payload');
  }
}

// --- Keyrings ---------------------------------------------------------------
//
// A keyring is a comma-separated list of <key-id>:<32-byte-base64url-key>.
// The first key encrypts; every key decrypts the payloads written under its
// id. Rotating adds a new key at the front and keeps the old ones until
// nothing is stored under them any more. The additional authenticated data
// also carries a caller-chosen context (for example the row's owner), so a
// payload copied to another row fails to decrypt.

export type Keyring = { active: ParsedKey; byId: Map<string, Buffer> };

export function parseKeyring(value: string | undefined, name: string): Keyring {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(
      `${name} must be a comma-separated list of <key-id>:<32-byte-base64url-key>, the first one active`,
    );
  }
  const byId = new Map<string, Buffer>();
  const parsed = entries.map((entry) => parseKey(entry, name));
  for (const { keyId, key } of parsed) {
    if (byId.has(keyId)) throw new Error(`${name} lists key id ${keyId} twice`);
    byId.set(keyId, key);
  }
  return { active: parsed[0]!, byId };
}

function keyringData(keyId: string, context: string): Buffer {
  return Buffer.from(JSON.stringify([VERSION, keyId, context]));
}

export function encryptWithKeyring(
  plaintext: string,
  keyring: Keyring,
  context: string,
): EncryptedPayload {
  const { keyId, key } = keyring.active;
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(keyringData(keyId, context));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  return {
    version: VERSION,
    keyId,
    nonce: nonce.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
  };
}

export function decryptWithKeyring(
  payload: EncryptedPayload,
  keyring: Keyring,
  context: string,
): string {
  try {
    const key =
      payload.version === VERSION && KEY_ID_PATTERN.test(payload.keyId)
        ? keyring.byId.get(payload.keyId)
        : undefined;
    if (!key) throw new Error('Invalid encrypted payload');

    const nonce = decodeBase64Url(payload.nonce, NONCE_BYTES);
    const tag = decodeBase64Url(payload.tag, TAG_BYTES);
    if (!BASE64URL_PATTERN.test(payload.ciphertext)) {
      throw new Error('Invalid encrypted payload');
    }
    const ciphertext = Buffer.from(payload.ciphertext, 'base64url');
    if (ciphertext.toString('base64url') !== payload.ciphertext) {
      throw new Error('Invalid encrypted payload');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(keyringData(payload.keyId, context));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new Error('Invalid encrypted payload');
  }
}

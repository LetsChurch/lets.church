import type { AuthenticationExtensionsClientOutputs } from '@simplewebauthn/server';
import { z } from 'zod';

// WebAuthn responses come straight from the browser. Only their shape and
// size are checked here; @simplewebauthn/server verifies the contents.
const b64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

// Free-form: browsers add transport names over time, and an unknown one must
// not fail a registration.
const transports = z
  .array(z.string().regex(/^[a-z-]{1,32}$/))
  .max(8)
  .optional();

// Extension outputs are only passed through to the verifier, which ignores
// what it doesn't understand; cap their serialized size.
const extensionResults = z.custom<AuthenticationExtensionsClientOutputs>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    JSON.stringify(value).length <= 4_096,
);

export const registrationResponseSchema = z.object({
  id: b64url(1_024),
  rawId: b64url(1_024),
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: extensionResults,
  response: z.object({
    clientDataJSON: b64url(8_192),
    attestationObject: b64url(65_536),
    authenticatorData: b64url(8_192).optional(),
    transports,
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: b64url(4_096).optional(),
  }),
});

export const authenticationResponseSchema = z.object({
  id: b64url(1_024),
  rawId: b64url(1_024),
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: extensionResults,
  response: z.object({
    clientDataJSON: b64url(8_192),
    authenticatorData: b64url(8_192),
    signature: b64url(4_096),
    userHandle: b64url(512).optional(),
  }),
});

export const passkeyNameSchema = z.string().trim().min(1).max(100);

/** A TOTP code or a recovery code, as typed. */
export const twoFactorCodeSchema = z.string().trim().min(6).max(32);

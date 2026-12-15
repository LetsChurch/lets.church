import { useSyncExternalStore } from 'react';

/** Browser-side passkey helpers; @simplewebauthn/browser loads on demand. */

const noop = () => () => {};

/**
 * Whether this browser can use passkeys. False during SSR and the first
 * client render, so the server markup and hydration agree.
 */
export function usePasskeySupport() {
  return useSyncExternalStore(
    noop,
    () => typeof window !== 'undefined' && 'PublicKeyCredential' in window,
    () => false,
  );
}

/** The message to show when the browser's passkey prompt fails. */
export function passkeyErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return 'The passkey prompt was closed or timed out. Try again when you’re ready.';
  }
  if (name === 'InvalidStateError') {
    return 'This passkey is already registered to your account.';
  }
  return 'Your browser couldn’t use a passkey. Try again, or use another way to sign in.';
}

export async function getPasskeyAssertion(
  optionsJSON: Parameters<
    typeof import('@simplewebauthn/browser').startAuthentication
  >[0]['optionsJSON'],
) {
  const { startAuthentication } = await import('@simplewebauthn/browser');
  return startAuthentication({ optionsJSON });
}

export async function createPasskeyCredential(
  optionsJSON: Parameters<
    typeof import('@simplewebauthn/browser').startRegistration
  >[0]['optionsJSON'],
) {
  const { startRegistration } = await import('@simplewebauthn/browser');
  return startRegistration({ optionsJSON });
}

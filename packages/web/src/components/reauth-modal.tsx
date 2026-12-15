import { IconKey } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { LcModal, ModalHeader } from '@/components/lc-modal';
import { Button, PasswordInput, Text, TextInput } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import {
  getPasskeyAssertion,
  passkeyErrorMessage,
  usePasskeySupport,
} from '@/util/passkey-client';

/** A change the server refused until the user confirms it's them. */
export const needsReauth = (data: object): boolean => 'reauthRequired' in data;

/**
 * For a component whose changes may need a recent sign-in: call
 * `requireReauth(retry)` when the server answers `reauthRequired`, and render
 * `modal`; once the user confirms it's them, `retry` runs.
 */
export function useReauth(returnTo?: string) {
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const requireReauth = (next: () => void) => setRetry(() => next);
  const modal = (
    <ReauthModal
      open={retry !== null}
      onClose={() => setRetry(null)}
      onConfirmed={() => {
        const run = retry;
        setRetry(null);
        run?.();
      }}
      returnTo={returnTo}
    />
  );
  return { requireReauth, modal };
}

/**
 * Asks the user to confirm it's them before a sensitive account change, with
 * whatever they have: a passkey, an authenticator or recovery code, their
 * password. Signing in again also works, and is the only way for an account
 * with none of those.
 */
export function ReauthModal({
  open,
  onClose,
  onConfirmed,
  returnTo = '/dashboard/account/security',
}: {
  open: boolean;
  onClose: () => void;
  onConfirmed: () => void;
  /** Where "sign in again" comes back to. */
  returnTo?: string;
}) {
  const trpc = useTRPC();
  const passkeySupported = usePasskeySupport();
  const methods = useQuery({
    ...trpc.twoFactor.reauthMethods.queryOptions(),
    enabled: open,
  });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<
    'password' | 'code' | 'passkey' | null
  >(null);
  const reauthMutation = useMutation(
    trpc.twoFactor.reauthenticate.mutationOptions(),
  );
  const passkeyOptionsMutation = useMutation(
    trpc.twoFactor.reauthPasskeyOptions.mutationOptions(),
  );
  const passkeyVerifyMutation = useMutation(
    trpc.twoFactor.reauthenticateWithPasskey.mutationOptions(),
  );

  const reset = () => {
    setPassword('');
    setCode('');
    setError(null);
    setPending(null);
  };
  const close = () => {
    reset();
    onClose();
  };

  const run = async (
    which: 'password' | 'code' | 'passkey',
    attempt: () => Promise<string | null>,
  ) => {
    setError(null);
    setPending(which);
    try {
      const message = await attempt();
      if (message) {
        setError(message);
        return;
      }
      reset();
      onConfirmed();
    } catch {
      setError('Something went wrong. Try again.');
    } finally {
      setPending(null);
    }
  };

  const withPassword = () =>
    run('password', async () => {
      const result = await reauthMutation.mutateAsync({
        method: 'password',
        password,
      });
      return result.error === false ? null : result.error;
    });
  const withCode = () =>
    run('code', async () => {
      const result = await reauthMutation.mutateAsync({ method: 'code', code });
      return result.error === false ? null : result.error;
    });
  const withPasskey = () =>
    run('passkey', async () => {
      const issued = await passkeyOptionsMutation.mutateAsync();
      if (issued.error !== false) return issued.error;
      let response;
      try {
        response = await getPasskeyAssertion(issued.options);
      } catch (e) {
        return passkeyErrorMessage(e);
      }
      const result = await passkeyVerifyMutation.mutateAsync({
        challengeId: issued.challengeId,
        response,
      });
      return result.error === false ? null : result.error;
    });

  // A new session counts as freshly signed in.
  const signInAgain = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    window.location.assign(
      `/auth/login?redirect=${encodeURIComponent(returnTo)}`,
    );
  };

  const m = methods.data;
  const codeLabel = m?.totp
    ? 'Authenticator or recovery code'
    : 'Recovery code';

  return (
    <LcModal.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <LcModal.Portal>
        <LcModal.Backdrop />
        <LcModal.Popup size="md">
          <ModalHeader title="Confirm it’s you" />
          <div className="flex flex-col gap-4">
            <Text size="sm">
              This change needs a recent sign-in. Confirm it’s you to continue.
            </Text>
            {error ? (
              <Text size="sm" c="red" role="alert">
                {error}
              </Text>
            ) : null}
            {m?.passkey && passkeySupported ? (
              <Button
                variant="light"
                leftSection={<IconKey size={16} />}
                loading={pending === 'passkey'}
                onClick={() => void withPasskey()}
              >
                Use a passkey
              </Button>
            ) : null}
            {m?.totp || m?.recoveryCodes ? (
              <form
                className="flex items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void withCode();
                }}
              >
                <TextInput
                  className="flex-1"
                  label={codeLabel}
                  value={code}
                  onChange={(e) => setCode(e.currentTarget.value)}
                  autoComplete="one-time-code"
                  required
                />
                <Button type="submit" loading={pending === 'code'}>
                  Confirm
                </Button>
              </form>
            ) : null}
            {m?.password ? (
              <form
                className="flex items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void withPassword();
                }}
              >
                <PasswordInput
                  className="flex-1"
                  label="Password"
                  value={password}
                  onChange={(e) => setPassword(e.currentTarget.value)}
                  autoComplete="current-password"
                  required
                />
                <Button type="submit" loading={pending === 'password'}>
                  Confirm
                </Button>
              </form>
            ) : null}
            <Text size="sm" c="dimmed">
              Or{' '}
              <button
                type="button"
                className="cursor-pointer underline"
                onClick={() => void signInAgain()}
              >
                sign in again
              </button>
              .
            </Text>
          </div>
        </LcModal.Popup>
      </LcModal.Portal>
    </LcModal.Root>
  );
}

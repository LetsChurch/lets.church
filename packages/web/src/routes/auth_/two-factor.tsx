import { IconInfoCircle, IconKey } from '@tabler/icons-react';
import { useMutation, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';

import { Alert, Button, Text, TextInput } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import {
  getPasskeyAssertion,
  passkeyErrorMessage,
  usePasskeySupport,
} from '@/util/passkey-client';
import { safeRedirect } from '@/util/safe-redirect';

export const Route = createFileRoute('/auth_/two-factor')({
  component: TwoFactorRoute,
  validateSearch: z.object({ redirect: z.string().optional() }),
  beforeLoad: async ({ context, search }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (hasSession) {
      const destination = safeRedirect(search.redirect);
      throw destination
        ? redirect({ href: destination })
        : redirect({ to: '/' });
    }
    // No pending sign-in (expired, or never started): start over.
    const challenge = await context.queryClient.fetchQuery({
      ...context.trpc.auth.getTwoFactorChallenge.queryOptions(),
      staleTime: 0,
    });
    if (!challenge) {
      throw redirect({
        to: '/auth/login',
        search: search.redirect ? { redirect: search.redirect } : {},
      });
    }
  },
});

function TwoFactorRoute() {
  const trpc = useTRPC();
  const { redirect: redirectTo } = Route.useSearch();
  const { data: challenge } = useSuspenseQuery(
    trpc.auth.getTwoFactorChallenge.queryOptions(),
  );
  const passkeySupported = usePasskeySupport();
  const [code, setCode] = useState('');
  const [usingRecoveryCode, setUsingRecoveryCode] = useState(() =>
    Boolean(challenge && !challenge.totp && !challenge.passkey),
  );
  const [error, setError] = useState<string | null>(null);
  const [passkeyPending, setPasskeyPending] = useState(false);

  const finish = async () => {
    // A full navigation, so a server route (e.g. /oidc/authorize) resumes.
    // It reloads every query too, so none is invalidated first: anon-only
    // ones like getTwoFactorChallenge would now fail and retry for seconds.
    window.location.assign(safeRedirect(redirectTo) ?? '/');
  };

  const codeMutation = useMutation(
    trpc.auth.verifyTwoFactorCode.mutationOptions({
      onSuccess: async (data) => {
        if (data.error !== false) {
          setError(data.error);
          return;
        }
        await finish();
      },
      onError: () => setError('Something went wrong. Try again.'),
    }),
  );
  const passkeyOptionsMutation = useMutation(
    trpc.auth.twoFactorPasskeyOptions.mutationOptions(),
  );
  const passkeyVerifyMutation = useMutation(
    trpc.auth.verifyTwoFactorPasskey.mutationOptions(),
  );
  const cancelMutation = useMutation(
    trpc.auth.cancelTwoFactor.mutationOptions(),
  );

  const confirmWithPasskey = async () => {
    setError(null);
    setPasskeyPending(true);
    try {
      const issued = await passkeyOptionsMutation.mutateAsync();
      if (issued.error !== false) {
        setError(issued.error);
        return;
      }
      let response;
      try {
        response = await getPasskeyAssertion(issued.options);
      } catch (e) {
        setError(passkeyErrorMessage(e));
        return;
      }
      const result = await passkeyVerifyMutation.mutateAsync({
        challengeId: issued.challengeId,
        response,
      });
      if (result.error !== false) {
        setError(result.error);
        return;
      }
      await finish();
    } catch {
      setError('Something went wrong. Try again.');
    } finally {
      setPasskeyPending(false);
    }
  };

  // The pending sign-in lasts 10 minutes; a refetch after that (window
  // focus, a mutation) finds none, so say so rather than render nothing.
  if (!challenge) {
    return (
      <div className="border-fancy-pants rounded-lg bg-white p-5 shadow-sm dark:bg-zinc-900">
        <Text size="lg" fw={600}>
          Your sign-in expired
        </Text>
        <Text size="sm" c="dimmed" className="mt-[4px]">
          For your security, the second step has to be finished within 10
          minutes. Sign in again to continue.
        </Text>
        <Button
          component={Link}
          to="/auth/login"
          search={redirectTo ? { redirect: redirectTo } : {}}
          fullWidth
          className="mt-5"
        >
          Sign in again
        </Button>
      </div>
    );
  }

  return (
    <div className="border-fancy-pants rounded-lg bg-white p-5 shadow-sm dark:bg-zinc-900">
      <Text size="lg" fw={600}>
        Two-factor authentication
      </Text>
      <Text size="sm" c="dimmed" className="mt-[4px]">
        {usingRecoveryCode
          ? 'Enter one of the recovery codes you saved when you set up two-factor authentication. Each code works once.'
          : challenge.totp
            ? 'Enter the six-digit code from your authenticator app.'
            : 'Confirm it’s you with your passkey.'}
      </Text>

      {error ? (
        <Alert
          title="Couldn’t sign in"
          icon={<IconInfoCircle />}
          color="red"
          withCloseButton
          onClose={() => setError(null)}
          className="mt-4"
        >
          {error}
        </Alert>
      ) : null}

      {challenge.totp || usingRecoveryCode ? (
        <form
          className="mt-5 flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            codeMutation.mutate({ code });
          }}
        >
          <TextInput
            label={usingRecoveryCode ? 'Recovery code' : 'Authentication code'}
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            autoComplete={usingRecoveryCode ? 'off' : 'one-time-code'}
            inputMode={usingRecoveryCode ? 'text' : 'numeric'}
            placeholder={usingRecoveryCode ? 'xxxxx-xxxxx' : '123456'}
            autoFocus
            required
            spellCheck={false}
            autoCapitalize="none"
          />
          <Button type="submit" fullWidth loading={codeMutation.isPending}>
            Verify
          </Button>
        </form>
      ) : null}

      <div className="mt-4 flex flex-col gap-3">
        {challenge.passkey && passkeySupported && !usingRecoveryCode ? (
          <Button
            variant={challenge.totp ? 'light' : 'filled'}
            fullWidth
            leftSection={<IconKey size={16} />}
            loading={passkeyPending}
            onClick={() => void confirmWithPasskey()}
          >
            Use a passkey
          </Button>
        ) : null}
        {challenge.recoveryCodes ? (
          <Button
            variant="subtle"
            fullWidth
            onClick={() => {
              setError(null);
              setCode('');
              setUsingRecoveryCode((value) => !value);
            }}
          >
            {usingRecoveryCode
              ? 'Use your authenticator or passkey instead'
              : 'Use a recovery code'}
          </Button>
        ) : null}
        <Text size="sm" ta="center" c="dimmed">
          <Link
            to="/auth/login"
            search={redirectTo ? { redirect: redirectTo } : {}}
            onClick={() => cancelMutation.mutate()}
            className="underline"
          >
            Sign in as someone else
          </Link>
        </Text>
      </div>
    </div>
  );
}

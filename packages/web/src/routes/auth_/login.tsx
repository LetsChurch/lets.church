import { IconInfoCircle, IconKey } from '@tabler/icons-react';
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import {
  createFileRoute,
  Link,
  redirect,
  useRouter,
} from '@tanstack/react-router';
import { useState } from 'react';

import { Alert, Button, Text } from '@/components/ui';
import { submitWithCaptcha, useAppForm } from '@/components/ui/form';
import { loginSchema } from '@/schemas/auth';
import { useTRPC } from '@/trpc/react';
import { oidcClientNameFromRedirect } from '@/util/oidc/client-names';
import {
  getPasskeyAssertion,
  passkeyErrorMessage,
  usePasskeySupport,
} from '@/util/passkey-client';
import { isVerifyEmailRedirect, safeRedirect } from '@/util/safe-redirect';

export const Route = createFileRoute('/auth_/login')({
  component: LoginRoute,
  validateSearch: (search: Record<string, unknown>): { redirect?: string } =>
    typeof search.redirect === 'string' ? { redirect: search.redirect } : {},
  beforeLoad: async ({ context, search }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (hasSession) {
      const dest = safeRedirect(search.redirect);
      // The destination may be a server route (e.g. /oidc/authorize); use a hard
      // redirect so the request actually hits the server handler.
      throw dest ? redirect({ href: dest }) : redirect({ to: '/' });
    }
  },
  loader: ({ context: { queryClient, trpc } }) =>
    queryClient.ensureQueryData(trpc.common.getClientEnv.queryOptions()),
});

function LoginRoute() {
  const [error, setError] = useState<string | false>(false);
  const [captchaRequired, setCaptchaRequired] = useState(false);

  const router = useRouter();
  const { redirect: redirectTo } = Route.useSearch();
  // When this login is the start of an OIDC sign-in for a first-party app (e.g.
  // lets.bible), name it so the cross-site handoff isn't a jarring, contextless
  // "Let's Church" page.
  const clientName = oidcClientNameFromRedirect(redirectTo);
  const confirmingEmail = isVerifyEmailRedirect(redirectTo);
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data: env } = useSuspenseQuery(
    trpc.common.getClientEnv.queryOptions(),
  );

  const passkeySupported = usePasskeySupport();
  const [passkeyPending, setPasskeyPending] = useState(false);
  const passkeyOptionsMutation = useMutation(
    trpc.auth.passkeySignInOptions.mutationOptions(),
  );
  const passkeyVerifyMutation = useMutation(
    trpc.auth.verifyPasskeySignIn.mutationOptions(),
  );

  const signInWithPasskey = async () => {
    setError(false);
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
      await queryClient.invalidateQueries();
      // A full navigation, so a server route (e.g. /oidc/authorize) resumes.
      window.location.assign(safeRedirect(redirectTo) ?? '/');
    } catch {
      setError('Error signing in, please try again!');
    } finally {
      setPasskeyPending(false);
    }
  };

  const loginMutation = useMutation(
    trpc.auth.login.mutationOptions({
      onSuccess: async (data) => {
        if (data.error !== false) {
          setError(data.error);
          form.setFieldValue('hcaptchaToken', '');
          // The server asks for a CAPTCHA only once sign-in looks risky.
          if ('captchaRequired' in data && data.captchaRequired) {
            setCaptchaRequired(true);
          }
          return;
        }

        if (data.twoFactorRequired) {
          await router.navigate({
            to: '/auth/two-factor',
            search: redirectTo ? { redirect: redirectTo } : {},
          });
          return;
        }

        // Logging in changes the authenticated identity, so every cached query
        // may now be wrong (session, current user, follows, ratings, dashboard
        // data, …). Invalidate the whole cache so active queries refetch and
        // loaders re-run against the new session. router.invalidate() alone
        // only re-runs loaders, which read through fetchQuery — and the default
        // staleTime would otherwise keep the logged-out session data "fresh",
        // leaving the UI (e.g. the header's login button) stuck.
        await queryClient.invalidateQueries();

        // If we arrived here with a redirect target (e.g. an OIDC authorize
        // request), send the user back with a full navigation so the server
        // route can resume the flow.
        const dest = safeRedirect(redirectTo);
        if (dest) {
          window.location.assign(dest);
          return;
        }

        await router.invalidate();
        await router.navigate({ to: '/' });
      },
      onError: () => {
        setError('Error signing in, please try again!');
        form.setFieldValue('hcaptchaToken', '');
      },
    }),
  );

  const form = useAppForm({
    defaultValues: {
      id: '',
      password: '',
      hcaptchaToken: '',
    },
    validators: {
      onSubmit: loginSchema,
    },
    onSubmit: async ({ value }) => {
      loginMutation.mutate(value);
    },
  });

  return (
    <div className="border-fancy-pants rounded-lg bg-white p-5 shadow-sm dark:bg-zinc-900">
      <Text size="lg" fw={600}>
        Sign in to your account
      </Text>
      {clientName ? (
        <Text size="sm" c="dimmed" className="mt-[4px]">
          to continue to {clientName}
        </Text>
      ) : null}
      {confirmingEmail ? (
        <Text size="sm" c="dimmed" className="mt-[4px]">
          to confirm your email address. No password? Choose &ldquo;Email me a
          sign-in link&rdquo; and enter the address your account uses now.
        </Text>
      ) : null}

      {error ? (
        <Alert
          title="Error"
          icon={<IconInfoCircle />}
          color="red"
          withCloseButton
          onClose={() => setError(false)}
          className="mt-4 mb-4"
        >
          {error}
        </Alert>
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void submitWithCaptcha(form);
        }}
        method="post"
      >
        <div className="mt-5 flex flex-col gap-4">
          <form.AppField name="id">
            {(field) => (
              <field.TextInputField label="Email or username" required />
            )}
          </form.AppField>

          <form.AppField name="password">
            {(field) => <field.PasswordInputField label="Password" required />}
          </form.AppField>

          {captchaRequired ? (
            <div className="flex flex-col items-center gap-4">
              <form.AppField name="hcaptchaToken">
                {(field) => (
                  <field.HCaptchaField sitekey={env.HCAPTCHA_SITE_KEY} />
                )}
              </form.AppField>
            </div>
          ) : null}
        </div>

        <div className="mt-4 flex flex-col gap-4">
          <form.AppForm>
            <form.SubmitButton label="Submit" />
          </form.AppForm>
          {passkeySupported ? (
            <Button
              variant="light"
              fullWidth
              leftSection={<IconKey size={16} />}
              loading={passkeyPending}
              onClick={() => void signInWithPasskey()}
            >
              Sign in with a passkey
            </Button>
          ) : null}
          <Button
            component={Link}
            to="/auth/email-sign-in"
            search={redirectTo ? { redirect: redirectTo } : {}}
            variant="light"
            fullWidth
          >
            Email me a sign-in link
          </Button>
          <Text size="sm" ta="center" c="dimmed">
            Don't have an account?{' '}
            <Link
              to="/auth/register"
              style={{ textDecoration: 'none', color: 'inherit' }}
            >
              <Text component="span" c="blue" style={{ cursor: 'pointer' }}>
                Register here
              </Text>
            </Link>
          </Text>
          <Text size="sm" ta="center" c="dimmed">
            Forgot your password?{' '}
            <Link
              to="/auth/forgot-password"
              style={{ textDecoration: 'none', color: 'inherit' }}
            >
              <Text component="span" c="blue" style={{ cursor: 'pointer' }}>
                Reset it here
              </Text>
            </Link>
          </Text>
        </div>
      </form>
    </div>
  );
}

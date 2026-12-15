import {
  IconCheck,
  IconCopy,
  IconDownload,
  IconKey,
  IconTrash,
} from '@tabler/icons-react';
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { useState } from 'react';

import { LcModal, ModalHeader } from '@/components/lc-modal';
import { needsReauth, ReauthModal } from '@/components/reauth-modal';
import { ActionIcon, Badge, Button, Text, TextInput } from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import { useAbortController } from '@/hooks/use-abort-controller';
import { useTRPC } from '@/trpc/react';
import { abortableSetTimeout } from '@/util/abortable-timeout';
import { formatDate } from '@/util/format';
import {
  createPasskeyCredential,
  passkeyErrorMessage,
  usePasskeySupport,
} from '@/util/passkey-client';

/**
 * Two-factor settings: an authenticator app (TOTP), passkeys, and the
 * recovery codes that stand in for either. Adding the first factor turns
 * two-factor on and shows the recovery codes once.
 */
export function TwoFactorPanel() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data: status } = useSuspenseQuery(
    trpc.twoFactor.status.queryOptions(),
  );
  const [totpSetup, setTotpSetup] = useState<TotpSetup | null>(null);
  const [passkeyAddOpen, setPasskeyAddOpen] = useState(false);
  // What to run again once the user has confirmed it's them.
  const [reauthRetry, setReauthRetry] = useState<(() => void) | null>(null);
  const requireReauth = (retry: () => void) => setReauthRetry(() => retry);
  // Held only in component state: once the dialog closes, they're gone.
  const [recoveryCodes, setRecoveryCodes] = useState<Array<string> | null>(
    null,
  );

  const refresh = () =>
    queryClient.invalidateQueries(trpc.twoFactor.status.queryFilter());

  // Started from the button, not on mount, so each click makes exactly one
  // fresh secret.
  const startTotpMutation = useMutation(
    trpc.twoFactor.startTotpSetup.mutationOptions({
      onSuccess: (data) => {
        if (needsReauth(data)) {
          requireReauth(() => startTotpMutation.mutate());
          return;
        }
        if (data.error !== false) {
          showFailure({ title: 'Error', message: data.error });
          return;
        }
        setTotpSetup(data);
      },
      onError: (error) =>
        showFailure({ title: 'Error', message: error.message }),
    }),
  );

  const removePasskeyMutation = useMutation(
    trpc.twoFactor.removePasskey.mutationOptions({
      onSuccess: async (data, variables) => {
        if (needsReauth(data)) {
          requireReauth(() => removePasskeyMutation.mutate(variables));
          return;
        }
        if (data.error !== false) {
          showFailure({ title: 'Error', message: data.error });
          return;
        }
        showSuccess({ title: 'Passkey removed', message: '' });
        await refresh();
      },
      onError: (error) =>
        showFailure({ title: 'Error', message: error.message }),
    }),
  );
  const removeTotpMutation = useMutation(
    trpc.twoFactor.removeTotp.mutationOptions({
      onSuccess: async (data) => {
        if (needsReauth(data)) {
          requireReauth(() => removeTotpMutation.mutate());
          return;
        }
        if (data.error !== false) {
          showFailure({ title: 'Error', message: data.error });
          return;
        }
        showSuccess({ title: 'Authenticator app removed', message: '' });
        await refresh();
      },
      onError: (error) =>
        showFailure({ title: 'Error', message: error.message }),
    }),
  );
  const regenerateMutation = useMutation(
    trpc.twoFactor.regenerateRecoveryCodes.mutationOptions({
      onSuccess: async (data) => {
        if (needsReauth(data)) {
          requireReauth(() => regenerateMutation.mutate());
          return;
        }
        if (data.error !== false) {
          showFailure({ title: 'Error', message: data.error });
          return;
        }
        setRecoveryCodes(data.recoveryCodes);
        await refresh();
      },
      onError: (error) =>
        showFailure({ title: 'Error', message: error.message }),
    }),
  );

  const lastFactor = status.passkeys + (status.totp ? 1 : 0) === 1;
  const lastFactorWarning = lastFactor
    ? ' This is your only second factor, so two-factor authentication will turn off and your recovery codes will stop working.'
    : '';

  const confirmRemovePasskey = (passkey: { id: string; name: string }) => {
    modals.openConfirmModal({
      title: 'Remove passkey',
      children: `Remove "${passkey.name}"? You won't be able to sign in with it anymore.${lastFactorWarning}`,
      labels: { confirm: 'Remove', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => removePasskeyMutation.mutate({ id: passkey.id }),
    });
  };

  const confirmRemoveTotp = () => {
    modals.openConfirmModal({
      title: 'Remove authenticator app',
      children: `Codes from your authenticator app will stop working.${lastFactorWarning}`,
      labels: { confirm: 'Remove', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => removeTotpMutation.mutate(),
    });
  };

  const confirmRegenerate = () => {
    modals.openConfirmModal({
      title: 'Make new recovery codes',
      children:
        'Your current recovery codes will stop working, including any you haven’t used yet.',
      labels: { confirm: 'Make new codes', cancel: 'Cancel' },
      onConfirm: () => regenerateMutation.mutate(),
    });
  };

  return (
    <div className="dashboard-panel p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Text fw={500}>Two-factor authentication</Text>
            <Badge color={status.enabled ? 'green' : 'gray'} size="sm">
              {status.enabled ? 'On' : 'Off'}
            </Badge>
          </div>
          <Text size="sm" c="dimmed" className="mt-[4px]">
            When it’s on, signing in with your password or an email link also
            asks for a code from your authenticator app or a passkey.
          </Text>
        </div>
      </div>

      <ul className="flex flex-col divide-y divide-zinc-200 dark:divide-zinc-800">
        <li className="flex flex-wrap items-center justify-between gap-4 py-3 first:pt-0">
          <div className="min-w-0">
            <Text fw={500}>Authenticator app</Text>
            <Text size="sm" c="dimmed" className="mt-[2px]">
              {status.totp
                ? 'Set up. Codes from your app are accepted when you sign in.'
                : 'Use an app like 1Password, Google Authenticator or Authy to get sign-in codes.'}
            </Text>
          </div>
          {status.totp ? (
            <Button
              variant="light"
              color="red"
              size="sm"
              loading={removeTotpMutation.isPending}
              onClick={confirmRemoveTotp}
            >
              Remove
            </Button>
          ) : (
            <Button
              variant="light"
              size="sm"
              loading={startTotpMutation.isPending}
              onClick={() => startTotpMutation.mutate()}
            >
              Set up
            </Button>
          )}
        </li>

        <li className="py-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <Text fw={500}>Passkeys</Text>
              <Text size="sm" c="dimmed" className="mt-[2px]">
                Sign in with your fingerprint, face, screen lock or a security
                key, with no password. A passkey also works as your second
                factor.
              </Text>
            </div>
            <Button
              variant="light"
              size="sm"
              leftSection={<IconKey size={16} />}
              onClick={() => setPasskeyAddOpen(true)}
            >
              Add passkey
            </Button>
          </div>
          {status.passkeyList.length > 0 ? (
            <ul className="mt-3 flex flex-col gap-2">
              {status.passkeyList.map((passkey) => (
                <li
                  key={passkey.id}
                  className="flex items-center justify-between gap-4 rounded-md border border-zinc-200 px-3 py-2 dark:border-zinc-800"
                >
                  <div className="min-w-0">
                    <Text fw={500} className="break-words">
                      {passkey.name}
                    </Text>
                    <Text size="sm" c="dimmed">
                      Added {formatDate(passkey.createdAt, 'short')}
                      {' · '}
                      {passkey.lastUsedAt
                        ? `Last used ${formatDate(passkey.lastUsedAt, 'short')}`
                        : 'Never used'}
                    </Text>
                  </div>
                  <ActionIcon
                    color="red"
                    variant="light"
                    aria-label={`Remove passkey ${passkey.name}`}
                    onClick={() => confirmRemovePasskey(passkey)}
                    loading={
                      removePasskeyMutation.isPending &&
                      removePasskeyMutation.variables?.id === passkey.id
                    }
                  >
                    <IconTrash size={16} />
                  </ActionIcon>
                </li>
              ))}
            </ul>
          ) : null}
        </li>

        {status.enabled ? (
          <li className="flex flex-wrap items-center justify-between gap-4 py-3 last:pb-0">
            <div className="min-w-0">
              <Text fw={500}>Recovery codes</Text>
              <Text size="sm" c="dimmed" className="mt-[2px]">
                {status.recoveryCodesRemaining} unused. Each one lets you sign
                in once if you lose your authenticator and passkeys.
              </Text>
            </div>
            <Button
              variant="light"
              size="sm"
              loading={regenerateMutation.isPending}
              onClick={confirmRegenerate}
            >
              Make new codes
            </Button>
          </li>
        ) : null}
      </ul>

      <TotpSetupModal
        setup={totpSetup}
        onClose={() => setTotpSetup(null)}
        onDone={async (codes) => {
          setTotpSetup(null);
          if (codes) setRecoveryCodes(codes);
          else showSuccess({ title: 'Authenticator app added', message: '' });
          await refresh();
        }}
      />
      <PasskeyAddModal
        open={passkeyAddOpen}
        onClose={() => setPasskeyAddOpen(false)}
        onReauthRequired={requireReauth}
        onDone={async (codes) => {
          setPasskeyAddOpen(false);
          if (codes) setRecoveryCodes(codes);
          else showSuccess({ title: 'Passkey added', message: '' });
          await refresh();
        }}
      />

      <ReauthModal
        open={reauthRetry !== null}
        onClose={() => setReauthRetry(null)}
        onConfirmed={() => {
          const retry = reauthRetry;
          setReauthRetry(null);
          retry?.();
        }}
      />

      {/* Closes only through its button: an outside click, Escape or a
          close icon would lose the one chance to save the codes. */}
      <LcModal.Root open={recoveryCodes !== null} disablePointerDismissal>
        <LcModal.Portal>
          <LcModal.Backdrop />
          <LcModal.Popup size="md">
            <LcModal.Title className="pb-4">
              Save your recovery codes
            </LcModal.Title>
            {recoveryCodes ? (
              <RecoveryCodesReveal
                codes={recoveryCodes}
                onDone={() => setRecoveryCodes(null)}
              />
            ) : null}
          </LcModal.Popup>
        </LcModal.Portal>
      </LcModal.Root>
    </div>
  );
}

type TotpSetup = { secret: string; uri: string; qrCode: string };

function TotpSetupModal({
  setup,
  onClose,
  onDone,
}: {
  setup: TotpSetup | null;
  onClose: () => void;
  onDone: (recoveryCodes: Array<string> | null) => Promise<void>;
}) {
  return (
    <LcModal.Root
      open={setup !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <LcModal.Portal>
        <LcModal.Backdrop />
        <LcModal.Popup size="md">
          <ModalHeader title="Set up an authenticator app" />
          {setup ? (
            <TotpSetupForm
              key={setup.secret}
              setup={setup}
              onCancel={onClose}
              onDone={onDone}
            />
          ) : null}
        </LcModal.Popup>
      </LcModal.Portal>
    </LcModal.Root>
  );
}

function TotpSetupForm({
  setup,
  onCancel,
  onDone,
}: {
  setup: TotpSetup;
  onCancel: () => void;
  onDone: (recoveryCodes: Array<string> | null) => Promise<void>;
}) {
  const trpc = useTRPC();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const confirmMutation = useMutation(
    trpc.twoFactor.confirmTotpSetup.mutationOptions({
      onSuccess: async (data) => {
        if (data.error !== false) {
          setError(data.error);
          return;
        }
        await onDone(data.recoveryCodes);
      },
      onError: () => setError('Something went wrong. Try again.'),
    }),
  );

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        confirmMutation.mutate({ code });
      }}
    >
      <Text size="sm">
        Scan this QR code with your authenticator app, then enter the six-digit
        code it shows.
      </Text>
      <img
        src={setup.qrCode}
        alt="QR code for your authenticator app"
        width={200}
        height={200}
        className="mx-auto rounded-md bg-white p-2"
      />
      <div>
        <Text size="sm" c="dimmed">
          Can’t scan it? Enter this key in the app instead:
        </Text>
        <CopyableValue value={setup.secret} label="setup key" />
      </div>
      <TextInput
        label="Code from the app"
        value={code}
        onChange={(e) => setCode(e.currentTarget.value)}
        autoComplete="one-time-code"
        inputMode="numeric"
        placeholder="123456"
        error={error ?? undefined}
        required
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="default" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={confirmMutation.isPending}>
          Turn on
        </Button>
      </div>
    </form>
  );
}

function PasskeyAddModal({
  open,
  onClose,
  onDone,
  onReauthRequired,
}: {
  open: boolean;
  onClose: () => void;
  onDone: (recoveryCodes: Array<string> | null) => Promise<void>;
  onReauthRequired: (retry: () => void) => void;
}) {
  const trpc = useTRPC();
  const supported = usePasskeySupport();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Set after confirming it's you. The browser only shows the passkey prompt
  // in response to a click, and confirming may have used that one up (Safari
  // refuses otherwise), so the user presses Continue again.
  const [reauthenticated, setReauthenticated] = useState(false);
  const optionsMutation = useMutation(
    trpc.twoFactor.passkeyRegistrationOptions.mutationOptions(),
  );
  const registerMutation = useMutation(
    trpc.twoFactor.registerPasskey.mutationOptions(),
  );

  const close = () => {
    setName('');
    setError(null);
    setReauthenticated(false);
    onClose();
  };

  const add = async () => {
    setError(null);
    setReauthenticated(false);
    setPending(true);
    try {
      const issued = await optionsMutation.mutateAsync();
      if (needsReauth(issued)) {
        onReauthRequired(() => setReauthenticated(true));
        return;
      }
      if (issued.error !== false) {
        setError(issued.error);
        return;
      }
      let response;
      try {
        response = await createPasskeyCredential(issued.options);
      } catch (e) {
        setError(passkeyErrorMessage(e));
        return;
      }
      const result = await registerMutation.mutateAsync({
        challengeId: issued.challengeId,
        response,
        name: name.trim() || 'Passkey',
      });
      if (result.error !== false) {
        setError(result.error);
        return;
      }
      setName('');
      await onDone(result.recoveryCodes);
    } catch {
      setError('Something went wrong. Try again.');
    } finally {
      setPending(false);
    }
  };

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
          <ModalHeader title="Add a passkey" />
          {supported ? (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void add();
              }}
            >
              <TextInput
                label="Name"
                description="So you can tell your passkeys apart, e.g. “Work laptop” or “Phone”."
                placeholder="Passkey"
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                error={error ?? undefined}
              />
              {reauthenticated ? (
                <Text size="sm">
                  Thanks for confirming. Press Continue to create your passkey.
                </Text>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="default" onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" loading={pending}>
                  Continue
                </Button>
              </div>
            </form>
          ) : (
            <Text size="sm">
              This browser can’t create passkeys. Try a recent version of
              Chrome, Safari, Edge or Firefox.
            </Text>
          )}
        </LcModal.Popup>
      </LcModal.Portal>
    </LcModal.Root>
  );
}

function RecoveryCodesReveal({
  codes,
  onDone,
}: {
  codes: Array<string>;
  onDone: () => void;
}) {
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([`Let's Church recovery codes\n\n${text}\n`], {
        type: 'text/plain',
      }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lets-church-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col gap-4">
      <Text size="sm">
        If you lose your authenticator app and passkeys, each of these codes
        signs you in once. Keep them somewhere safe, like a password manager.
        You won’t see them again.
      </Text>
      <ul className="grid grid-cols-2 gap-2 rounded-md bg-zinc-100 p-4 font-mono text-sm dark:bg-zinc-800">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton value={text} label="Copy codes" />
        <Button
          variant="light"
          size="sm"
          leftSection={<IconDownload size={16} />}
          onClick={download}
        >
          Download
        </Button>
      </div>
      <div className="flex justify-end">
        <Button onClick={onDone}>I’ve saved my codes</Button>
      </div>
    </div>
  );
}

function CopyableValue({ value, label }: { value: string; label: string }) {
  return (
    <div className="mt-1 flex items-center gap-2">
      <code className="min-w-0 flex-1 rounded-md bg-zinc-100 px-2 py-1 font-mono text-sm break-all dark:bg-zinc-800">
        {value}
      </code>
      <CopyButton value={value} label={`Copy ${label}`} iconOnly />
    </div>
  );
}

function CopyButton({
  value,
  label,
  iconOnly = false,
}: {
  value: string;
  label: string;
  iconOnly?: boolean;
}) {
  const abortController = useAbortController();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      abortableSetTimeout(() => setCopied(false), 1500, abortController.signal);
    } catch {
      // Clipboard access can be denied; the text stays selectable.
    }
  };
  const icon = copied ? <IconCheck size={16} /> : <IconCopy size={16} />;
  return iconOnly ? (
    <ActionIcon variant="light" aria-label={label} onClick={() => void copy()}>
      {icon}
    </ActionIcon>
  ) : (
    <Button
      variant="light"
      size="sm"
      leftSection={icon}
      onClick={() => void copy()}
    >
      {copied ? 'Copied' : label}
    </Button>
  );
}

import { IconCheck, IconCopy, IconPlus, IconTrash } from '@tabler/icons-react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import { API_SCOPE_CATEGORIES, type ApiScope, isApiScope } from '@/api/scopes';
import { ApiKeyScopePicker } from '@/components/api-key-scope-picker';
import { LcModal, ModalHeader } from '@/components/lc-modal';
import { useReauth } from '@/components/reauth-modal';
import { ActionIcon, Badge, Button, Radio, Text } from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { useAppForm } from '@/components/ui/form';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import { useAbortController } from '@/hooks/use-abort-controller';
import {
  API_KEY_EXPIRY_DAYS,
  API_KEY_MAX_ACTIVE,
  createApiKeySchema,
} from '@/schemas/api-keys';
import { useTRPC } from '@/trpc/react';
import { abortableSetTimeout } from '@/util/abortable-timeout';
import { formatDate } from '@/util/format';

const NO_EXPIRY = 'never';

const EXPIRY_OPTIONS = [
  { value: NO_EXPIRY, label: 'No expiry' },
  ...API_KEY_EXPIRY_DAYS.map((days) => ({
    value: String(days),
    label: days === 365 ? '1 year' : `${days} days`,
  })),
];

function parseExpiry(value: string) {
  return API_KEY_EXPIRY_DAYS.find((days) => String(days) === value) ?? null;
}

type CreatedKey = { name: string; token: string };

const ALL_CHANNELS = 'all';
const SOME_CHANNELS = 'some';

/**
 * "Uploads", "Series (view)": a whole category by its name, part of one by
 * the scopes granted.
 */
function describeScopes(scopes: ReadonlyArray<string>) {
  const granted = new Set(scopes.filter(isApiScope));
  return API_SCOPE_CATEGORIES.flatMap((category) => {
    const inCategory = category.scopes.filter((entry) =>
      granted.has(entry.scope),
    );
    if (inCategory.length === 0) return [];
    if (inCategory.length === category.scopes.length) return [category.label];
    const actions = inCategory.map((entry) =>
      entry.scope.endsWith(':read') ? 'view' : 'change',
    );
    return [`${category.label} (${actions.join(', ')})`];
  });
}
/** The account's upload API keys: list, create (token shown once), delete. */
export function ApiKeysPanel() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { data: keys } = useSuspenseQuery(trpc.apiKeys.list.queryOptions());
  // Channels a key can be limited to: the ones the user can upload to.
  const { data: context } = useQuery(
    trpc.dashboard.mirror.getContext.queryOptions(),
  );
  const channels = context?.channels ?? [];
  const channelNames = new Map(channels.map((c) => [c.id, c.name]));
  const { requireReauth, modal: reauthModal } = useReauth();
  const [createOpen, setCreateOpen] = useState(false);
  // Held only in component state: once the dialog closes, the token is gone.
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null);

  const invalidateKeys = () =>
    queryClient.invalidateQueries(trpc.apiKeys.list.queryFilter());

  const createMutation = useMutation(
    trpc.apiKeys.create.mutationOptions({
      onSuccess: async (data, variables) => {
        if ('reauthRequired' in data) {
          requireReauth(() => createMutation.mutate(variables));
          return;
        }
        setCreateOpen(false);
        form.reset();
        setCreatedKey({ name: data.name, token: data.token });
        await invalidateKeys();
      },
      onError: (error) => {
        showFailure({ title: 'Error', message: error.message });
      },
    }),
  );

  const revokeMutation = useMutation(
    trpc.apiKeys.revoke.mutationOptions({
      onSuccess: async () => {
        showSuccess({ title: 'Success', message: 'API key deleted.' });
        await invalidateKeys();
      },
      onError: (error) => {
        showFailure({ title: 'Error', message: error.message });
      },
    }),
  );

  const form = useAppForm({
    defaultValues: {
      name: '',
      expiry: NO_EXPIRY,
      scopes: [] as ApiScope[],
      channelAccess: ALL_CHANNELS,
      channelIds: [] as string[],
    },
    onSubmit: async ({ value }) => {
      const parsed = createApiKeySchema.safeParse({
        name: value.name,
        expiresInDays: parseExpiry(value.expiry),
        scopes: value.scopes,
        channelIds:
          value.channelAccess === ALL_CHANNELS ? null : value.channelIds,
      });
      if (!parsed.success) {
        showFailure({
          title: 'Error',
          message: parsed.error.issues[0]?.message ?? 'Invalid API key',
        });
        return;
      }
      await createMutation.mutateAsync(parsed.data).catch(() => {
        // Reported by the mutation's onError.
      });
    },
  });

  const confirmDelete = (key: { id: string; name: string }) => {
    modals.openConfirmModal({
      title: 'Delete API key',
      children: `Delete "${key.name}"? Anything using this key will stop working immediately. This action cannot be undone.`,
      labels: { confirm: 'Delete', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => {
        revokeMutation.mutate({ keyId: key.id });
      },
    });
  };

  const atLimit =
    keys.filter((key) => !key.expired).length >= API_KEY_MAX_ACTIVE;

  return (
    <div className="dashboard-panel p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <Text fw={500}>API keys</Text>
          <Text size="sm" c="dimmed" className="mt-[4px]">
            Let an app or script use the Let’s Church API without signing in.
            Each key gets only the permissions and channels you choose, and
            never more than you can do yourself.{' '}
            <Link to="/about/api" className="underline">
              How to use the API
            </Link>
          </Text>
        </div>
        <Button
          variant="light"
          size="sm"
          leftSection={<IconPlus size={16} />}
          disabled={atLimit}
          onClick={() => setCreateOpen(true)}
        >
          Create key
        </Button>
      </div>

      {atLimit ? (
        <Text size="sm" c="dimmed" className="mb-4">
          You have the maximum of {API_KEY_MAX_ACTIVE} keys. Delete one to
          create another.
        </Text>
      ) : null}

      {keys.length === 0 ? (
        <Text size="sm" c="dimmed">
          No API keys yet.
        </Text>
      ) : (
        <ul className="flex flex-col divide-y divide-zinc-200 dark:divide-zinc-800">
          {keys.map((key) => (
            <li
              key={key.id}
              className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Text fw={500} className="break-words">
                    {key.name}
                  </Text>
                  {key.expired ? (
                    <Badge color="red" size="sm">
                      Expired
                    </Badge>
                  ) : null}
                </div>
                <Text size="sm" c="dimmed" className="mt-[2px] font-mono">
                  {key.tokenPrefix}…
                </Text>
                <Text size="sm" c="dimmed" className="mt-[2px]">
                  Created {formatDate(key.createdAt, 'short')}
                  {' · '}
                  {key.lastUsedAt
                    ? `Last used ${formatDate(key.lastUsedAt, 'short')}`
                    : 'Never used'}
                  {' · '}
                  {key.expiresAt
                    ? `${key.expired ? 'Expired' : 'Expires'} ${formatDate(key.expiresAt, 'short')}`
                    : 'No expiry'}
                </Text>
                <Text size="sm" c="dimmed" className="mt-[2px]">
                  {describeScopes(key.scopes).join(' · ') || 'No permissions'}
                  {' — '}
                  {key.channelIds === null
                    ? 'all your channels'
                    : key.channelIds
                        .map(
                          (id) => channelNames.get(id) ?? 'a channel you left',
                        )
                        .join(', ')}
                </Text>
              </div>
              <ActionIcon
                color="red"
                variant="light"
                aria-label={`Delete API key ${key.name}`}
                onClick={() => confirmDelete(key)}
                loading={
                  revokeMutation.isPending &&
                  revokeMutation.variables?.keyId === key.id
                }
              >
                <IconTrash size={16} />
              </ActionIcon>
            </li>
          ))}
        </ul>
      )}

      <LcModal.Root
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) form.reset();
        }}
      >
        <LcModal.Portal>
          <LcModal.Backdrop />
          <LcModal.Popup size="md">
            <ModalHeader title="Create API key" />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                form.handleSubmit();
              }}
            >
              <div className="flex flex-col gap-4">
                <form.AppField name="name">
                  {(field) => (
                    <field.TextInputField
                      label="Name"
                      description="Where this key will be used, so you can recognize it later."
                      placeholder="e.g. Sunday upload script"
                      required
                    />
                  )}
                </form.AppField>
                <form.AppField name="expiry">
                  {(field) => (
                    <field.SelectField
                      label="Expires"
                      description="You can delete a key at any time, whatever its expiry."
                      data={EXPIRY_OPTIONS}
                    />
                  )}
                </form.AppField>
                <form.Field name="scopes">
                  {(field) => (
                    <ApiKeyScopePicker
                      value={field.state.value}
                      onChange={field.handleChange}
                    />
                  )}
                </form.Field>
                <form.AppField name="channelAccess">
                  {(field) => (
                    <field.RadioGroupField label="Channels" required>
                      <Radio
                        value={ALL_CHANNELS}
                        label="All my channels"
                        description="Including channels you join later."
                      />
                      <Radio
                        value={SOME_CHANNELS}
                        label="Only the channels I choose"
                      />
                    </field.RadioGroupField>
                  )}
                </form.AppField>
                <form.Subscribe
                  selector={(state) => state.values.channelAccess}
                >
                  {(channelAccess) =>
                    channelAccess === SOME_CHANNELS ? (
                      <form.AppField name="channelIds">
                        {(field) => (
                          <field.MultiSelectField
                            label="Choose channels"
                            placeholder="Search your channels"
                            searchable
                            data={channels.map((channel) => ({
                              value: channel.id,
                              label: channel.name,
                            }))}
                          />
                        )}
                      </form.AppField>
                    ) : null
                  }
                </form.Subscribe>
                <div className="mt-2 flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="default"
                    onClick={() => {
                      setCreateOpen(false);
                      form.reset();
                    }}
                  >
                    Cancel
                  </Button>
                  <form.Subscribe selector={(state) => state.isSubmitting}>
                    {(isSubmitting) => (
                      <Button type="submit" loading={isSubmitting}>
                        Create key
                      </Button>
                    )}
                  </form.Subscribe>
                </div>
              </div>
            </form>
          </LcModal.Popup>
        </LcModal.Portal>
      </LcModal.Root>

      {/* Closes only through its buttons: a stray click outside would lose the
          one chance to copy the key. */}
      <LcModal.Root
        open={createdKey !== null}
        disablePointerDismissal
        onOpenChange={(open) => {
          if (!open) setCreatedKey(null);
        }}
      >
        <LcModal.Portal>
          <LcModal.Backdrop />
          <LcModal.Popup size="md">
            <ModalHeader title="Copy your API key" />
            {createdKey ? (
              <NewKeyReveal
                key={createdKey.token}
                createdKey={createdKey}
                onDone={() => setCreatedKey(null)}
              />
            ) : null}
          </LcModal.Popup>
        </LcModal.Portal>
      </LcModal.Root>
      {reauthModal}
    </div>
  );
}

function NewKeyReveal({
  createdKey,
  onDone,
}: {
  createdKey: CreatedKey;
  onDone: () => void;
}) {
  const abortController = useAbortController();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(createdKey.token);
      setCopied(true);
      abortableSetTimeout(() => setCopied(false), 1500, abortController.signal);
    } catch {
      // Clipboard access can be denied; the key stays selectable in the field.
      showFailure({
        title: 'Could not copy',
        message: 'Select the key and copy it manually.',
      });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <LcModal.Description>
        This is the only time the key for “{createdKey.name}” is shown. Copy it
        now and store it somewhere safe. If you lose it, delete the key and
        create a new one.
      </LcModal.Description>
      <div className="flex items-center gap-2 rounded-lg border border-zinc-300 bg-zinc-50 p-3 focus-within:outline-2 focus-within:outline-blue-600 dark:border-zinc-700 dark:bg-zinc-800">
        <input
          type="text"
          readOnly
          aria-label="API key"
          value={createdKey.token}
          onFocus={(e) => e.currentTarget.select()}
          className="text-primary min-w-0 flex-1 bg-transparent font-mono text-sm outline-none"
        />
        <Button
          type="button"
          size="sm"
          color={copied ? 'green' : undefined}
          leftSection={
            copied ? <IconCheck size={16} /> : <IconCopy size={16} />
          }
          onClick={handleCopy}
        >
          <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
        </Button>
      </div>
      <div className="flex justify-end">
        <Button type="button" variant="default" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

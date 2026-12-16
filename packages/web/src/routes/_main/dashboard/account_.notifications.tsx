import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_KIND_INFO,
  type NotificationChannel,
} from '@letschurch/temporal/util/notifications';
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';

import { Button, Loader, Switch, Text, Title } from '@/components/ui';
import { showFailure } from '@/components/ui/notifications';
import { usePushDevice } from '@/hooks/use-push-device';
import { useTRPC } from '@/trpc/react';

export const Route = createFileRoute('/_main/dashboard/account_/notifications')(
  {
    component: NotificationSettingsPage,
    loader: async ({ context }) => {
      await context.queryClient.ensureQueryData(
        context.trpc.notifications.getPreferences.queryOptions(),
      );
      return { backNavigation: { label: 'Account', to: '/dashboard/account' } };
    },
  },
);

const CHANNEL_LABELS: Record<NotificationChannel, string> = {
  inApp: 'On site',
  email: 'Email',
  push: 'Push',
};

function NotificationSettingsPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const queryKey = trpc.notifications.getPreferences.queryKey();
  const { data: preferences } = useSuspenseQuery(
    trpc.notifications.getPreferences.queryOptions(),
  );
  const setPreference = useMutation(
    trpc.notifications.setPreference.mutationOptions({
      onMutate: async ({ kind, channel, enabled }) => {
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, (old) =>
          old?.map((entry) =>
            entry.kind === kind
              ? {
                  ...entry,
                  channels: { ...entry.channels, [channel]: enabled },
                }
              : entry,
          ),
        );
      },
      onError: () =>
        showFailure({ message: 'That setting could not be saved.' }),
      onSettled: () => queryClient.invalidateQueries({ queryKey }),
    }),
  );

  return (
    <>
      <Title order={1} className="mb-5">
        Notifications
      </Title>
      <div className="flex max-w-[720px] flex-col gap-5">
        <PushDevicePanel />
        <div className="dashboard-panel overflow-x-auto p-5">
          <table className="w-full border-collapse text-left">
            <caption className="sr-only">
              How you hear about each kind of notification
            </caption>
            <thead>
              <tr className="border-dashboard-rule border-b">
                <th scope="col" className="pb-3">
                  <span className="sr-only">Notification</span>
                </th>
                {NOTIFICATION_CHANNELS.map((channel) => (
                  <th
                    key={channel}
                    scope="col"
                    className="text-secondary px-2 pb-3 text-center text-xs font-semibold"
                  >
                    {CHANNEL_LABELS[channel]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {preferences.map(({ kind, channels }) => {
                const info = NOTIFICATION_KIND_INFO[kind];
                return (
                  <tr
                    key={kind}
                    className="border-dashboard-rule border-b last:border-b-0"
                  >
                    <th scope="row" className="py-4 pr-3 font-normal">
                      <Text fw={500}>{info.label}</Text>
                      <Text size="sm" c="dimmed">
                        {info.description}
                      </Text>
                    </th>
                    {NOTIFICATION_CHANNELS.map((channel) => (
                      <td key={channel} className="px-2 py-4 text-center">
                        <Switch
                          aria-label={`${info.label}: ${CHANNEL_LABELS[channel]}`}
                          checked={channels[channel]}
                          onCheckedChange={(enabled) =>
                            setPreference.mutate({ kind, channel, enabled })
                          }
                        />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Text size="sm" c="dimmed">
          Security, donation and account emails are always sent.
        </Text>
      </div>
    </>
  );
}

function PushDevicePanel() {
  const { state, isError, enable, disable } = usePushDevice();
  const failed = isError || enable.isError || disable.isError;

  const message = {
    unsupported: "This browser can't receive push notifications.",
    'needs-install':
      "On iPhone and iPad, add Let's Church to your Home Screen first: tap Share, then Add to Home Screen. Open it from there and come back to this page.",
    blocked:
      "Notifications from Let's Church are blocked. Allow them in your browser's site settings, then reload this page.",
    off: 'Turn this on to get the Push notifications below on this device.',
    on: 'This device gets the Push notifications below.',
  };

  return (
    <div className="dashboard-panel flex flex-wrap items-center justify-between gap-4 p-5">
      <div className="min-w-0 flex-1 basis-64">
        <Text fw={500}>Push on this device</Text>
        <Text size="sm" c="dimmed">
          {state ? message[state] : isError ? null : 'Checking this device…'}
        </Text>
        {failed ? (
          <p
            role="alert"
            className="mt-1 text-sm text-red-600 dark:text-red-400"
          >
            Something went wrong. Reload the page and try again.
          </p>
        ) : null}
      </div>
      {state === 'off' ? (
        <Button loading={enable.isPending} onClick={() => enable.mutate()}>
          Turn on
        </Button>
      ) : state === 'on' ? (
        <Button
          variant="light"
          loading={disable.isPending}
          onClick={() => disable.mutate()}
        >
          Turn off
        </Button>
      ) : !state && !isError ? (
        <Loader />
      ) : null}
    </div>
  );
}

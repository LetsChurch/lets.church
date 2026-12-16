import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { trpcClient, useTRPC } from '@/trpc/react';
import {
  getPushSupport,
  getSubscription,
  isPushOwner,
  rememberPushOwner,
  subscribe,
  usesKey,
} from '@/util/push';

export type PushDeviceState =
  | 'unsupported'
  | 'needs-install'
  | 'blocked'
  | 'off'
  | 'on';

const QUERY_KEY = ['push-device'];

/**
 * Whether this browser gets push notifications, and turning that on and off.
 * Reading the state also renews the registration, which is tied to the sign-in
 * session and to our current VAPID key. `state` is undefined until known.
 */
export function usePushDevice({ enabled = true }: { enabled?: boolean } = {}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: QUERY_KEY,
    enabled: enabled && typeof window !== 'undefined',
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async ({ signal }): Promise<PushDeviceState> => {
      const support = getPushSupport();
      if (support === 'unsupported') return support;
      const { publicKey, appUserId } = await queryClient.fetchQuery({
        ...trpc.notifications.getPushKey.queryOptions(),
        staleTime: Number.POSITIVE_INFINITY,
      });
      if (!publicKey) return 'unsupported';
      if (support === 'needs-install') return support;
      if (Notification.permission === 'denied') return 'blocked';
      if (Notification.permission !== 'granted') return 'off';

      const subscription = await getSubscription();
      const registered =
        subscription !== null &&
        (
          await trpcClient.notifications.refreshPush.mutate({
            endpoint: subscription.endpoint,
          })
        ).registered;
      if (!registered && !isPushOwner(appUserId)) return 'off';
      signal.throwIfAborted();
      // We forget an endpoint once its push service says it is gone, so get a
      // new one instead of registering that again.
      if (!registered) await subscription?.unsubscribe();
      if (!registered || !usesKey(subscription, publicKey)) {
        const renewed = await subscribe(publicKey);
        signal.throwIfAborted();
        await trpcClient.notifications.registerPush.mutate(renewed);
      }
      signal.throwIfAborted();
      rememberPushOwner(appUserId);
      return 'on';
    },
  });

  const setState = (state: PushDeviceState) =>
    queryClient.setQueryData(QUERY_KEY, state);

  // Stop a renewal that is under way, or it could undo what was just chosen.
  const cancelRenewal = () =>
    queryClient.cancelQueries({ queryKey: QUERY_KEY });

  const enable = useMutation({
    mutationFn: async (): Promise<PushDeviceState> => {
      // First, while this still counts as the click's doing: Safari and
      // Firefox refuse to ask otherwise.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        return permission === 'denied' ? 'blocked' : 'off';
      }
      await cancelRenewal();
      const { publicKey, appUserId } =
        await trpcClient.notifications.getPushKey.query();
      if (!publicKey) return 'unsupported';
      await trpcClient.notifications.registerPush.mutate(
        await subscribe(publicKey),
      );
      rememberPushOwner(appUserId);
      return 'on';
    },
    onSuccess: setState,
  });

  const disable = useMutation({
    mutationFn: async () => {
      await cancelRenewal();
      rememberPushOwner(null);
      const subscription = await getSubscription();
      if (!subscription) return;
      await trpcClient.notifications.unregisterPush.mutate({
        endpoint: subscription.endpoint,
      });
      await subscription.unsubscribe();
    },
    onSuccess: () => setState('off'),
  });

  return { state: query.data, isError: query.isError, enable, disable };
}

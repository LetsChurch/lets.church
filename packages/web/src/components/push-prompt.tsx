import { IconBell } from '@tabler/icons-react';
import { useEffect, useSyncExternalStore } from 'react';

import { Button } from '@/components/ui';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import { useIsLoggedIn } from '@/hooks/use-is-logged-in';
import { usePushDevice } from '@/hooks/use-push-device';
import { $pushPrompt, dismissPushPrompt } from '@/stores/push-prompt';

const subscribe = (onChange: () => void) => $pushPrompt.listen(onChange);

const MESSAGE = {
  follow: 'Get a notification on this device when channels you follow publish.',
  comment: 'Get a notification on this device when someone replies to you.',
};

/**
 * Offers push after a follow or a comment. Mounted in the app shell, where it
 * also keeps this browser's existing registration current (usePushDevice).
 */
export function PushPrompt() {
  const reason = useSyncExternalStore(
    subscribe,
    () => $pushPrompt.get(),
    () => null,
  );
  const isLoggedIn = useIsLoggedIn();
  const { state, enable } = usePushDevice({ enabled: isLoggedIn });

  // Nothing to offer here. Forget it, or turning push off later would show it.
  useEffect(() => {
    if (reason && state && state !== 'off') $pushPrompt.set(null);
  }, [reason, state]);

  if (!reason || !isLoggedIn || state !== 'off') return null;

  const handleEnable = async () => {
    try {
      if ((await enable.mutateAsync()) === 'on') {
        showSuccess({ message: 'Notifications are on for this device.' });
      }
    } catch {
      showFailure({
        message: 'Notifications could not be turned on. Please try again.',
      });
    }
    dismissPushPrompt();
  };

  return (
    <section
      aria-label="Turn on notifications"
      aria-live="polite"
      className="border-fancy-pants fixed top-18 right-4 left-4 z-40 flex flex-col gap-3 rounded-xl bg-white p-4 shadow-xl sm:left-auto sm:w-90 dark:bg-zinc-900"
    >
      <div className="flex items-start gap-3">
        <IconBell size={20} aria-hidden className="text-brand shrink-0" />
        <p className="text-primary text-sm">{MESSAGE[reason]}</p>
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="subtle" onClick={dismissPushPrompt}>
          No thanks
        </Button>
        <Button
          size="sm"
          loading={enable.isPending}
          onClick={() => void handleEnable()}
        >
          Turn on
        </Button>
      </div>
    </section>
  );
}

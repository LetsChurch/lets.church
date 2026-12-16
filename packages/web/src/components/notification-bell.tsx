import { Popover } from '@base-ui/react/popover';
import { IconBell, IconSettings } from '@tabler/icons-react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import { Avatar } from '@/components/avatar';
import { Button, Loader } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';
import { timeAgo } from '@/util/time-ago';

const POLL_MS = 60_000;

/** Header bell with the unread count, opening the latest notifications. */
export function NotificationBell({ className }: { className?: string }) {
  const trpc = useTRPC();
  const [open, setOpen] = useState(false);
  const { data: unread = 0 } = useQuery({
    ...trpc.notifications.unreadCount.queryOptions(),
    // Paused while the tab is in the background (React Query's default).
    refetchInterval: POLL_MS,
    staleTime: POLL_MS / 2,
  });

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        aria-label={
          unread > 0
            ? `Notifications, ${unread > 99 ? 'over 99' : unread} unread`
            : 'Notifications'
        }
        className={cn(
          'relative flex shrink-0 cursor-pointer items-center justify-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/45',
          className,
        )}
      >
        <IconBell size={18} aria-hidden />
        {unread > 0 ? (
          <span
            aria-hidden
            className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] leading-none font-bold text-white"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          className="z-50"
        >
          <Popover.Popup className="border-fancy-pants flex max-h-[min(32rem,var(--available-height))] w-90 max-w-(--available-width) flex-col overflow-hidden rounded-lg bg-white shadow-xl transition-opacity duration-150 outline-none data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-zinc-900">
            <NotificationPanel
              hasUnread={unread > 0}
              onNavigate={() => setOpen(false)}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function NotificationPanel({
  hasUnread,
  onNavigate,
}: {
  hasUnread: boolean;
  onNavigate: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const list = useInfiniteQuery({
    ...trpc.notifications.list.infiniteQueryOptions(
      { limit: 20 },
      { getNextPageParam: (page) => page.nextCursor },
    ),
    // Opening the panel should show what the badge is counting.
    refetchOnMount: 'always',
  });
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.notifications.pathKey(),
    });
  const markRead = useMutation(
    trpc.notifications.markRead.mutationOptions({ onSettled: refresh }),
  );
  const markAllRead = useMutation(
    trpc.notifications.markAllRead.mutationOptions({ onSettled: refresh }),
  );
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const newest = items[0];

  return (
    <>
      <div className="flex items-center gap-2 border-b border-gray-200 py-2 pr-2 pl-4 dark:border-zinc-800">
        <Popover.Title className="text-primary flex-1 text-sm font-semibold">
          Notifications
        </Popover.Title>
        {hasUnread && newest ? (
          <Button
            size="xs"
            variant="subtle"
            loading={markAllRead.isPending}
            onClick={() => markAllRead.mutate({ upTo: newest.createdAt })}
          >
            Mark all read
          </Button>
        ) : null}
        <Link
          to="/dashboard/account/notifications"
          aria-label="Notification settings"
          onClick={onNavigate}
          className="text-secondary hover:text-primary focus-visible:ring-brand/45 flex size-8 items-center justify-center rounded-lg transition-colors outline-none hover:bg-gray-100 focus-visible:ring-2 dark:hover:bg-zinc-800"
        >
          <IconSettings size={18} aria-hidden />
        </Link>
      </div>
      <div className="overflow-y-auto p-1">
        {list.isPending ? (
          <div className="flex justify-center py-10">
            <Loader />
          </div>
        ) : list.isError && items.length === 0 ? (
          <p
            role="alert"
            className="text-secondary px-4 py-10 text-center text-sm"
          >
            Notifications could not be loaded.
          </p>
        ) : items.length === 0 ? (
          <p className="text-secondary px-4 py-10 text-center text-sm">
            Nothing yet. Follow a channel to hear when it publishes.
          </p>
        ) : (
          <ul>
            {items.map((item) => (
              <li key={item.id}>
                {/* The server builds the path, so it isn't a typed route. */}
                <Link
                  to={item.path}
                  onClick={() => {
                    if (!item.read) {
                      markRead.mutate({ id: item.id, seenAt: item.createdAt });
                    }
                    onNavigate();
                  }}
                  className="focus-visible:ring-brand/45 flex items-start gap-3 rounded-md px-3 py-2.5 transition-colors outline-none hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-inset dark:hover:bg-zinc-800"
                >
                  <Avatar
                    src={item.avatarUrl || undefined}
                    alt=""
                    className="size-9 shrink-0"
                    fallbackClassName="text-xs"
                  />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        'line-clamp-2 block text-sm',
                        item.read
                          ? 'text-secondary'
                          : 'text-primary font-semibold',
                      )}
                    >
                      {item.title}
                    </span>
                    {item.body ? (
                      <span className="text-secondary line-clamp-2 block text-sm">
                        {item.body}
                      </span>
                    ) : null}
                    <span className="text-muted block text-xs">
                      {timeAgo(item.createdAt)}
                    </span>
                  </span>
                  {item.read ? null : (
                    <span className="bg-brand mt-1.5 size-2 shrink-0 rounded-full">
                      <span className="sr-only">Unread</span>
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {list.hasNextPage ? (
          <Button
            fullWidth
            size="sm"
            variant="subtle"
            loading={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            Show older
          </Button>
        ) : null}
      </div>
    </>
  );
}

import { IconMenu2, IconSearch, IconX } from '@tabler/icons-react';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type PropsWithChildren, useState } from 'react';

import { Avatar } from '@/components/avatar';
import {
  LcMenu,
  MenuItemButton,
  MenuItemRouterLink,
} from '@/components/lc-menu';
import { LcModal, ModalHeader } from '@/components/lc-modal';
import { useCarouselBackgroundImage } from '@/stores/header';
import { useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';

import Logo from './logo';
import MobileMenu from './mobile-menu';
import { NotificationBell } from './notification-bell';
import SearchBar from './search-bar';

type Channel = {
  id: string;
  name: string;
  slug: string;
  avatarUrl?: string | null;
};

type HeaderProps = PropsWithChildren<{
  defaultSearchValue?: string;
  searchPlaceholder?: string;
  channelSlug?: string;
  showBlurredBackground?: boolean;
  /**
   * Image blurred behind the header. `null` means this page has none; leave it
   * `undefined` to follow the home carousel's slide.
   */
  backgroundImageUrl?: string | null;
  variant?: 'default' | 'light';
  mode?: 'full' | 'fab';
  availableChannels?: Channel[];
}>;

export default function Header({
  children,
  defaultSearchValue,
  searchPlaceholder,
  channelSlug,
  showBlurredBackground = true,
  backgroundImageUrl: backgroundImageUrlProp,
  variant = 'default',
  availableChannels = [],
  mode = 'full',
}: HeaderProps) {
  const trpc = useTRPC();
  const hasSessionQuery = useSuspenseQuery(
    trpc.common.hasValidSession.queryOptions(),
  );
  const profileQuery = useQuery({
    ...trpc.account.getProfile.queryOptions(),
    enabled: hasSessionQuery.data === true,
  });
  const currentUserQuery = useQuery({
    ...trpc.common.getCurrentUser.queryOptions(),
    enabled: hasSessionQuery.data === true,
  });

  const channelsQuery = useQuery({
    ...trpc.dashboard.channels.getChannels.queryOptions(),
    enabled: hasSessionQuery.data === true,
  });

  const uploadableChannels = (channelsQuery.data ?? []).filter(
    (c) => c.memberships[0]?.isAdmin || c.memberships[0]?.canUpload,
  );

  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isMobileSearchOpen, setIsMobileSearchOpen] = useState(false);
  const [channelPickerOpen, setChannelPickerOpen] = useState(false);
  const carouselBackgroundImage = useCarouselBackgroundImage();
  const backgroundImageUrl =
    backgroundImageUrlProp === undefined
      ? carouselBackgroundImage
      : backgroundImageUrlProp;

  const hasBackground = showBlurredBackground && Boolean(backgroundImageUrl);
  const hasSearch = Boolean(searchPlaceholder || channelSlug);

  // FAB mode - just render the floating button and mobile menu
  if (mode === 'fab') {
    return (
      <>
        {/* Floating Menu Button - Mobile Only */}
        <button
          type="button"
          onClick={() => setIsMobileMenuOpen(true)}
          className={cn(
            'fixed top-4 left-4 z-40 flex size-10 items-center justify-center rounded-lg shadow-lg backdrop-blur-sm transition-colors sm:hidden',
            variant === 'light'
              ? 'border border-white/20 bg-white/10 text-white hover:bg-white/20'
              : 'border-fancy-pants bg-white/90 text-primary hover:bg-white dark:bg-zinc-900/90 dark:hover:bg-zinc-900',
          )}
        >
          <IconMenu2 />
        </button>

        <MobileMenu
          open={isMobileMenuOpen}
          onOpenChange={setIsMobileMenuOpen}
        />
      </>
    );
  }

  // Full mode - render the complete header
  return (
    <div className="relative">
      {/* Background with gradient overlay - only show when there are children */}
      {hasBackground ? (
        <div className="absolute inset-0 -top-16 h-[244px]">
          <div className="bg-brand absolute inset-0 opacity-60">
            <div
              className="absolute inset-0 mask-[linear-gradient(to_bottom,black_0%,black_70%,transparent_100%)] bg-cover bg-center blur-lg brightness-200 transition-all duration-1000 ease-in-out"
              style={{
                backgroundImage: `url('${backgroundImageUrl}')`,
              }}
            />
          </div>
          <div className="from-page/0 via-page/90 to-page absolute inset-0 bg-linear-to-b" />
        </div>
      ) : null}

      {/* Theme gradient - uses ::after pseudo-element via CSS class */}
      <div className="from-brand/40 pointer-events-none absolute inset-x-0 top-0 h-60 bg-linear-to-b to-transparent" />

      {/* Top Navigation Bar */}
      <div className="relative flex h-(--header-height) items-center justify-between p-4">
        {/* Mobile Search Overlay - only visible on mobile when open */}
        <div
          className={
            isMobileSearchOpen
              ? 'flex w-full items-center gap-2 sm:hidden'
              : 'hidden'
          }
        >
          <div className="flex-1">
            <SearchBar
              defaultValue={defaultSearchValue}
              placeholder={searchPlaceholder}
              channelSlug={channelSlug}
              variant={variant}
              availableChannels={availableChannels}
            />
          </div>
          <button
            type="button"
            onClick={() => setIsMobileSearchOpen(false)}
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors',
              variant === 'light'
                ? 'border border-white/20 bg-white/10 text-white hover:bg-white/20'
                : 'border-fancy-pants bg-white/15 text-primary hover:bg-white/25',
            )}
          >
            <IconX />
          </button>
        </div>

        {/* Mobile Logo and Menu Button - hidden when mobile search is open, hidden on desktop */}
        <div
          className={
            isMobileSearchOpen ? 'hidden' : 'flex items-center gap-3 sm:hidden'
          }
        >
          <button
            type="button"
            onClick={() => setIsMobileMenuOpen(true)}
            className={cn(
              'flex size-8 items-center justify-center rounded-lg transition-colors',
              variant === 'light'
                ? 'border border-white/20 bg-white/10 text-white hover:bg-white/20'
                : 'border-fancy-pants bg-white/15 text-primary hover:bg-white/25',
            )}
          >
            <IconMenu2 />
          </button>
          <Link to="/">
            <Logo variant={variant} />
          </Link>
        </div>

        {/* Desktop Search Bar - always visible on desktop */}
        <div className="hidden w-80 sm:block">
          <SearchBar
            defaultValue={defaultSearchValue}
            placeholder={searchPlaceholder}
            channelSlug={channelSlug}
            variant={variant}
            availableChannels={availableChannels}
          />
        </div>

        {/* Right side: Mobile Search Button + Login/Avatar */}
        <div
          className={
            isMobileSearchOpen
              ? 'hidden sm:flex sm:items-center sm:gap-2'
              : 'flex items-center gap-2'
          }
        >
          {/* Mobile Search Button (only shown when search is available) */}
          {hasSearch ? (
            <button
              type="button"
              onClick={() => setIsMobileSearchOpen(true)}
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors sm:hidden',
                variant === 'light'
                  ? 'border border-white/20 bg-white/10 text-white hover:bg-white/20'
                  : 'border-fancy-pants bg-white/15 text-primary hover:bg-white/25',
              )}
            >
              <IconSearch />
            </button>
          ) : null}
          {hasSessionQuery.data ? (
            <NotificationBell
              className={cn(
                'size-8 rounded-lg',
                variant === 'light'
                  ? 'border border-white/20 bg-white/10 text-white hover:bg-white/20'
                  : 'border-fancy-pants bg-white/15 text-primary hover:bg-white/25',
              )}
            />
          ) : null}
          {hasSessionQuery.data ? (
            <LcMenu.Root>
              <LcMenu.Trigger
                render={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="size-8 shrink-0 overflow-hidden rounded-full bg-white"
                  >
                    <Avatar
                      src={profileQuery.data?.avatarUrl || undefined}
                      alt={
                        profileQuery.data?.fullName ||
                        profileQuery.data?.username ||
                        ''
                      }
                      className="size-full cursor-pointer"
                      fallbackClassName="bg-gray-200 text-gray-600 text-xs"
                    />
                  </button>
                )}
              />
              <LcMenu.Portal>
                <LcMenu.Positioner side="bottom" align="end">
                  <LcMenu.Popup className="mt-2 min-w-48 shadow-lg">
                    <MenuItemRouterLink to="/dashboard/account">
                      Account Settings
                    </MenuItemRouterLink>
                    <MenuItemRouterLink to="/dashboard">
                      Dashboard
                    </MenuItemRouterLink>
                    {currentUserQuery.data?.role === 'ADMIN' ? (
                      <MenuItemRouterLink to="/dashboard/admin">
                        Admin
                      </MenuItemRouterLink>
                    ) : null}
                    {uploadableChannels.length === 1 ? (
                      <MenuItemRouterLink
                        to="/dashboard/channels/$channelId/uploads"
                        params={{ channelId: uploadableChannels[0].id }}
                        search={{ upload: true, page: 1, limit: 20 }}
                      >
                        Upload
                      </MenuItemRouterLink>
                    ) : uploadableChannels.length > 1 ? (
                      <MenuItemButton
                        onClick={() => setChannelPickerOpen(true)}
                      >
                        Upload
                      </MenuItemButton>
                    ) : null}
                    <LcMenu.Separator />
                    <LcMenu.Item
                      render={(props) => (
                        // If this changes to something client side then make sure to invalidate the query for hasValidSession,
                        // or even all of react-query
                        <form
                          method="post"
                          action="/auth/logout"
                          className="contents"
                        >
                          <button
                            {...props}
                            type="submit"
                            className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-sm text-red-400 transition-colors hover:bg-gray-100 focus:bg-gray-100 data-highlighted:bg-gray-100 dark:hover:bg-zinc-800 dark:focus:bg-zinc-800 dark:data-highlighted:bg-zinc-800"
                          >
                            Logout
                          </button>
                        </form>
                      )}
                    />
                  </LcMenu.Popup>
                </LcMenu.Positioner>
              </LcMenu.Portal>
            </LcMenu.Root>
          ) : (
            <Link
              to="/auth/login"
              className={cn(
                'flex h-8 items-center gap-1 rounded-3xl border px-3 font-semibold text-sm transition-all duration-200 active:scale-[0.97] sm:h-10',
                variant === 'light'
                  ? 'border-white/20 bg-white/10 text-white hover:border-white/30 hover:bg-white/20'
                  : 'border-gray-950/10 bg-gray-950/5 text-primary focus-within:border-white/0 focus-within:shadow-[0_0_0_2px_--theme(--color-white/0.2),0_0_20px_--theme(--color-white/0.3)] hover:border-white/20 dark:border-white/10 dark:bg-white/5',
              )}
            >
              Login
            </Link>
          )}
        </div>
      </div>

      {/* Children content (like carousel, for instance) */}
      <div className="isolate">{children}</div>

      <MobileMenu open={isMobileMenuOpen} onOpenChange={setIsMobileMenuOpen} />

      {uploadableChannels.length > 1 ? (
        <LcModal.Root
          open={channelPickerOpen}
          onOpenChange={setChannelPickerOpen}
        >
          <LcModal.Portal>
            <LcModal.Backdrop />
            <LcModal.Popup
              size="sm"
              className="flex max-h-[min(32rem,80dvh)] flex-col"
            >
              <ModalHeader title="Select a Channel to Upload To" />
              <div className="flex flex-col gap-1 overflow-y-auto">
                {uploadableChannels.map((channel) => (
                  <Link
                    key={channel.id}
                    to="/dashboard/channels/$channelId/uploads"
                    params={{ channelId: channel.id }}
                    search={{ upload: true, page: 1, limit: 20 }}
                    onClick={() => setChannelPickerOpen(false)}
                    className="text-primary rounded-md px-3 py-2 text-sm transition-colors hover:bg-gray-100 dark:hover:bg-zinc-800"
                  >
                    {channel.name}
                  </Link>
                ))}
              </div>
            </LcModal.Popup>
          </LcModal.Portal>
        </LcModal.Root>
      ) : null}
    </div>
  );
}

import { Dialog } from '@base-ui/react/dialog';
import {
  IconBookmark,
  IconBuildingChurch,
  IconCompass,
  IconFlag,
  IconSearch,
  IconUsers,
  IconX,
} from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';

import { cn } from '@/util/cn';

import Logo from './logo';
import { ThemeSwitcher } from './theme-switcher';

type MobileMenuDonateCardProps = {
  onDismiss?: () => void;
};

function MobileMenuDonateCard({ onDismiss }: MobileMenuDonateCardProps) {
  return (
    <div className="bg-brand overflow-hidden rounded-xl border border-white/10 p-3">
      <div className="mb-3">
        <p className="text-center text-sm leading-snug font-bold text-white">
          Keep sharing good news without ads.
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <Link
          to="/donate"
          className="text-brand rounded-full bg-white px-2.5 py-1.5 text-center text-xs font-semibold transition-opacity hover:opacity-90"
        >
          Donate
        </Link>
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            className="rounded-full px-2.5 py-1.5 text-xs font-semibold text-white/80 transition-colors hover:bg-white/10"
          >
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}

type MobileMenuProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export default function MobileMenu({ open, onOpenChange }: MobileMenuProps) {
  const handleClose = () => onOpenChange(false);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange} modal>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm transition-opacity duration-300 ease-in-out data-ending-style:opacity-0 data-starting-style:opacity-0" />

        <Dialog.Popup
          className={cn(
            'fixed top-0 left-0 z-50 h-full w-80 bg-white dark:bg-zinc-900',
            'data-ending-style:-translate-x-full data-starting-style:-translate-x-full',
            'transition-transform duration-300 ease-in-out',
          )}
        >
          <div className="flex items-center justify-between border-b border-gray-200 px-4 py-4 dark:border-zinc-800">
            <Link to="/" onClick={handleClose}>
              <Logo />
            </Link>
            <Dialog.Close
              render={(props) => (
                <button
                  {...props}
                  type="button"
                  className="text-muted hover:text-primary flex size-8 items-center justify-center rounded-lg transition-colors hover:bg-gray-100 dark:hover:bg-zinc-800"
                >
                  <IconX />
                </button>
              )}
            />
          </div>

          <div className="h-[stretch] overflow-y-auto border-t border-gray-200 px-4 dark:border-zinc-800">
            {/* Main Navigation */}
            <div className="space-y-3 border-b border-gray-200 py-6 dark:border-zinc-800">
              <Link
                to="/search"
                onClick={handleClose}
                className="text-primary flex items-center gap-3 text-lg font-semibold hover:text-indigo-400"
              >
                <IconSearch className="size-6" />
                <span>Search</span>
              </Link>
              <Link
                to="/"
                onClick={handleClose}
                className="text-primary flex items-center gap-3 text-lg font-semibold hover:text-indigo-400"
              >
                <IconCompass className="size-6" />
                <span>Explore</span>
              </Link>
              <Link
                to="/following"
                onClick={handleClose}
                className="text-primary flex items-center gap-3 text-lg font-semibold hover:text-indigo-400"
              >
                <IconFlag className="size-6" />
                <span>Following</span>
              </Link>
              <Link
                to="/churches"
                onClick={handleClose}
                className="text-primary flex items-center gap-3 text-lg font-semibold hover:text-indigo-400"
              >
                <IconBuildingChurch className="size-6" />
                <span>Churches</span>
              </Link>
              <Link
                to="/channels"
                search={{ sort: 'subscribers' }}
                onClick={handleClose}
                className="text-primary flex items-center gap-3 text-lg font-semibold hover:text-indigo-400"
              >
                <IconUsers className="size-6" />
                <span>Channels</span>
              </Link>
              <Link
                to="/library"
                onClick={handleClose}
                className="text-primary flex items-center gap-3 text-lg font-semibold hover:text-indigo-400"
              >
                <IconBookmark className="size-6" />
                <span>Library</span>
              </Link>
            </div>

            {/* About Section */}
            <div className="space-y-3 py-6">
              <Link
                to="/about"
                onClick={handleClose}
                className="text-primary block text-lg font-semibold hover:text-indigo-400"
              >
                Our Mission
              </Link>
              <Link
                to="/about/dorean"
                onClick={handleClose}
                className="text-primary block text-lg font-semibold hover:text-indigo-400"
              >
                The Dorean Principle
              </Link>
              <Link
                to="/about/add-content"
                onClick={handleClose}
                className="text-primary block text-lg font-semibold hover:text-indigo-400"
              >
                How to Add Content
              </Link>
              <Link
                to="/about/add-church"
                onClick={handleClose}
                className="text-primary block text-lg font-semibold hover:text-indigo-400"
              >
                How to Add Your Church
              </Link>
              <Link
                to="/about/mcp"
                onClick={handleClose}
                className="text-primary block text-lg font-semibold hover:text-indigo-400"
              >
                Use with AI (MCP)
              </Link>
            </div>

            {/* Theme Switcher */}
            <div className="border-t border-gray-200 py-6 dark:border-zinc-800">
              <ThemeSwitcher />
            </div>

            {/* Legal Links */}
            <div className="space-y-3 border-t border-gray-200 py-6 dark:border-zinc-800">
              <Link
                to="/about/theology"
                onClick={handleClose}
                className="text-primary hover:text-primary block text-sm font-medium"
              >
                Statement of Theology
              </Link>
              <Link
                to="/about/terms"
                onClick={handleClose}
                className="text-primary hover:text-primary block text-sm font-medium"
              >
                Terms of Service
              </Link>
              <Link
                to="/about/privacy"
                onClick={handleClose}
                className="text-primary hover:text-primary block text-sm font-medium"
              >
                Privacy Policy
              </Link>
              <Link
                to="/about/dmca"
                onClick={handleClose}
                className="text-primary hover:text-primary block text-sm font-medium"
              >
                DMCA
              </Link>
              <Link
                to="/about/api"
                onClick={handleClose}
                className="text-primary hover:text-primary block text-sm font-medium"
              >
                API
              </Link>
            </div>

            <div className="mb-6">
              <MobileMenuDonateCard />
            </div>

            <footer className="pb-6">
              <p className="text-muted text-xs">
                Let's Church is in the public domain and is operated as a
                non-profit.{' '}
                <Link
                  to="/about"
                  className="text-primary hover:text-indigo-300"
                >
                  Learn more
                </Link>
              </p>
            </footer>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

import { createIsomorphicFn } from '@tanstack/react-start';
import { getCookie, getRequestHeader } from '@tanstack/react-start/server';
import Cookies from 'js-cookie';
import { useSyncExternalStore } from 'react';

export const BROWSER_SIZE_COOKIE_NAME = 'lc-browser-size';
export const BROWSER_SIZE_CHANGE_EVENT = 'browser-size-change';

export type BrowserSize = {
  width: number;
  height: number;
};

const DEFAULT_SIZE: BrowserSize = {
  width: 1920,
  height: 1080,
};

// Typical viewports, for a visitor whose real size we don't know yet (their
// first page view, before the root route writes the cookie). Layout widths are
// computed from this, so guessing a desktop size for a phone would render a
// page several times wider than the screen until hydration fixes it.
const PHONE_SIZE: BrowserSize = { width: 390, height: 844 };
const TABLET_SIZE: BrowserSize = { width: 820, height: 1180 };

/**
 * A best guess at the viewport from the User-Agent. The server and the client
 * see the same string, so both make the same guess and hydration matches.
 * iPadOS Safari presents itself as a Mac, so it gets the desktop guess.
 */
export function guessBrowserSize(userAgent: string | undefined): BrowserSize {
  if (!userAgent) return DEFAULT_SIZE;
  if (
    /iPhone|iPod|Android.+Mobile|Mobile.+Firefox|Windows Phone/i.test(userAgent)
  ) {
    return PHONE_SIZE;
  }
  if (/iPad|Android|Tablet|Silk|Kindle/i.test(userAgent)) {
    return TABLET_SIZE;
  }
  return DEFAULT_SIZE;
}

function parseBrowserSize(
  cookieValue: string | undefined,
  userAgent: string | undefined,
): BrowserSize {
  if (!cookieValue) return guessBrowserSize(userAgent);
  try {
    // The cookie is client-writable, so check its shape before trusting it.
    const parsed: unknown = JSON.parse(cookieValue);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'width' in parsed &&
      'height' in parsed &&
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number' &&
      Number.isFinite(parsed.width) &&
      Number.isFinite(parsed.height) &&
      parsed.width > 0 &&
      parsed.height > 0
    ) {
      return { width: parsed.width, height: parsed.height };
    }
  } catch {
    // Not JSON: fall through to the guess.
  }
  return guessBrowserSize(userAgent);
}

// The size the server rendered with. On the client this is the cookie as it
// stood when the page loaded, captured at module evaluation. Reading it lazily
// would be too late: child routes can hydrate after the root route's mount
// effect has rewritten the cookie with the live window size. Capturing here is
// safe regardless of route/module load order because the only writer of this
// cookie is `setBrowserSize` below, which can't run before this module has
// evaluated (and so before this snapshot is taken).
const hydrationBrowserSize: BrowserSize | null =
  typeof document === 'undefined'
    ? null
    : parseBrowserSize(
        Cookies.get(BROWSER_SIZE_COOKIE_NAME),
        navigator.userAgent,
      );

const getServerBrowserSize = createIsomorphicFn()
  .server(() =>
    parseBrowserSize(
      getCookie(BROWSER_SIZE_COOKIE_NAME),
      getRequestHeader('user-agent'),
    ),
  )
  .client(() => hydrationBrowserSize);

let windowSnapshot: BrowserSize | null = null;

function getWindowBrowserSize(): BrowserSize {
  if (
    windowSnapshot?.width !== window.innerWidth ||
    windowSnapshot.height !== window.innerHeight
  ) {
    windowSnapshot = { width: window.innerWidth, height: window.innerHeight };
  }
  return windowSnapshot;
}

function subscribeToWindowSize(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

/**
 * The live window size. While hydrating it returns the size the server
 * rendered with, so the markup matches; React then re-renders with the real
 * window size. (Computing from `window` during hydration leaves the server's
 * inline styles in the DOM: React doesn't patch attribute mismatches.)
 */
export function useBrowserSize(): BrowserSize {
  return useSyncExternalStore(
    subscribeToWindowSize,
    getWindowBrowserSize,
    () => getServerBrowserSize() ?? DEFAULT_SIZE,
  );
}

export function setBrowserSize(size: BrowserSize) {
  if (typeof window !== 'undefined') {
    Cookies.set(BROWSER_SIZE_COOKIE_NAME, JSON.stringify(size));
    window.dispatchEvent(
      new CustomEvent(BROWSER_SIZE_CHANGE_EVENT, { detail: size }),
    );
  }
}

import type { AnyRouter } from '@tanstack/react-router';

import type { VisitOrigin } from './traffic-source';

// The path and query of the page before this one, when it was reached without a full page
// load. Module state, because only the browser (one visitor) ever sets it.
let previousUrl: string | null = null;

/** Remember each page as it's left, for `getVisitOrigin`. Browser only. */
export function trackPreviousPage(router: AnyRouter) {
  router.subscribe('onBeforeNavigate', ({ fromLocation, pathChanged }) => {
    if (fromLocation && pathChanged) {
      previousUrl = fromLocation.pathname + fromLocation.searchStr;
    }
  });
}

/** Whether the search page was showing results, not its list of trending videos. */
const hasSearched = (params: URLSearchParams) =>
  [...params].some(
    ([key, value]) =>
      !['sort', 'skipLogging'].includes(key) &&
      !['', '[]', 'all-time'].includes(value.trim()),
  );

function internalKind(url: URL) {
  const path = url.pathname;
  if (/^\/dig-deeper(\/|$)/.test(path)) return 'SEARCH';
  if (/^\/search(\/|$)/.test(path)) {
    return hasSearched(url.searchParams) ? 'SEARCH' : 'OTHER';
  }
  // Embeds open videos in a new tab.
  return path.startsWith('/embed/') ? 'EMBED' : 'OTHER';
}

/** How the visitor reached the current page. Sends hostnames, never URLs. */
export function getVisitOrigin(
  from: {
    previousUrl: string | null;
    referrer: string;
    origin: string;
    hash: string;
  } = {
    previousUrl,
    referrer: document.referrer,
    origin: window.location.origin,
    hash: window.location.hash,
  },
): VisitOrigin {
  // Picking up where they left off (see MediaCard) isn't following such a link.
  const seconds = /^#t=(\d{1,5})(?!.*&resume)/.exec(from.hash)?.[1];
  const startSecond = seconds ? Math.min(Number(seconds), 86_400) : null;
  if (from.previousUrl !== null) {
    const previous = new URL(from.previousUrl, from.origin);
    return { internal: internalKind(previous), startSecond };
  }
  let referrer: URL;
  try {
    referrer = new URL(from.referrer);
  } catch {
    return { startSecond };
  }
  // A link opened in a new tab.
  if (referrer.origin === from.origin) {
    return { internal: internalKind(referrer), startSecond };
  }
  // Apps can refer too (android-app://…), but not IPv6 hosts, which the server
  // would reject along with the view.
  const host = /^[a-z0-9.-]{1,253}$/i.test(referrer.hostname)
    ? referrer.hostname
    : null;
  return { referrerHost: host, startSecond };
}

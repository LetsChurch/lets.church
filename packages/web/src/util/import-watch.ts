import { map } from 'nanostores';

// An import (single, bulk or feed) only starts a background workflow; the
// upload record appears once its media has downloaded, minutes later. So after
// an import starts, the channel's uploads list and dashboard poll for a while
// to show new uploads without a reload.

export const IMPORT_WATCH_MS = 10 * 60_000;
export const IMPORT_POLL_MS = 15_000;

/** Per channel: until when (epoch ms) to poll for imported uploads. */
export const $importWatchUntil = map<Record<string, number>>({});

/** Call when an import starts; restarts the window if one is running. */
export function watchForImports(channelId: string, now = Date.now()) {
  $importWatchUntil.setKey(channelId, now + IMPORT_WATCH_MS);
}

/**
 * A query `refetchInterval` for the channel's uploads list or dashboard. Pass
 * the channel id the server returned (undefined before the first load).
 */
export function importPollInterval(
  channelId: string | undefined,
  now = Date.now(),
): number | false {
  if (channelId === undefined) return false;
  const until = $importWatchUntil.get()[channelId];
  return until !== undefined && now < until ? IMPORT_POLL_MS : false;
}

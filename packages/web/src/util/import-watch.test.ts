import { beforeEach, describe, expect, it } from 'vitest';

import {
  $importWatchUntil,
  IMPORT_POLL_MS,
  IMPORT_WATCH_MS,
  importPollInterval,
  watchForImports,
} from './import-watch';

const CHANNEL = 'channel-a';
const OTHER = 'channel-b';

beforeEach(() => {
  $importWatchUntil.set({});
});

describe('import watch', () => {
  it('does not poll before any import starts', () => {
    expect(importPollInterval(CHANNEL, 0)).toBe(false);
  });

  it('polls the channel for the watch window after an import starts', () => {
    watchForImports(CHANNEL, 1_000);

    expect(importPollInterval(CHANNEL, 1_000)).toBe(IMPORT_POLL_MS);
    expect(importPollInterval(CHANNEL, 1_000 + IMPORT_WATCH_MS - 1)).toBe(
      IMPORT_POLL_MS,
    );
    expect(importPollInterval(CHANNEL, 1_000 + IMPORT_WATCH_MS)).toBe(false);
  });

  it('does not poll before the channel has loaded', () => {
    watchForImports(CHANNEL, 0);

    expect(importPollInterval(undefined, 0)).toBe(false);
  });

  it('only polls the channel that imported', () => {
    watchForImports(CHANNEL, 0);

    expect(importPollInterval(OTHER, 0)).toBe(false);
  });

  it('restarts the window when another import starts', () => {
    watchForImports(CHANNEL, 0);
    watchForImports(CHANNEL, IMPORT_WATCH_MS - 1);

    expect(importPollInterval(CHANNEL, IMPORT_WATCH_MS + 1)).toBe(
      IMPORT_POLL_MS,
    );
  });
});

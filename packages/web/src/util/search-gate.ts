import { withVisitorSignal } from '@letschurch/opensearch';
import { TRPCError } from '@trpc/server';

// The limit per address (search-rate-limit.ts) can't stop a scraper that uses
// thousands of addresses. On January 1, 2027 one sent 24,000 searches in eight
// minutes, and search was down for nearly two hours while they all ran, though
// the scraper had long given up on them. This bounds what all visitors together
// can make OpenSearch do.

// A search is up to about four OpenSearch queries at once, and OpenSearch runs 49
// at a time, so this keeps the three web servers together just under that.
const RUNNING = 4;
// At about a second per search, the last in line waits five seconds.
const WAITING = 20;
const MAX_WAIT_MS = 10_000;

export const SEARCH_BUSY_MESSAGE =
  'Search is busy. Wait a moment and try again.';

const busy = () =>
  new TRPCError({ code: 'TOO_MANY_REQUESTS', message: SEARCH_BUSY_MESSAGE });

// Not a server error, so it isn't logged as one.
const left = () => new TRPCError({ code: 'CLIENT_CLOSED_REQUEST' });

/**
 * Run a visitor's OpenSearch queries, and cancel them if the visitor leaves. If
 * one fails, the rest are cancelled too: they'd run on after the search gave up
 * its place, and most likely OpenSearch is overloaded.
 */
export async function searchForVisitor<T>(
  signal: AbortSignal,
  search: () => Promise<T>,
): Promise<T> {
  const failed = new AbortController();
  try {
    return await withVisitorSignal(
      AbortSignal.any([signal, failed.signal]),
      search,
    );
  } catch (error) {
    failed.abort();
    throw signal.aborted ? left() : error;
  }
}

/**
 * Lets `running` calls run at once and `waiting` wait their turn, first come
 * first served. It turns away the rest, and those that wait longer than
 * `maxWaitMs`. One whose `signal` aborts gives up its place at once.
 */
export function createSearchGate({
  running: maxRunning,
  waiting: maxWaiting,
  maxWaitMs,
}: {
  running: number;
  waiting: number;
  maxWaitMs: number;
}) {
  let running = 0;
  const waiting = new Set<() => void>();

  function takeTurn(signal: AbortSignal): Promise<void> {
    if (running < maxRunning) {
      running += 1;
      return Promise.resolve();
    }
    if (waiting.size >= maxWaiting) return Promise.reject(busy());

    return new Promise((resolve, reject) => {
      const leave = () => {
        waiting.delete(start);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      // Takes over the place of the one that finished, so `running` is unchanged.
      const start = () => {
        leave();
        resolve();
      };
      const onAbort = () => {
        leave();
        reject(left());
      };
      const timer = setTimeout(() => {
        leave();
        reject(busy());
      }, maxWaitMs);
      signal.addEventListener('abort', onAbort, { once: true });
      waiting.add(start);
    });
  }

  function giveUpTurn() {
    const [next] = waiting;
    if (next) next();
    else running -= 1;
  }

  return {
    async run<T>(signal: AbortSignal, search: () => Promise<T>): Promise<T> {
      if (signal.aborted) throw left();
      await takeTurn(signal);
      try {
        return await search();
      } finally {
        giveUpTurn();
      }
    },
  };
}

export const searchGate = createSearchGate({
  running: RUNNING,
  waiting: WAITING,
  maxWaitMs: MAX_WAIT_MS,
});

/**
 * The search bar's suggestions, one light query each. Apart from searches, so
 * that neither can hold up the other. Late suggestions are no use, so few wait.
 */
export const suggestGate = createSearchGate({
  running: 4,
  waiting: 8,
  maxWaitMs: 2_000,
});

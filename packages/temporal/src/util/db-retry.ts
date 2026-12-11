import pRetry from 'p-retry';

import { whileHeartbeating } from './heartbeat';

/**
 * Postgres cancels one side of a conflict between serializable transactions
 * (SQLSTATE 40001), and with thousands of uploads storing transcripts at once
 * it does so even between different uploads. The transaction is safe to run
 * again, and doing it here doesn't spend one of the activity's attempts.
 */
const SERIALIZATION_FAILURE = '40001';

export function isSerializationFailure(err: unknown): boolean {
  // Drizzle wraps the driver's error, which carries the code, as its cause.
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    if (
      typeof e === 'object' &&
      'code' in e &&
      e.code === SERIALIZATION_FAILURE
    ) {
      return true;
    }
    e = e instanceof Error ? e.cause : undefined;
  }
  return false;
}

/**
 * Run a serializable transaction, again on a serialization failure.
 * Heartbeats throughout (a no-op outside an activity), since the reruns and
 * their backoff can outlast the activity's heartbeat timeout.
 */
export function retrySerializable<T>(run: () => Promise<T>): Promise<T> {
  return whileHeartbeating(() =>
    pRetry(run, {
      retries: 5,
      minTimeout: 50,
      maxTimeout: 2_000,
      randomize: true,
      shouldRetry: ({ error }) => isSerializationFailure(error),
    }),
  );
}

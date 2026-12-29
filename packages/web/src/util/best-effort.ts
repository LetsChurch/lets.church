import type logger from '@/util/logger';

// The Temporal client waits for an unreachable server for as long as it takes;
// the person whose change is already saved shouldn't.
const MAX_WAIT_MS = 5000;

/**
 * Start background work for a change that is already saved. A failure or a
 * timeout is logged as `message`, never thrown. A call that times out here is
 * still sent if Temporal comes back.
 */
export async function bestEffort(
  log: Pick<typeof logger, 'warn'>,
  message: string,
  run: () => Promise<unknown>,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Timed out waiting for Temporal')),
          MAX_WAIT_MS,
        );
      }),
    ]);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err : new Error(String(err)) },
      message,
    );
  } finally {
    clearTimeout(timer);
  }
}

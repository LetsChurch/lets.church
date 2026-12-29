import { signalSyncListmonkUser } from '@/temporal';
import { bestEffort } from '@/util/best-effort';
import logger from '@/util/logger';

const moduleLogger = logger.child({ module: 'util/listmonk-sync' });

/**
 * Call after committing a change to who an account can be emailed as: its
 * verified address, a deletion, or a ban (docs/listmonk.md).
 */
export function syncListmonkUser(appUserId: string): Promise<void> {
  return bestEffort(
    moduleLogger.child({ appUserId }),
    'Could not sync the account to listmonk; the nightly run will',
    () => signalSyncListmonkUser(appUserId),
  );
}

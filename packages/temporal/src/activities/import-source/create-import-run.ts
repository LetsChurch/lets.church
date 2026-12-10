import { ChannelImportRun, db } from '@letschurch/db';

import { withHeartbeat } from '../../util/heartbeat';

/**
 * Create a new import run record.
 * Returns the created run ID.
 */
async function createImportRunUnheartbeated(
  importSourceId: string,
): Promise<string> {
  const [run] = await db
    .insert(ChannelImportRun)
    .values({
      importSourceId,
      status: 'IN_PROGRESS',
      itemsFound: 0,
      itemsImported: 0,
      itemsSkipped: 0,
      itemsFailed: 0,
    })
    .returning();

  if (!run)
    throw new Error(
      `Failed to create import run for source: ${importSourceId}`,
    );
  return run.id;
}

export const createImportRun = withHeartbeat(createImportRunUnheartbeated);

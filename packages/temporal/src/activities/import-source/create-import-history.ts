import { db, ImportHistory } from '@letschurch/db';

import { withHeartbeat } from '../../util/heartbeat';
import logger from '../../util/logger';

const moduleLogger = logger.child({
  module: 'activity/create-import-history',
});

export type CreateImportHistoryParams = {
  importSourceId: string;
  uploadRecordId: string | null;
  title: string;
  description?: string;
  url: string;
  publishedAt: Date | string;
};

/**
 * Create an ImportHistory record for a successfully imported item.
 */
async function createImportHistoryUnheartbeated(
  params: CreateImportHistoryParams,
): Promise<void> {
  await db.insert(ImportHistory).values({
    importSourceId: params.importSourceId,
    uploadRecordId: params.uploadRecordId,
    title: params.title,
    description: params.description || null,
    url: params.url,
    publishedAt: new Date(params.publishedAt),
  });

  moduleLogger.info('Created import history record', {
    importSourceId: params.importSourceId,
    uploadRecordId: params.uploadRecordId,
    title: params.title,
  });
}

export const createImportHistory = withHeartbeat(
  createImportHistoryUnheartbeated,
);

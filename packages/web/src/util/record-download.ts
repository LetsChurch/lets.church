import { db, UploadDownload, type UploadDownloadKind } from '@letschurch/db';
import { isbot } from 'isbot';

import logger from '@/util/logger';
import { getViewerHash } from '@/util/viewer-hash';

const moduleLogger = logger.child({ module: 'util/record-download' });

// `isbot` takes any short or unfamiliar user agent for a bot, which most podcast
// apps have ("AntennaPod/3.4.0", "okhttp/4.9.3"), so episodes get a list of
// their own: crawlers, scripts, and directories checking a feed.
const PODCAST_BOT =
  /bot\b|crawl|spider|slurp|preview|monitor|validat|feedfetcher|^itms|curl|wget|python|^node\b|headless/i;

export function isDownloadBot(
  userAgent: string | null,
  kind: (typeof UploadDownloadKind.enumValues)[number],
) {
  if (kind !== 'PODCAST') return isbot(userAgent);
  return !userAgent || PODCAST_BOT.test(userAgent);
}

/**
 * Count a download once per person per day, however many requests it takes
 * (podcast apps fetch an episode in pieces). Even a first request for two bytes
 * counts: Apple's player sends one when someone presses play, and may go straight
 * to the redirected link for the rest. The caller must already have
 * checked that they may view the upload. Never throws: a download must not fail
 * over its statistics.
 */
export async function recordDownload(
  headers: Headers,
  appUserId: string | null | undefined,
  uploadRecordId: string,
  kind: (typeof UploadDownloadKind.enumValues)[number],
) {
  if (isDownloadBot(headers.get('user-agent'), kind)) return;
  try {
    const viewHash = await getViewerHash(headers, appUserId);
    if (viewHash === null) return;
    await db
      .insert(UploadDownload)
      .values({ uploadRecordId, kind, viewHash })
      .onConflictDoNothing();
  } catch (error) {
    moduleLogger.warn(
      {
        uploadRecordId,
        context: {
          kind,
          error: error instanceof Error ? error.message : String(error),
        },
      },
      'Failed to record download',
    );
  }
}

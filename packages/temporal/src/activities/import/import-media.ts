import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { getLocation } from '@letschurch/s3/locations';
import { Context } from '@temporalio/activity';
import mime from 'mime';
import { mkdirp } from 'mkdirp';
import { rimraf } from 'rimraf';
import sanitizeFilename from 'sanitize-filename';
import { v4 as uuid } from 'uuid';

import {
  createUploadRecord,
  type UploadRecordCreateData,
  updateUploadRecord,
} from '../../client';
import { PRIORITY_IMPORT } from '../../queues';
import { whileHeartbeating } from '../../util/heartbeat';
import { downloadFromUrl } from '../../util/import';
import { downloadUrl, THUMBNAIL_DOWNLOAD } from '../../util/import/download';
import logger from '../../util/logger';

const moduleLogger = logger.child({
  module: 'temporal/activities/import/import-media',
});

const WORK_DIR = process.env.IMPORT_WORKING_DIRECTORY ?? '/data/import';

// Heartbeat on a timer for the whole activity, not just on download/upload
// progress: steps like yt-dlp's merge, DB calls and the thumbnail upload report
// nothing, and the short heartbeat timeout this allows is what lets Temporal
// retry an import promptly when a deploy replaces its worker.
export default function importMedia(
  ...args: Parameters<typeof runImportMedia>
) {
  return whileHeartbeating(() => runImportMedia(...args));
}

async function runImportMedia(
  url: string,
  {
    trimSilence = false,
    thumbnailUrl,
    ...data
  }: UploadRecordCreateData & {
    trimSilence?: boolean;
    // Artwork to use when the downloader doesn't produce its own thumbnail
    // (plain media URLs never do), e.g. a podcast's cover image.
    thumbnailUrl?: string | null;
  },
) {
  const activityLogger = moduleLogger.child({
    temporalActivity: 'importMedia',
    context: {
      args: {
        url,
        channelSlug: data.channelSlug,
      },
      meta: JSON.stringify({ data }),
    },
  });

  const heartbeat = (arg?: string) => Context.current().heartbeat(arg);
  // Aborted once this worker hears Temporal gave up on the attempt (e.g. a
  // heartbeat timeout after a network blip), so a stale attempt stops
  // uploading and, if it heard in time, doesn't finalize over the retry.
  const signal = Context.current().cancellationSignal;
  const creationOperationId =
    Context.current().info.workflowExecution?.workflowId;
  if (!creationOperationId) {
    throw new Error(
      'Import workflow ID is required to create an upload record',
    );
  }

  let uploadRecordId: string;
  let storageLocation: string;
  const dir = join(WORK_DIR, uuid());
  await mkdirp(dir);

  let mediaUploadKey: string;
  let thumbnailUploadKey: string | null = null;

  try {
    const { mediaPath, thumbnailPath: downloadedThumbnailPath } =
      await downloadFromUrl(url, {
        dir,
        logger: activityLogger,
        heartbeat,
      });

    let thumbnailPath = downloadedThumbnailPath;
    if (!thumbnailPath && thumbnailUrl) {
      // Best-effort: missing artwork shouldn't fail the media import.
      try {
        thumbnailPath = await downloadUrl(
          thumbnailUrl,
          dir,
          activityLogger,
          heartbeat,
          THUMBNAIL_DOWNLOAD,
        );
      } catch (e) {
        activityLogger.warn(
          { err: e instanceof Error ? e : new Error(String(e)) },
          'Failed to download fallback thumbnail',
        );
      }
    }

    // Placement happens at record creation (on a DB-backed worker); the
    // downloaded size lets it reserve capacity for source + output.
    const created = await createUploadRecord(
      { ...data, sourceBytes: (await stat(mediaPath)).size },
      creationOperationId,
      { priorityKey: PRIORITY_IMPORT },
    );
    uploadRecordId = created.id;
    storageLocation = created.storageLocation;
    const { ingest: ingestS3 } = getLocation(created.storageLocation);
    mediaUploadKey = `${uploadRecordId}/${uuid()}`;

    await ingestS3.putFileMultipart({
      key: mediaUploadKey,
      contentType:
        mime.getType(extname(mediaPath)) ?? 'application/octet-stream',
      path: mediaPath,
      onProgress: (progress: number) =>
        heartbeat(`uploading ${Math.round(progress * 1000) / 10}%`),
      signal,
    });

    if (thumbnailPath) {
      thumbnailUploadKey = `${uploadRecordId}/${uuid()}`;

      await ingestS3.putFile({
        key: thumbnailUploadKey,
        contentType:
          mime.getType(extname(thumbnailPath)) ?? 'application/octet-stream',
        path: thumbnailPath,
      });
    }

    // Create originalFileName from sanitized title + file extension
    const extension = extname(mediaPath).slice(1); // Remove leading dot
    const sanitizedTitle = sanitizeFilename((data.title as string) || 'media');
    const originalFileName = extension
      ? `${sanitizedTitle}.${extension}`
      : sanitizedTitle;

    signal.throwIfAborted();
    await updateUploadRecord(uploadRecordId, {
      finalizedUploadKey: mediaUploadKey,
      uploadFinalizedAt: new Date(),
      originalFileName,
    });
  } catch (e) {
    activityLogger.error(
      { err: e instanceof Error ? e : new Error(String(e)) },
      'Failed to import media',
    );
    throw e;
  } finally {
    await rimraf(dir);
  }

  return {
    uploadRecordId,
    storageLocation,
    mediaUploadKey,
    thumbnailUploadKey,
  };
}

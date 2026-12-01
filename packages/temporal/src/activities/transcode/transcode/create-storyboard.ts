import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { LcS3Client } from '@letschurch/s3';
import { getLocation } from '@letschurch/s3/locations';
import { Context } from '@temporalio/activity';
import { execa } from 'execa';
import fastGlob from 'fast-glob';
import { mkdirp } from 'mkdirp';
import pMap from 'p-map';
import { rimraf } from 'rimraf';
import sharp from 'sharp';

import { locationFromArg } from '../../../storage/legacy';
import { unversionPlaylistUris } from '../../../util/hls';
import logger from '../../../util/logger';
import { compactProcessError } from '../../../util/process-error';
import {
  buildStoryboardVtt,
  countSampledFrames,
  ffmpegStoryboardArgs,
  isStoryboardSheet,
  lowestVideoVariant,
  playlistDuration,
  playlistFiles,
  STORYBOARD_COLUMNS,
  STORYBOARD_ROWS,
  STORYBOARD_VTT,
  storyboardFrameCount,
  storyboardFrameSize,
  storyboardInterval,
} from '../../../util/storyboard';

const moduleLogger = logger.child({
  module: 'temporal/activities/transcode/create-storyboard',
});

const WORK_DIR =
  process.env.STORYBOARD_WORKING_DIRECTORY ?? '/data/storyboards';

export type CreateStoryboardResult =
  | { status: 'created'; sheets: number; interval: number }
  | { status: 'skipped'; reason: 'no-video' | 'too-short' };

/**
 * Build the timeline storyboard (see util/storyboard) for one upload from its
 * lowest video rendition in the public bucket, and upload the sprite sheets
 * and storyboard.vtt next to the rest of the upload's public files.
 *
 * The rendition is copied down through the S3 API, not read from the public
 * CDN URL: a backfill over the whole library would otherwise pull terabytes
 * through the CDN (and evict what viewers are watching from its cache), and
 * the bucket origin itself isn't publicly readable in production.
 */
export default async function createStoryboard(
  uploadRecordId: string,
  // Workers on this queue have no DB access, so the workflow passes the
  // record's location.
  storageLocation?: string,
): Promise<CreateStoryboardResult> {
  const publicS3 = getLocation(locationFromArg(storageLocation)).public;
  const activityLogger = moduleLogger.child({
    temporalActivity: 'createStoryboard',
    context: { args: { uploadRecordId } },
  });
  const signal = Context.current().cancellationSignal;
  const workingDir = join(WORK_DIR, uploadRecordId);

  // Read with the versions off the URIs (see versionPlaylistUris): they name
  // the bucket's files, and the local copy below must name local files.
  const master = unversionPlaylistUris(
    await publicS3.getObjectText(`${uploadRecordId}/master.m3u8`),
  );
  const variant = lowestVideoVariant(master);
  if (!variant) {
    activityLogger.info('No video variant; skipping storyboard');
    return { status: 'skipped', reason: 'no-video' };
  }
  const variantPlaylist = unversionPlaylistUris(
    await publicS3.getObjectText(`${uploadRecordId}/${variant}`),
  );
  const duration = playlistDuration(variantPlaylist);
  const interval = storyboardInterval(duration);
  if (storyboardFrameCount(duration, interval) === 0) {
    activityLogger.info('Too short for a storyboard; skipping');
    return { status: 'skipped', reason: 'too-short' };
  }
  const renditionDir = join(workingDir, 'rendition');

  try {
    await mkdirp(renditionDir);

    const files = playlistFiles(variantPlaylist);
    activityLogger.info(`Downloading ${variant} (${files.length} files)`);
    await writeFile(join(renditionDir, 'index.m3u8'), variantPlaylist);
    await pMap(
      files,
      async (file) => {
        await publicS3.streamObjectToFile(
          `${uploadRecordId}/${file}`,
          join(renditionDir, file),
          { signal },
        );
        Context.current().heartbeat(`download ${file}`);
      },
      { concurrency: 8, signal },
    );

    activityLogger.info(
      `Sampling ${variant} every ${interval}s (duration ${duration.toFixed(1)}s)`,
    );
    const proc = execa(
      'ffmpeg',
      ffmpegStoryboardArgs(join(renditionDir, 'index.m3u8'), interval),
      { cwd: workingDir, cancelSignal: signal },
    );
    proc.stdout?.on('data', () => Context.current().heartbeat('ffmpeg'));
    const { stderr } = await proc.catch((err: unknown) => {
      throw compactProcessError(err);
    });

    return await publishStoryboard({
      uploadRecordId,
      publicS3,
      dir: workingDir,
      durationSeconds: duration,
      interval,
      ffmpegStderr: String(stderr),
      signal,
      log: activityLogger,
    });
  } finally {
    await rimraf(workingDir);
  }
}

/**
 * Upload the sprite sheets ffmpeg wrote to `dir` (see util/storyboard's
 * ffmpeg args) and their storyboard.vtt, then delete any sheets a previous,
 * longer run left behind. Shared by createStoryboard and createThumbnails.
 */
export async function publishStoryboard({
  uploadRecordId,
  publicS3,
  dir,
  durationSeconds,
  interval,
  ffmpegStderr,
  signal,
  log,
}: {
  uploadRecordId: string;
  publicS3: LcS3Client;
  dir: string;
  durationSeconds: number;
  interval: number;
  /** ffmpeg's stderr, for the showinfo frame count. */
  ffmpegStderr: string;
  signal: AbortSignal;
  log: { info: (message: string) => unknown };
}): Promise<Extract<CreateStoryboardResult, { status: 'created' }>> {
  const sheets = (await fastGlob('storyboard_*.jpg', { cwd: dir })).sort();
  const first = sheets[0];
  if (!first) {
    throw new Error('ffmpeg produced no storyboard sheets');
  }
  const { width = 0, height = 0 } = await sharp(
    await readFile(join(dir, first)),
  ).metadata();
  const { width: frameWidth, height: frameHeight } = storyboardFrameSize(
    width,
    height,
  );

  // Cue exactly the frames ffmpeg sampled: the stated duration can differ
  // slightly from the stream's, so the prediction can be off by one either
  // way. Whatever the count, keep the cues within the sheets actually
  // written (never past the last one, and reaching into it).
  const perSheet = STORYBOARD_COLUMNS * STORYBOARD_ROWS;
  const sampled = countSampledFrames(ffmpegStderr);
  const frames = Math.min(
    Math.max(
      sampled || storyboardFrameCount(durationSeconds, interval),
      (sheets.length - 1) * perSheet + 1,
    ),
    sheets.length * perSheet,
  );
  const vttPath = join(dir, STORYBOARD_VTT);
  await writeFile(
    vttPath,
    buildStoryboardVtt({
      durationSeconds,
      interval,
      frameWidth,
      frameHeight,
      frames,
    }),
  );

  for (const sheet of sheets) {
    Context.current().heartbeat(`upload ${sheet}`);
    const path = join(dir, sheet);
    await publicS3.retryablePutFile({
      key: `${uploadRecordId}/${sheet}`,
      contentType: 'image/jpeg',
      path,
      contentLength: (await stat(path)).size,
      signal,
    });
  }
  // The index goes last, so a reader never sees cues for sheets that
  // aren't uploaded yet.
  await publicS3.retryablePutFile({
    key: `${uploadRecordId}/${STORYBOARD_VTT}`,
    contentType: 'text/vtt',
    path: vttPath,
    contentLength: (await stat(vttPath)).size,
    signal,
  });

  // A shorter re-run writes fewer sheets; drop the previous run's extras
  // (only after the new index is up, so it never points at a missing one).
  const written = new Set(sheets);
  const staleKeys: string[] = [];
  for await (const key of publicS3.listKeys(`${uploadRecordId}/`)) {
    const filename = key.slice(uploadRecordId.length + 1);
    if (isStoryboardSheet(filename) && !written.has(filename)) {
      staleKeys.push(key);
    }
  }
  if (staleKeys.length > 0) {
    log.info(`Deleting ${staleKeys.length} stale storyboard sheets`);
    await publicS3.deleteKeys(staleKeys, () =>
      Context.current().heartbeat('delete stale sheets'),
    );
  }

  log.info(
    `Uploaded storyboard: ${sheets.length} sheets of ${frameWidth}x${frameHeight} frames`,
  );
  return { status: 'created', sheets: sheets.length, interval };
}

import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { getLocation } from '@letschurch/s3/locations';
import { Context } from '@temporalio/activity';
import { chunk, compact, maxBy } from 'es-toolkit';
import fastGlob from 'fast-glob';
import { mkdirp } from 'mkdirp';
import pMap from 'p-map';
import pRetry from 'p-retry';
import { rimraf } from 'rimraf';

import { updateUploadRecord } from '../../../client';
import { locationFromArg } from '../../../storage/legacy';
import { amaDeviceBudget } from '../../../util/ama-budget';
import {
  probeToDecodeCost,
  resolveHwAccel,
  hasPrimaryVideoStream,
  maxKeyframeGap,
  runFfmpegThumbnails,
  ffmpegCanDropToKeyframes,
  keyframeScanWorthwhile,
  keyframeThumbnailsUnusable,
  runFfprobeKeyframes,
  type ThumbnailStoryboard,
  thumbnailsFitKeyframes,
  thumbnailsUseAma,
} from '../../../util/ffmpeg';
import { concatThumbs, imageToBlurhash } from '../../../util/images';
import logger from '../../../util/logger';
import { compactProcessError } from '../../../util/process-error';
import {
  storyboardFrameCount,
  storyboardInterval,
} from '../../../util/storyboard';
import type { Probe } from '../../../util/zod';
import {
  type CreateStoryboardResult,
  publishStoryboard,
} from './create-storyboard';

const moduleLogger = logger.child({
  module: 'temporal/activities/transcode/create-thumbnails',
});

const WORK_DIR = process.env.THUMBNAILS_WORKING_DIRECTORY ?? '/data/thumbnails';

// Inside the working directory, so the thumbnail glob (*.jpg) skips the sheets.
const STORYBOARD_DIR = 'storyboard';

export type CreateThumbnailsResult = {
  /**
   * The timeline storyboard made from the same decode. When created, its
   * sheets and VTT are uploaded but the record isn't marked yet: the caller
   * marks it. Null when none was made (not asked for, the AMA path, a
   * keyframe-only decode, an unknown duration, or it failed), so the caller
   * falls back to generateStoryboardWorkflow.
   */
  storyboard: CreateStoryboardResult | null;
};

export default async function createThumbnails(
  uploadRecordId: string,
  s3UploadKey: string,
  probe: Probe,
  // Workers on this queue have no DB access, so the workflow passes the
  // record's location. Absent for workflows started before locations existed.
  storageLocation?: string,
  // Also make the timeline storyboard. Only processMedia asks: it marks the
  // upload afterwards (remakeThumbnailsWorkflow doesn't, so it leaves the
  // storyboard alone).
  options: { storyboard?: boolean } = {},
): Promise<CreateThumbnailsResult> {
  const { ingest: ingestS3, public: publicS3 } = getLocation(
    locationFromArg(storageLocation),
  );
  const activityLogger = moduleLogger.child({
    temporalActivity: 'createThumbnails',
    context: {
      args: {
        uploadRecordId,
        s3UploadKey,
      },
    },
  });

  // A reprocessing run must hide candidates from the previous run until every
  // new frame is available. This is also the explicit "in progress" signal
  // consumed by the dashboard polling query.
  await updateUploadRecord(uploadRecordId, {
    thumbnailCount: null,
  });

  const cancellationSignal = Context.current().cancellationSignal;
  const workingDir = join(WORK_DIR, s3UploadKey);

  activityLogger.info('Making working directory');
  await mkdirp(workingDir);
  const downloadPath = join(workingDir, 'download');

  await ingestS3.streamObjectToFile(s3UploadKey, downloadPath, {
    signal: cancellationSignal,
    heartbeat: () => Context.current().heartbeat('download'),
  });

  Context.current().heartbeat();

  // On the AMA path, thumbnail extraction hardware-decodes the whole source and
  // JPEG-encodes on-device, so it claims device budget (1 jpeg_ama session + the
  // source decode pixels) before running ffmpeg — the same dual-constraint pool
  // the transcode encoder uses, so the two can't jointly oversubscribe the
  // device. No-op on the software path.
  const hwAccel = resolveHwAccel();
  let releaseBudget: () => void = () => {};
  let generatedThumbnailCount = 0;
  let storyboardResult: CreateStoryboardResult | null = null;

  try {
    if (thumbnailsUseAma(probe, hwAccel)) {
      // Hardware thumbnail extraction = 1 jpeg_ama session + the source decode
      // load. Charged against the same device budget as transcode encode work.
      const cost = { sessions: 1, pixels: probeToDecodeCost(probe) };
      activityLogger.info(
        `Acquiring AMA device budget for thumbnails (sessions: ${cost.sessions}, pixels: ${cost.pixels.toFixed(
          2,
        )}; free sessions ${amaDeviceBudget.freeSessions()}/${amaDeviceBudget.max.sessions}, pixels ${amaDeviceBudget
          .freePixels()
          .toFixed(2)}/${amaDeviceBudget.max.pixels})`,
      );
      const waitHeartbeat = setInterval(
        () =>
          Context.current().heartbeat('waiting for AMA budget (thumbnails)'),
        30_000,
      );
      try {
        releaseBudget = await amaDeviceBudget.acquire(cost, cancellationSignal);
      } finally {
        clearInterval(waitHeartbeat);
      }
    }

    const durationSeconds = Number(probe.format.duration);

    // In software, decode only the keyframes when they're dense enough for
    // the thumbnails (thumbnailsFitKeyframes) and this ffmpeg can drop the
    // rest (ffmpegCanDropToKeyframes). The storyboard needs a frame every few
    // seconds, so it then comes from generateStoryboardWorkflow.
    let keyframesOnly = false;
    if (
      !thumbnailsUseAma(probe, hwAccel) &&
      hasPrimaryVideoStream(probe) &&
      keyframeScanWorthwhile(probe) &&
      (await ffmpegCanDropToKeyframes())
    ) {
      try {
        // Reads the whole file: heartbeat while it streams its packet list.
        const scan = runFfprobeKeyframes(
          workingDir,
          downloadPath,
          probe,
          cancellationSignal,
        );
        scan.stdout?.on('data', () => Context.current().heartbeat('ffprobe'));
        const { stdout } = await scan;
        const gap = maxKeyframeGap(String(stdout), durationSeconds);
        keyframesOnly = thumbnailsFitKeyframes(probe, gap);
        activityLogger.info(
          `Longest keyframe gap ${gap?.toFixed(1) ?? 'unknown'}s: ${
            keyframesOnly ? 'decoding keyframes only' : 'decoding every frame'
          }`,
        );
      } catch (e) {
        if (cancellationSignal.aborted) throw e;
        const err = compactProcessError(e);
        activityLogger.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'Could not list keyframes; decoding every frame',
        );
      }
      Context.current().heartbeat();
    }

    // When asked, the same decode also samples the timeline storyboard
    // (full software decode only; otherwise generateStoryboardWorkflow makes
    // it).
    const interval = storyboardInterval(durationSeconds);
    let storyboard: ThumbnailStoryboard | undefined;
    if (
      !options.storyboard ||
      thumbnailsUseAma(probe, hwAccel) ||
      keyframesOnly
    ) {
      storyboardResult = null;
    } else if (!hasPrimaryVideoStream(probe)) {
      // e.g. audio with cover art: no renditions, so no storyboard either.
      storyboardResult = { status: 'skipped', reason: 'no-video' };
    } else if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      // No container duration: generateStoryboardWorkflow gets it from the
      // renditions' playlist instead.
      storyboardResult = null;
    } else if (storyboardFrameCount(durationSeconds, interval) === 0) {
      storyboardResult = { status: 'skipped', reason: 'too-short' };
    } else {
      storyboard = { interval, dir: STORYBOARD_DIR };
      await mkdirp(join(workingDir, STORYBOARD_DIR));
    }

    const runFfmpeg = async (
      sb: ThumbnailStoryboard | undefined,
      kfOnly: boolean,
    ) => {
      const proc = runFfmpegThumbnails(
        workingDir,
        downloadPath,
        probe,
        cancellationSignal,
        hwAccel,
        sb,
        kfOnly,
      );
      proc.stdout?.on('data', () => Context.current().heartbeat('stdout'));
      proc.stderr?.on('data', () => Context.current().heartbeat('stderr'));
      const { stderr, stdout } = await proc.catch((err: unknown) => {
        throw compactProcessError(err);
      });
      return { stderr: String(stderr), progress: String(stdout) };
    };

    activityLogger.info(
      storyboard
        ? `Creating thumbnails and storyboard (every ${interval}s) with ffmpeg`
        : 'Creating thumbnails with ffmpeg',
    );
    let ffmpegStderr = '';
    try {
      const run = await runFfmpeg(storyboard, keyframesOnly);
      ffmpegStderr = run.stderr;
      if (keyframesOnly && keyframeThumbnailsUnusable(run.progress)) {
        throw new Error('Keyframe-only decode repeated or lost frames');
      }
    } catch (e) {
      if ((!storyboard && !keyframesOnly) || cancellationSignal.aborted) {
        throw e;
      }
      // The storyboard and the keyframe-only shortcut are nice to have: never
      // let them cost the thumbnails. Retry with a plain full decode
      // (generateStoryboardWorkflow makes the storyboard instead).
      activityLogger.warn(
        { err: e instanceof Error ? e : new Error(String(e)) },
        storyboard
          ? 'ffmpeg failed with the storyboard output; retrying thumbnails alone'
          : 'ffmpeg failed decoding keyframes only; retrying with every frame',
      );
      storyboard = undefined;
      storyboardResult = null;
      await rimraf(join(workingDir, '*.jpg'), { glob: true });
      await runFfmpeg(undefined, false);
    }
    // The device is done decoding; release before the CPU/IO tail (uploads,
    // blurhash, hovernail). Idempotent with the finally below.
    releaseBudget();
    const thumbnailJpgs = (await fastGlob(join(workingDir, '*.jpg'))).sort();
    generatedThumbnailCount = thumbnailJpgs.length;
    const thumbnailsWithSizes = await pMap(
      thumbnailJpgs,
      async (p) => ({
        path: p,
        size: (await stat(p)).size,
      }),
      { concurrency: 5 },
    );
    Context.current().heartbeat();
    activityLogger.info('Uploading thumbnails');
    const largestThumbnail = maxBy(thumbnailsWithSizes, (t) => t.size)?.path;
    if (largestThumbnail) {
      // Upload the largest thumbnail as the video thumbnail
      Context.current().heartbeat();
      activityLogger.info(`Uploading thumbnail: ${largestThumbnail}`);
      const key = `${uploadRecordId}/${basename(largestThumbnail)}`;
      await publicS3.retryablePutFile({
        key,
        contentType: 'image/jpeg',
        path: largestThumbnail,
        contentLength: (await stat(largestThumbnail)).size,
        signal: Context.current().cancellationSignal,
      });
      await pRetry(
        async (attempt) => {
          activityLogger.info(`Setting thumbnail path: attempt ${attempt}`);

          const blurhash = await imageToBlurhash(largestThumbnail);

          await updateUploadRecord(uploadRecordId, {
            // Always record the automatic frame; the displayed default is
            // skipped while the editor has chosen the channel default (see
            // the background updateUploadRecord activity).
            autoThumbnailPath: key,
            autoThumbnailBlurhash: blurhash,
            defaultThumbnailPath: key,
            defaultThumbnailBlurhash: blurhash,
          });
        },
        {
          retries: 5,
          onFailedAttempt: (e) => {
            activityLogger.warn(
              `${e.attemptNumber}: Failed to set thumbnail path: ${e}`,
            );
          },
        },
      );
      Context.current().heartbeat();
      activityLogger.info(`Done uploading thumbnail: ${largestThumbnail}`);
    }
    // Upload the remaining thumbnails
    for (const path of thumbnailJpgs) {
      // Skip uploading the largest thumbnail here (already uploaded above).
      // `continue`, not `return` — a `return` would abandon the rest of the
      // thumbnails and the hovernail generation below.
      if (path === largestThumbnail) {
        continue;
      }

      Context.current().heartbeat();
      activityLogger.info(`Uploading thumbnail: ${path}`);
      await publicS3.retryablePutFile({
        key: `${uploadRecordId}/${basename(path)}`,
        contentType: 'image/jpeg',
        path,
        contentLength: (await stat(path)).size,
        signal: Context.current().cancellationSignal,
      });
      Context.current().heartbeat();
      activityLogger.info(`Done uploading thumbnail: ${path}`);
    }
    const chunkSize = Math.ceil(thumbnailsWithSizes.length / 5);
    const thumbnailsWithSizesChunks = chunk(thumbnailsWithSizes, chunkSize);
    const pickedThumbnails = compact(
      thumbnailsWithSizesChunks.map(
        (chunks) => maxBy(chunks, (c) => c.size)?.path,
      ),
    );
    Context.current().heartbeat();
    activityLogger.info({ context: { pickedThumbnails } });
    await concatThumbs(workingDir, pickedThumbnails);
    activityLogger.info('Uploading hovernail');
    const path = join(workingDir, 'hovernail.jpg');
    await publicS3.retryablePutFile({
      key: `${uploadRecordId}/hovernail.jpg`,
      contentType: 'image/jpeg',
      contentLength: (await stat(path)).size,
      path,
      signal: Context.current().cancellationSignal,
    });
    Context.current().heartbeat();
    activityLogger.info('Done uploading hovernail');

    // Publish the candidate count and completion signal together, only after
    // all individual frames and the hovernail have finished uploading. This
    // keeps clients from constructing URLs for objects that are not available
    // yet. (Before the storyboard, which mustn't hold it up.)
    await pRetry(
      async (attempt) => {
        activityLogger.info(
          `Publishing generated thumbnails: attempt ${attempt}`,
        );
        await updateUploadRecord(uploadRecordId, {
          thumbnailCount: generatedThumbnailCount,
        });
      },
      {
        retries: 5,
        onFailedAttempt: (e) => {
          activityLogger.warn(
            `${e.attemptNumber}: Failed to publish generated thumbnails: ${e}`,
          );
        },
      },
    );

    if (storyboard) {
      try {
        storyboardResult = await publishStoryboard({
          uploadRecordId,
          publicS3,
          dir: join(workingDir, storyboard.dir),
          durationSeconds,
          interval: storyboard.interval,
          ffmpegStderr,
          signal: cancellationSignal,
          log: activityLogger,
        });
      } catch (e) {
        if (cancellationSignal.aborted) throw e;
        // Left to generateStoryboardWorkflow (storyboardResult stays null).
        activityLogger.warn(
          { err: e instanceof Error ? e : new Error(String(e)) },
          'Failed to publish the storyboard',
        );
      }
    }
  } catch (e) {
    activityLogger.error(
      { err: e instanceof Error ? e : new Error(String(e)) },
      'Failed to create thumbnails',
    );
    throw e;
  } finally {
    // Safety net: return any still-held device budget (e.g. ffmpeg threw before
    // the post-decode release). Idempotent, so the success path's earlier
    // release makes this a no-op.
    releaseBudget();
    await rimraf(workingDir);
  }

  return { storyboard: storyboardResult };
}

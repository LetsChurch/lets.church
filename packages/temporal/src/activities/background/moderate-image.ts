import { join } from 'node:path';

import {
  AppUser,
  Channel,
  db,
  ImageModeration,
  Organization,
  UploadRecord,
} from '@letschurch/db';
import { getLocation } from '@letschurch/s3/locations';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { mkdirp } from 'mkdirp';
import { nanoid } from 'nanoid';
import { rimraf } from 'rimraf';

import { whileHeartbeating } from '../../util/heartbeat';
import {
  IMAGE_POLICY_AREA_IDS,
  IMAGE_POLICY_VERSION,
  JEV_IMAGE_MODEL,
  jevImageModerationQuestions,
} from '../../util/image-moderation-policy';
import { isJevConfigured, jevModelId } from '../../util/jev';
import logger from '../../util/logger';
import { moderationImages } from '../../util/moderation-image';
import { isFlagged } from '../../util/moderation-policy';
import type { ImagePostProcessValue } from '../../util/types';
import { mapUploadTypeToStateType } from './create-upload-state';
import { rethrowJevFailure, screenWithJev } from './moderate-upload';

const moduleLogger = logger.child({
  module: 'temporal/activities/background/moderate-image',
});

const WORK_DIR =
  process.env.PROCESS_IMAGE_WORKING_DIRECTORY ?? '/data/process-image';

/** A processed image and what it was uploaded for (see processImage). */
export type ModerationImage = {
  path: string;
  imageType: ImagePostProcessValue;
  /** The upload, channel, organization or user it belongs to. */
  targetId: string;
};

function imageOwner({ imageType, targetId }: ModerationImage) {
  switch (imageType) {
    case 'thumbnail':
      return { uploadRecordId: targetId };
    case 'profileAvatar':
      return { appUserId: targetId };
    case 'channelAvatar':
    case 'channelCover':
    case 'channelDefaultThumbnail':
      return { channelId: targetId };
    case 'organizationAvatar':
    case 'organizationCover':
      return { organizationId: targetId };
  }
}

/**
 * Where the image is stored now, or why not to screen it. While the screen
 * waits or retries, a storage move can take the file elsewhere, and its owner
 * can be deleted or given another image. A replaced avatar or cover is deleted;
 * an upload's thumbnail stays public at its link, so it's screened even when
 * another has replaced it or won before it was applied.
 */
async function findImage(
  image: ModerationImage,
): Promise<{ location: string } | { skip: 'not-in-use' | 'channel-excluded' }> {
  const { path, imageType, targetId } = image;
  const excluded = Channel.excludeFromModeration;
  const never = sql<boolean>`false`;
  const rows = async () => {
    switch (imageType) {
      case 'thumbnail':
        return db
          .select({ excluded, location: UploadRecord.storageLocation })
          .from(UploadRecord)
          .innerJoin(Channel, eq(Channel.id, UploadRecord.channelId))
          .where(
            and(
              eq(UploadRecord.id, targetId),
              isNull(UploadRecord.deletedAt),
              isNull(Channel.deletedAt),
            ),
          );
      case 'channelAvatar':
      case 'channelCover':
      case 'channelDefaultThumbnail': {
        const [column, location] = {
          channelAvatar: [Channel.avatarPath, Channel.avatarLocation] as const,
          channelCover: [Channel.coverPath, Channel.coverLocation] as const,
          channelDefaultThumbnail: [
            Channel.defaultThumbnailPath,
            Channel.defaultThumbnailLocation,
          ] as const,
        }[imageType];
        return db
          .select({ excluded, location })
          .from(Channel)
          .where(
            and(
              eq(Channel.id, targetId),
              isNull(Channel.deletedAt),
              eq(column, path),
            ),
          );
      }
      case 'organizationAvatar':
      case 'organizationCover': {
        const [column, location] =
          imageType === 'organizationAvatar'
            ? ([Organization.avatarPath, Organization.avatarLocation] as const)
            : ([Organization.coverPath, Organization.coverLocation] as const);
        return db
          .select({ excluded: never, location })
          .from(Organization)
          .where(and(eq(Organization.id, targetId), eq(column, path)));
      }
      case 'profileAvatar':
        return db
          .select({ excluded: never, location: AppUser.avatarLocation })
          .from(AppUser)
          .where(and(eq(AppUser.id, targetId), eq(AppUser.avatarPath, path)));
    }
  };
  const [row] = await rows();
  if (!row) return { skip: 'not-in-use' };
  if (row.excluded) return { skip: 'channel-excluded' };
  if (!row.location) throw new Error(`No storage location for ${path}`);
  return { location: row.location };
}

/**
 * The JPEGs to screen. A missing file fails: the image was in use a moment
 * ago, so a retry finds out whether it was moved or replaced.
 */
async function loadImages(path: string, location: string): Promise<Buffer[]> {
  const dir = join(WORK_DIR, nanoid());
  try {
    await mkdirp(dir);
    const file = join(dir, 'image');
    await getLocation(location).public.streamObjectToFile(path, file);
    return await moderationImages(file);
  } finally {
    await rimraf(dir);
  }
}

export type ScreenImageModerationResult =
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'screened'; flagged: boolean };

/**
 * Screen one uploaded image with Jev against the image policy and store it in
 * image_moderation: CLEAR, or PENDING for an admin when flagged. An image
 * never changes under its path, so one already screened is left alone.
 */
export default function screenImageModeration(
  image: ModerationImage,
): Promise<ScreenImageModerationResult> {
  return whileHeartbeating(() => screenImage(image));
}

async function screenImage(
  image: ModerationImage,
): Promise<ScreenImageModerationResult> {
  if (!isJevConfigured()) {
    moduleLogger.warn('TYPESAFE_AI_API_KEY is not set; skipping screen');
    return { outcome: 'skipped', reason: 'jev-not-configured' };
  }
  const [existing] = await db
    .select({ status: ImageModeration.status })
    .from(ImageModeration)
    .where(eq(ImageModeration.path, image.path));
  if (existing) {
    return { outcome: 'screened', flagged: existing.status === 'PENDING' };
  }
  const found = await findImage(image);
  if ('skip' in found) return { outcome: 'skipped', reason: found.skip };
  const images = await loadImages(image.path, found.location);

  const owner = imageOwner(image);
  const screen = await screenWithJev(
    {
      activity: 'screenImageModeration',
      uploadRecordId: owner.uploadRecordId ?? null,
      model: JEV_IMAGE_MODEL,
      images,
      questions: jevImageModerationQuestions(),
    },
    IMAGE_POLICY_AREA_IDS,
  ).catch(rethrowJevFailure);
  // Jev can take a while: don't queue an image, and email about it, that was
  // deleted or whose channel an admin excluded meanwhile.
  const still = await findImage(image);
  if ('skip' in still) return { outcome: 'skipped', reason: still.skip };
  const flagged = isFlagged(screen);
  const now = new Date();
  await db
    .insert(ImageModeration)
    .values({
      path: image.path,
      imageType: mapUploadTypeToStateType(image.imageType),
      ...owner,
      status: flagged ? 'PENDING' : 'CLEAR',
      policyVersion: IMAGE_POLICY_VERSION,
      screenModel: jevModelId(JEV_IMAGE_MODEL),
      screenDecision: screen.decision,
      screenDecisionProbabilities: screen.decisionProbabilities,
      screenAreas: screen.areas,
      screenedAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  moduleLogger.info(
    { targetId: image.targetId, context: { path: image.path } },
    `Screened image: decision=${screen.decision} flagged=${flagged}`,
  );
  return { outcome: 'screened', flagged };
}

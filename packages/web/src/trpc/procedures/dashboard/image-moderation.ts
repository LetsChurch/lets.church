import {
  AppUser,
  Channel,
  type db,
  ImageModeration,
  Organization,
  UploadRecord,
} from '@letschurch/db';
import {
  getLocation,
  listLocations,
  type StorageLocation,
} from '@letschurch/s3/locations';
import { and, desc, eq, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { withTimeout } from 'es-toolkit/promise';

import {
  AREA_PROBABILITY_THRESHOLD,
  type ModerationCommentListInput,
} from '@/schemas/dashboard/moderation';

import { moderationSort, searchFilter } from './moderation-filters';

/** The channel an image belongs to: its own, or its upload's. */
export const imageChannel = sql`coalesce(${ImageModeration.channelId}, ${UploadRecord.channelId})`;

// Every owner an image can have. An upload's thumbnail joins its channel too.
const owners = {
  upload: eq(UploadRecord.id, ImageModeration.uploadRecordId),
  channel: eq(Channel.id, imageChannel),
  organization: eq(Organization.id, ImageModeration.organizationId),
  user: eq(AppUser.id, ImageModeration.appUserId),
};

const Reviewer = alias(AppUser, 'reviewer');

const ownerDeleted = sql`(${UploadRecord.deletedAt} is not null or ${Channel.deletedAt} is not null)`;

/**
 * An upload's thumbnail that its editors have since replaced. Its old file
 * stays in storage, public to anyone with the link; a replaced avatar or cover
 * is deleted.
 */
const replacedThumbnail = sql<boolean>`(${ImageModeration.imageType} = 'THUMBNAIL' and coalesce(${ImageModeration.path} not in (coalesce(${UploadRecord.overrideThumbnailPath}, ''), coalesce(${UploadRecord.customThumbnailPath}, '')), false))`;

/**
 * The storage location of an image that's still public; null once it was
 * removed or, but for a thumbnail, replaced, or its upload or channel deleted.
 * A confirmed thumbnail that isn't in use counts as removed. A deleted user's
 * avatar still shows beside their comments.
 */
const publicLocation = sql<string | null>`case
  when ${ownerDeleted} then null
  when ${replacedThumbnail} and ${ImageModeration.status} = 'ACTIONED' then null
  when ${ImageModeration.imageType} = 'THUMBNAIL' then ${UploadRecord.storageLocation}
  when ${ImageModeration.path} = ${Channel.avatarPath} then ${Channel.avatarLocation}
  when ${ImageModeration.path} = ${Channel.coverPath} then ${Channel.coverLocation}
  when ${ImageModeration.path} = ${Channel.defaultThumbnailPath} then ${Channel.defaultThumbnailLocation}
  when ${ImageModeration.path} = ${Organization.avatarPath} then ${Organization.avatarLocation}
  when ${ImageModeration.path} = ${Organization.coverPath} then ${Organization.coverLocation}
  when ${ImageModeration.path} = ${AppUser.avatarPath} then ${AppUser.avatarLocation}
end`;

const ownerName = sql<
  string | null
>`coalesce(${UploadRecord.title}, ${Channel.name}, ${Organization.name}, ${AppUser.username}::text)`;

/** An image waits for review only while it's public. */
const listed = or(
  ne(ImageModeration.status, 'PENDING'),
  sql`${publicLocation} is not null`,
);

/** Every filter except the status, like `uploadModerationFilters`. */
export function imageModerationFilters(input: ModerationCommentListInput) {
  return and(
    listed,
    input.screen ? eq(ImageModeration.screenDecision, input.screen) : undefined,
    input.area
      ? sql`(${ImageModeration.screenAreas} ->> ${input.area}::text)::float8 >= ${AREA_PROBABILITY_THRESHOLD}::float8`
      : undefined,
    input.channel ? eq(Channel.id, input.channel) : undefined,
    searchFilter(input.q, [
      UploadRecord.title,
      Channel.name,
      Channel.slug,
      Organization.name,
      AppUser.username,
    ]),
  );
}

type Db = Pick<typeof db, 'select' | 'update'>;

/** One page of the image queue. */
export function selectImages(
  database: Db,
  input: ModerationCommentListInput,
  { limit, offset }: { limit: number; offset: number },
) {
  return database
    .select({
      path: ImageModeration.path,
      imageType: ImageModeration.imageType,
      status: ImageModeration.status,
      screenModel: ImageModeration.screenModel,
      screenDecision: ImageModeration.screenDecision,
      screenDecisionProbabilities: ImageModeration.screenDecisionProbabilities,
      screenAreas: ImageModeration.screenAreas,
      screenedAt: ImageModeration.screenedAt,
      reviewedAt: ImageModeration.reviewedAt,
      reviewNote: ImageModeration.reviewNote,
      reviewerUsername: Reviewer.username,
      location: publicLocation,
      replaced: replacedThumbnail,
      ownerName,
      uploadRecordId: ImageModeration.uploadRecordId,
      channelId: Channel.id,
      channelName: Channel.name,
      channelSlug: Channel.slug,
      organizationId: ImageModeration.organizationId,
    })
    .from(ImageModeration)
    .leftJoin(UploadRecord, owners.upload)
    .leftJoin(Channel, owners.channel)
    .leftJoin(Organization, owners.organization)
    .leftJoin(AppUser, owners.user)
    .leftJoin(Reviewer, eq(Reviewer.id, ImageModeration.reviewedById))
    .where(
      and(
        eq(ImageModeration.status, input.status),
        imageModerationFilters(input),
      ),
    )
    .orderBy(
      ...moderationSort(ImageModeration, input, {
        id: ImageModeration.path,
        title: ownerName,
      }),
    )
    .limit(limit)
    .offset(offset);
}

/** How many images each status has under these filters. */
export function countImages(database: Db, filters: SQL | undefined) {
  return database
    .select({
      status: ImageModeration.status,
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(ImageModeration)
    .leftJoin(UploadRecord, owners.upload)
    .leftJoin(Channel, owners.channel)
    .leftJoin(Organization, owners.organization)
    .leftJoin(AppUser, owners.user)
    .where(filters)
    .groupBy(ImageModeration.status);
}

/** Channels with screened images, those with the most in `status` first. */
export function selectImageChannels(
  database: Db,
  status: ModerationCommentListInput['status'],
) {
  const matching = sql<number>`count(case when ${ImageModeration.status} = ${status} and ${listed} then 1 end)`;
  return database
    .select({
      id: Channel.id,
      name: Channel.name,
      slug: Channel.slug,
      count: matching.mapWith(Number),
    })
    .from(ImageModeration)
    .leftJoin(UploadRecord, owners.upload)
    .innerJoin(Channel, owners.channel)
    .leftJoin(Organization, owners.organization)
    .leftJoin(AppUser, owners.user)
    .where(isNull(Channel.deletedAt))
    .groupBy(Channel.id)
    .orderBy(desc(matching), sql`lower(${Channel.name})`, Channel.id);
}

/**
 * Take an image off its owner, which falls back to having none (an upload, to
 * its automatic thumbnail). Every write is guarded by the path, so a
 * replacement uploaded meanwhile stays. Returns the file to delete, or null
 * when there is none left (see `publicLocation`).
 */
export async function takeDownImage(
  tx: Db,
  path: string,
): Promise<{ path: string; location: string } | null> {
  const [image] = await tx
    .select({
      imageType: ImageModeration.imageType,
      // The review is recorded first, so by now it's confirmed.
      location: sql<
        string | null
      >`case when ${replacedThumbnail} and not ${ownerDeleted} then ${UploadRecord.storageLocation} else ${publicLocation} end`,
    })
    .from(ImageModeration)
    .leftJoin(UploadRecord, owners.upload)
    .leftJoin(Channel, owners.channel)
    .leftJoin(Organization, owners.organization)
    .leftJoin(AppUser, owners.user)
    .where(eq(ImageModeration.path, path));
  if (!image?.location) return null;
  const now = { updatedAt: new Date() };
  const noAvatar = {
    avatarPath: null,
    avatarLocation: null,
    avatarBlurhash: null,
    ...now,
  };
  const noCover = {
    coverPath: null,
    coverLocation: null,
    coverBlurhash: null,
    ...now,
  };
  switch (image.imageType) {
    case 'THUMBNAIL': {
      const {
        overrideThumbnailPath,
        customThumbnailPath,
        defaultThumbnailPath,
        defaultThumbnailBlurhash,
        autoThumbnailPath,
        autoThumbnailBlurhash,
      } = UploadRecord;
      // SET expressions read the row as it was before the UPDATE.
      await tx
        .update(UploadRecord)
        .set({
          overrideThumbnailPath: sql`nullif(${overrideThumbnailPath}, ${path})`,
          overrideThumbnailBlurhash: sql`case when ${overrideThumbnailPath} = ${path} then null else ${UploadRecord.overrideThumbnailBlurhash} end`,
          customThumbnailPath: sql`nullif(${customThumbnailPath}, ${path})`,
          customThumbnailBlurhash: sql`case when ${customThumbnailPath} = ${path} then null else ${UploadRecord.customThumbnailBlurhash} end`,
          // An editor who chose the channel default before uploading this image
          // left only the automatic frame's own column set.
          defaultThumbnailPath: sql`case when ${overrideThumbnailPath} = ${path} then coalesce(${defaultThumbnailPath}, ${autoThumbnailPath}) else ${defaultThumbnailPath} end`,
          defaultThumbnailBlurhash: sql`case when ${overrideThumbnailPath} = ${path} and ${defaultThumbnailPath} is null then ${autoThumbnailBlurhash} else ${defaultThumbnailBlurhash} end`,
          ...now,
        })
        .where(
          or(eq(overrideThumbnailPath, path), eq(customThumbnailPath, path)),
        );
      break;
    }
    case 'PROFILE_AVATAR':
      await tx
        .update(AppUser)
        .set(noAvatar)
        .where(eq(AppUser.avatarPath, path));
      break;
    case 'CHANNEL_AVATAR':
      await tx
        .update(Channel)
        .set(noAvatar)
        .where(eq(Channel.avatarPath, path));
      break;
    case 'CHANNEL_COVER':
      await tx.update(Channel).set(noCover).where(eq(Channel.coverPath, path));
      break;
    case 'CHANNEL_DEFAULT_THUMBNAIL':
      await tx
        .update(Channel)
        .set({
          defaultThumbnailPath: null,
          defaultThumbnailLocation: null,
          defaultThumbnailBlurhash: null,
          ...now,
        })
        .where(eq(Channel.defaultThumbnailPath, path));
      break;
    case 'ORGANIZATION_AVATAR':
      await tx
        .update(Organization)
        .set(noAvatar)
        .where(eq(Organization.avatarPath, path));
      break;
    case 'ORGANIZATION_COVER':
      await tx
        .update(Organization)
        .set(noCover)
        .where(eq(Organization.coverPath, path));
      break;
    default:
      return null;
  }
  return { path, location: image.location };
}

type StoredImage = { path: string; location: string };

// The storage client has no timeout of its own.
const DELETE_TIMEOUT_MS = 10_000;

function deleteAt(location: StorageLocation, path: string) {
  return withTimeout(
    async () => location.public.deleteFile(path),
    DELETE_TIMEOUT_MS,
  );
}

/** Delete the copy of an image that the site shows. */
export async function deleteLiveImage({ path, location }: StoredImage) {
  await deleteAt(getLocation(location), path);
}

/**
 * Delete the copies a storage move, running or in its grace period, left at
 * other locations. Returns the locations that failed.
 */
export async function deleteImageCopies({
  path,
  location,
}: StoredImage): Promise<Array<{ location: string; error: unknown }>> {
  const others = listLocations().filter(
    (l) => l.id !== location && l.configured.PUBLIC,
  );
  const results = await Promise.allSettled(
    others.map((l) => deleteAt(l, path)),
  );
  return results.flatMap((result, i) =>
    result.status === 'rejected'
      ? [{ location: others[i]!.id, error: result.reason }]
      : [],
  );
}

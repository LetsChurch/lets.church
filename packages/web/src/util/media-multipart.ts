import { PART_SIZE } from '@letschurch/s3';
import type { StorageLocation } from '@letschurch/s3/locations';

import { handleMultipartMediaUpload } from '@/temporal';

export {
  isMediaObjectKey,
  isThumbnailObjectKey,
  thumbnailObjectKeyBase,
} from './multipart-keys';

type UploadPostProcessValue = Parameters<typeof handleMultipartMediaUpload>[4];

/**
 * Open an S3 multipart upload for `targetId` at `location`, start the workflow
 * that waits for the client's finalize signal, and presign every part URL.
 *
 * `targetId` is the upload/channel id the workflow acts on. `objectKeyBase`
 * (default: `targetId`) is only the S3 key prefix — use
 * {@link thumbnailObjectKeyBase} for thumbnail MPUs so their keys don't look
 * like media handles.
 *
 * Callers are responsible for authorizing `targetId` (binding it to the
 * channel/user they authenticated) and picking `location`.
 */
export async function startMultipartUpload({
  targetId,
  objectKeyBase = targetId,
  location,
  uploadMimeType,
  bytes,
  postProcess,
}: {
  targetId: string;
  objectKeyBase?: string;
  location: StorageLocation;
  uploadMimeType: string;
  bytes: number;
  postProcess: UploadPostProcessValue;
}) {
  const { uploadKey, uploadId } = await location.ingest.createMultipartUpload(
    objectKeyBase,
    uploadMimeType,
  );

  await handleMultipartMediaUpload(
    targetId,
    location.id,
    uploadId,
    uploadKey,
    postProcess,
  );

  const urls = await location.ingest.createPresignedPartUploadUrls(
    uploadId,
    uploadKey,
    bytes,
  );

  return {
    s3UploadKey: uploadKey,
    s3UploadId: uploadId,
    partSize: PART_SIZE,
    urls,
  };
}

/**
 * The target id a multipart upload's S3 key was opened for. Keys are
 * `<targetId>/<uuid>` (the ingest client appends the suffix), so finalize
 * routes compare this against the target they authorized instead of trusting
 * the client's upload id and key on their own.
 */
export function multipartKeyTargetId(s3UploadKey: string) {
  return (s3UploadKey.split('/')[0] ?? '').toLowerCase();
}

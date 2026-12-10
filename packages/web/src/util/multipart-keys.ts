/**
 * Pure helpers for telling an upload record's multipart keys apart. Kept free
 * of service imports so the public API's contract (api/router.ts) can load
 * without the S3, Temporal or database clients.
 */

/**
 * S3 key prefix for an upload-record thumbnail MPU. Media keys are
 * `<uploadId>/<uuid>`; thumbnail keys are `<uploadId>/thumbnail/<uuid>`, so
 * abort/finalize callers can tell the handles apart by path.
 */
export function thumbnailObjectKeyBase(uploadId: string) {
  return `${uploadId}/thumbnail`;
}

/** True when `s3UploadKey` is a thumbnail MPU for this upload record. */
export function isThumbnailObjectKey(uploadId: string, s3UploadKey: string) {
  return s3UploadKey.startsWith(`${thumbnailObjectKeyBase(uploadId)}/`);
}

/**
 * True when `s3UploadKey` is this record's media MPU — under `<uploadId>/`
 * but not the thumbnail subtree.
 */
export function isMediaObjectKey(uploadId: string, s3UploadKey: string) {
  return (
    s3UploadKey.startsWith(`${uploadId}/`) &&
    !isThumbnailObjectKey(uploadId, s3UploadKey)
  );
}

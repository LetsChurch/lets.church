export type ProcessingRetryScope = 'transcode' | 'transcribe' | 'everything';

/** Which part of processMediaWorkflow a retry reruns: whatever didn't finish. */
export function processingRetryScope(upload: {
  transcodingFinishedAt: Date | null;
  transcribingFinishedAt: Date | null;
}): ProcessingRetryScope {
  if (upload.transcodingFinishedAt && !upload.transcribingFinishedAt) {
    return 'transcribe';
  }
  if (!upload.transcodingFinishedAt && upload.transcribingFinishedAt) {
    return 'transcode';
  }
  return 'everything';
}

/**
 * The timestamps to clear before a retry: only those of the steps the scope
 * reruns, since only those steps set them again. Clearing the transcode
 * timestamps for a transcribe-only retry leaves a transcoded upload looking
 * unprocessed for good, which hides it from channel pages, home, series and
 * playlists. A new transcode also starts over the wait to be announced.
 */
export function processingRetryReset(scope: ProcessingRetryScope) {
  return {
    ...(scope === 'transcribe'
      ? {}
      : {
          transcodingStartedAt: null,
          transcodingFinishedAt: null,
          announceableSince: null,
        }),
    ...(scope === 'transcode'
      ? {}
      : { transcribingStartedAt: null, transcribingFinishedAt: null }),
  };
}

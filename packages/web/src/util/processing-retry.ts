export type ProcessingRetryScope = 'transcode' | 'transcribe' | 'everything';

/** Which part of processMediaWorkflow a retry reruns: whatever didn't finish. */
export function processingRetryScope(upload: {
  transcodingFinishedAt: Date | null;
  transcribingFinishedAt: Date | null;
  summarizedAt: Date | null;
  uploadFinalizedAt: Date | null;
  variants: readonly string[];
}): ProcessingRetryScope {
  if (upload.transcodingFinishedAt && !upload.transcribingFinishedAt) {
    return 'transcribe';
  }
  // The steps after transcribing run during a new upload's first transcode and
  // are stopped, or cut short in a later attempt, when it fails: redo them all.
  // One that has played before runs them after the transcode, and a changed
  // transcript clears the summary, so a summary made since the file was uploaded
  // means they're done. Transcribing it again could lose its speaker labels.
  if (
    !upload.transcodingFinishedAt &&
    upload.transcribingFinishedAt &&
    upload.variants.length > 0 &&
    upload.summarizedAt &&
    (!upload.uploadFinalizedAt ||
      upload.summarizedAt >= upload.uploadFinalizedAt)
  ) {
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

import { describe, expect, test } from 'vitest';

import { processingRetryReset, processingRetryScope } from './processing-retry';

const at = new Date('2026-12-11T00:00:00Z');

describe('processingRetryScope', () => {
  test('reruns only the step that did not finish', () => {
    expect(
      processingRetryScope({
        transcodingFinishedAt: at,
        transcribingFinishedAt: null,
      }),
    ).toBe('transcribe');
    expect(
      processingRetryScope({
        transcodingFinishedAt: null,
        transcribingFinishedAt: at,
      }),
    ).toBe('transcode');
    expect(
      processingRetryScope({
        transcodingFinishedAt: null,
        transcribingFinishedAt: null,
      }),
    ).toBe('everything');
  });
});

describe('processingRetryReset', () => {
  test('a transcribe-only retry keeps the transcode timestamps', () => {
    expect(processingRetryReset('transcribe')).toEqual({
      transcribingStartedAt: null,
      transcribingFinishedAt: null,
    });
  });

  test('a transcode-only retry keeps the transcription timestamps', () => {
    expect(processingRetryReset('transcode')).toEqual({
      transcodingStartedAt: null,
      transcodingFinishedAt: null,
      announceableSince: null,
    });
  });

  test('a full retry clears both', () => {
    expect(processingRetryReset('everything')).toEqual({
      transcodingStartedAt: null,
      transcodingFinishedAt: null,
      announceableSince: null,
      transcribingStartedAt: null,
      transcribingFinishedAt: null,
    });
  });
});

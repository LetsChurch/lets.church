import { describe, expect, test } from 'vitest';

import { processingRetryReset, processingRetryScope } from './processing-retry';

const at = new Date('2026-12-11T00:00:00Z');

describe('processingRetryScope', () => {
  test('reruns only the step that did not finish', () => {
    expect(
      processingRetryScope({
        transcodingFinishedAt: at,
        transcribingFinishedAt: null,
        summarizedAt: null,
        uploadFinalizedAt: at,
        variants: ['VIDEO_720P'],
      }),
    ).toBe('transcribe');
    expect(
      processingRetryScope({
        transcodingFinishedAt: null,
        transcribingFinishedAt: at,
        summarizedAt: at,
        uploadFinalizedAt: at,
        variants: ['VIDEO_720P'],
      }),
    ).toBe('transcode');
    expect(
      processingRetryScope({
        transcodingFinishedAt: null,
        transcribingFinishedAt: null,
        summarizedAt: null,
        uploadFinalizedAt: at,
        variants: ['VIDEO_720P'],
      }),
    ).toBe('everything');
  });

  test('reruns both for an upload that never played', () => {
    expect(
      processingRetryScope({
        transcodingFinishedAt: null,
        transcribingFinishedAt: at,
        summarizedAt: at,
        uploadFinalizedAt: at,
        variants: [],
      }),
    ).toBe('everything');
  });

  test.each([
    ['none', null],
    ["an earlier file's", new Date('2026-12-10T00:00:00Z')],
  ])('reruns both when the summary is %s', (_, summarizedAt) => {
    expect(
      processingRetryScope({
        transcodingFinishedAt: null,
        transcribingFinishedAt: at,
        summarizedAt,
        uploadFinalizedAt: at,
        variants: ['VIDEO_720P'],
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

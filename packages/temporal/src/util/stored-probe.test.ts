import { describe, expect, test } from 'vitest';

import { storedProbeHasAudio } from './zod';

const video = { codec_type: 'video', codec_name: 'h264' };
const audio = { codec_type: 'audio', codec_name: 'aac' };

describe('storedProbeHasAudio', () => {
  test('finds an audio stream in a probe object or its JSON text', () => {
    expect(storedProbeHasAudio({ streams: [video, audio] })).toBe(true);
    expect(storedProbeHasAudio(JSON.stringify({ streams: [audio] }))).toBe(
      true,
    );
  });

  test('is false for a video with no audio track', () => {
    expect(storedProbeHasAudio({ streams: [video] })).toBe(false);
    expect(storedProbeHasAudio(JSON.stringify({ streams: [video] }))).toBe(
      false,
    );
  });

  test('is null when there is no usable probe', () => {
    expect(storedProbeHasAudio(null)).toBeNull();
    expect(storedProbeHasAudio('not json')).toBeNull();
    expect(storedProbeHasAudio({ format: {} })).toBeNull();
  });
});

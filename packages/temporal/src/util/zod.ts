import { z } from 'zod';

export const msUnitSchema = z.templateLiteral([
  z.number(),
  z.enum(['ms', 's', 'm', 'h', 'd']),
]);

const streamUnionSchema = z
  .discriminatedUnion('codec_type', [
    z.looseObject({
      codec_type: z.literal('video'),
      codec_name: z.string(),
      width: z.number(),
      height: z.number(),
      nb_frames: z.string().optional(),
      // e.g. "yuv420p", "yuv420p10le"; picks whether the card can decode it.
      pix_fmt: z.string().optional(),
      // ffprobe rationals like "30000/1001"; used to weight AMA encode cost by
      // frame rate (a 60fps stream is ~2x the encoder load of the same 30fps
      // stream). `avg_frame_rate` can be "0/0" on VFR/odd inputs, hence the
      // fallback chain in `probeFrameRate`.
      avg_frame_rate: z.string().optional(),
      r_frame_rate: z.string().optional(),
    }),
    z.looseObject({
      codec_type: z.literal('audio'),
    }),
    z.looseObject({
      codec_type: z.literal('data'),
    }),
  ])
  .and(
    z.looseObject({
      index: z.number(),
    }),
  );

export const ffprobeSchema = z.object({
  streams: z.array(streamUnionSchema),
  format: z.object({
    filename: z.string(),
    format_name: z.string(),
    duration: z.string(),
    nb_streams: z.number(),
  }),
});

export type Probe = z.infer<typeof ffprobeSchema>;

export const imageMagickJsonSchema = z.array(
  z.looseObject({
    version: z.string(),
    image: z.object({
      format: z.string(),
      mimeType: z.string(),
    }),
  }),
);

export function probeIsAudioFile(
  probe: Probe,
  {
    // Phone recordings (e.g. Android's) carry timed-metadata `data` streams
    // beside the audio; they hold no picture. Off only to replay workflow
    // runs that started before this was considered.
    ignoreDataStreams = true,
  }: { ignoreDataStreams?: boolean } = {},
) {
  if (probe.format.format_name === 'mp3') {
    return true;
  }

  const streams = probe.streams.filter(
    (s) =>
      s.codec_name !== 'mjpeg' &&
      !(ignoreDataStreams && s.codec_type === 'data'),
  );

  return streams.length === 1 && streams.at(0)?.codec_type === 'audio';
}

/** Whether the source has any audio stream (to transcribe, or to encode). */
export function probeHasAudio(probe: Probe) {
  return probe.streams.some((s) => s.codec_type === 'audio');
}

/**
 * Whether a stored ffprobe result has an audio stream, or null when that
 * can't be told (no probe, or one that doesn't parse). The probe column holds
 * either the probe object or its JSON text.
 */
export function storedProbeHasAudio(probe: unknown): boolean | null {
  let value = probe;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const streams =
    value && typeof value === 'object'
      ? (value as { streams?: unknown }).streams
      : undefined;
  if (!Array.isArray(streams)) return null;
  return streams.some(
    (s) =>
      s !== null &&
      typeof s === 'object' &&
      (s as { codec_type?: unknown }).codec_type === 'audio',
  );
}

export function probeIsVideoFile(
  probe: Probe,
  options?: { ignoreDataStreams?: boolean },
) {
  return !probeIsAudioFile(probe, options);
}

type VideoStream = Extract<Probe['streams'][number], { codec_type: 'video' }>;

// Still-image codecs ffprobe reports as `video` (cover art in m4a/mp3, etc.).
const STILL_IMAGE_CODECS = new Set(['mjpeg', 'png', 'bmp', 'gif', 'webp']);

// The source's real picture stream: skips embedded cover art (attached
// pictures / still-image codecs), which must never become a video rendition.
// Lives here rather than in util/ffmpeg so workflows can use it.
export function primaryVideoStream(probe: Probe): VideoStream | undefined {
  return probe.streams.find(
    (s): s is VideoStream =>
      s.codec_type === 'video' &&
      !STILL_IMAGE_CODECS.has(s.codec_name) &&
      (s.disposition as { attached_pic?: number } | undefined)?.attached_pic !==
        1,
  );
}

// Parses an ffprobe frame-rate rational ("30000/1001", "30/1"). Returns null for
// missing/zero/degenerate values (e.g. "0/0" on VFR sources).
export function parseFrameRate(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const [num, den] = value.split('/').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0 || num <= 0) {
    return null;
  }
  return num / den;
}

/** The real picture stream's frame rate, or null when ffprobe didn't give one. */
export function probePrimaryFrameRate(probe: Probe): number | null {
  const stream = primaryVideoStream(probe);
  return (
    parseFrameRate(stream?.avg_frame_rate) ??
    parseFrameRate(stream?.r_frame_rate)
  );
}

/** Whether a stream is big enough to get a 4K rendition. */
export function streamIs4k(stream: { width: number; height: number }) {
  return stream.width >= 3840 || stream.height >= 2160;
}

/** Whether the source's real picture stream gets a 4K rendition. */
export function probeIs4k(probe: Probe) {
  const stream = probeIsVideoFile(probe) ? primaryVideoStream(probe) : null;
  return stream ? streamIs4k(stream) : false;
}

export const transcriptSegmentSchema = z.array(
  z.object({
    text: z.string(),
    start: z.number(),
    end: z.number(),
  }),
);

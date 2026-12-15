import type { UploadVariant } from '@letschurch/db';
import { execa } from 'execa';

import logger from '../util/logger';
import {
  STORYBOARD_OUTPUT_ARGS,
  STORYBOARD_SHEET_PATTERN,
  storyboardFilters,
} from './storyboard';
import {
  type Probe,
  parseFrameRate,
  primaryVideoStream,
  probeHasAudio,
  probeIsVideoFile,
  streamIs4k,
} from './zod';

export { parseFrameRate } from './zod';

type UploadVariantValue = (typeof UploadVariant.enumValues)[number];

const moduleLogger = logger.child({ module: 'util/ffmpeg' });

const HLS_TIME = 7;

// Cap CPU encoder threads for the software path so a single ffmpeg job doesn't try
// to grab the whole node and thrash. Should match the transcode-worker cpu limit in
// the k8s manifests (infra repo, transcode-worker component: TRANSCODE_THREADS / cpu).
// 0 (or unset -> default) lets ffmpeg auto-detect. Not applied to the AMA hardware path.
const SOFTWARE_THREADS = Number(process.env.TRANSCODE_THREADS ?? 12);

const BASE_HLS_ARGS = [
  // Defensive: avoid "Too many packets buffered for output stream"
  // muxer failures on inputs with large interleaving gaps. Applies to
  // every HLS output (each video variant + audio).
  '-max_muxing_queue_size',
  '1024',
  '-hls_time',
  `${HLS_TIME}`,
  '-hls_playlist_type',
  'vod',
  '-hls_flags',
  'temp_file',
  '-hls_segment_type',
  'fmp4',
];

// TODO: remove 360P in future job:
// 1. Delete from database and from object storage
// 2. Remove the value in a migration afterward
type VideoVariant = Exclude<
  UploadVariantValue,
  | 'AUDIO'
  | 'AUDIO_DOWNLOAD'
  | 'VIDEO_360P'
  | 'VIDEO_360P_DOWNLOAD'
  | 'VIDEO_4K_DOWNLOAD'
  | 'VIDEO_1080P_DOWNLOAD'
  | 'VIDEO_720P_DOWNLOAD'
  | 'VIDEO_480P_DOWNLOAD'
>;

export type HwAccel = 'none' | `ama:${number}`;

/** Whether the source has a real picture stream (not just cover art). */
export function hasPrimaryVideoStream(probe: Probe): boolean {
  return primaryVideoStream(probe) !== undefined;
}

export function getVariants(probe: Probe): Array<UploadVariantValue> {
  const res: Array<UploadVariantValue> = [];

  const stream = probeIsVideoFile(probe) ? primaryVideoStream(probe) : null;

  if (stream) {
    if (streamIs4k(stream)) {
      res.push('VIDEO_4K');
    }

    if (stream.width >= 1920 || stream.height >= 1080) {
      res.push('VIDEO_1080P');
    }

    if (stream.width >= 1280 || stream.height >= 720) {
      res.push('VIDEO_720P');
    }

    // The bottom rung is the floor: every real video gets at least one video
    // rendition. Sources smaller than its 960x540 box are encoded at their
    // own size (see `videoVariantOutputDimensions`) rather than dropped —
    // otherwise low-res uploads (lots of 640x360 / 320x240 archive sermons)
    // silently publish as audio-only.
    res.push('VIDEO_480P');
  }

  if (probeHasAudio(probe)) {
    res.push('AUDIO');
  }

  return res;
}

// Target bitrate for the rung's full box. Use `videoVariantOutputKbps` for the
// bitrate actually encoded for a given source.
function videoVariantToKbps(variant: VideoVariant): number {
  if (variant === 'VIDEO_4K') {
    return 18200;
  } else if (variant === 'VIDEO_1080P') {
    return 5000;
  } else if (variant === 'VIDEO_720P') {
    return 2800;
  } else if (variant === 'VIDEO_480P') {
    return 1400;
  } else {
    throw new Error(`Invalid variant: ${String(variant)}`);
  }
}

const AUDIO_KBPS = 192;
// Headroom over the ladder's target bitrates (VBR overshoot up to maxrate,
// fMP4 container overhead, playlists) plus a fixed allowance for thumbnails,
// hovernail, peaks and transcripts.
const OUTPUT_OVERHEAD = 1.15;
const FIXED_ARTIFACT_BYTES = 25_000_000;

/**
 * Estimate the public-bucket bytes a full transcode of `probe` will write:
 * every ladder rung's target bitrate plus the shared audio rendition, times
 * duration, with headroom. Used to reserve storage capacity before any
 * artifact is written — deliberately on the high side.
 */
export function estimateHlsOutputBytes(probe: Probe): bigint {
  const seconds = Number.parseFloat(probe.format.duration);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return BigInt(FIXED_ARTIFACT_BYTES);
  }
  const kbps = getVariants(probe).reduce(
    (sum, variant) =>
      variant === 'AUDIO'
        ? sum + AUDIO_KBPS
        : variant.startsWith('VIDEO_')
          ? sum + videoVariantOutputKbps(variant as VideoVariant, probe)
          : sum,
    0,
  );
  const bytes = ((kbps * 1000) / 8) * seconds * OUTPUT_OVERHEAD;
  return BigInt(Math.ceil(bytes) + FIXED_ARTIFACT_BYTES);
}

function videoVariantToDimensions(variant: VideoVariant): [number, number] {
  if (variant === 'VIDEO_4K') {
    return [3840, 2160];
  } else if (variant === 'VIDEO_1080P') {
    return [1920, 1080];
  } else if (variant === 'VIDEO_720P') {
    return [1280, 720];
  } else if (variant === 'VIDEO_480P') {
    return [960, 540];
  } else {
    throw new Error(`Invalid variant: ${String(variant)}`);
  }
}

// Parses an ffprobe aspect-ratio string ("32:27"). Returns null for missing or
// degenerate values ("0:1", "N/A").
function parseAspectRatio(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const [num, den] = value.split(':').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) {
    return null;
  }
  return num / den;
}

// The AMA encoder (h264_ama) only accepts frames whose width and height are
// both multiples of 4 and between 144 and 3840 ("Invalid frame width 670,
// must be between 144 - 3840 and a multiple of 4"). Every rung is sized to
// that on all workers so the master playlist always matches what any worker
// encodes; libx264 is happy with it too.
const FRAME_ALIGN = 4;
const MIN_FRAME_SIDE = 144;

function alignDown(n: number): number {
  return Math.max(MIN_FRAME_SIDE, Math.floor(n / FRAME_ALIGN) * FRAME_ALIGN);
}

/**
 * The frame size a rung is actually encoded at for this source: the source's
 * display size (non-square pixels applied) fit inside the rung's box, keeping
 * the source aspect ratio and not upscaling, except just enough to bring the
 * short side up to 144px for tiny sources. The box is oriented to the source,
 * so portrait video gets a portrait box rather than being squashed into a
 * landscape one. Both dimensions are multiples of 4 (see FRAME_ALIGN).
 */
export function videoVariantOutputDimensions(
  variant: VideoVariant,
  probe: Probe,
): [number, number] {
  const [boxLong, boxShort] = videoVariantToDimensions(variant);
  const stream = primaryVideoStream(probe);
  if (!stream || stream.width <= 0 || stream.height <= 0) {
    return [boxLong, boxShort];
  }

  const sar = parseAspectRatio(stream.sample_aspect_ratio) ?? 1;
  const srcW = stream.width * sar;
  const srcH = stream.height;
  const [boxW, boxH] = srcH > srcW ? [boxShort, boxLong] : [boxLong, boxShort];

  // Fit the box without upscaling, then enlarge tiny sources to the minimum
  // side, but never past the box (which also keeps every side within the
  // card's 3840 limit) — that only bites on absurd aspect ratios.
  const scale = Math.min(
    Math.max(
      Math.min(boxW / srcW, boxH / srcH, 1),
      MIN_FRAME_SIDE / Math.min(srcW, srcH),
    ),
    boxW / srcW,
    boxH / srcH,
  );
  return [alignDown(srcW * scale), alignDown(srcH * scale)];
}

// Below this share of the rung's box area we stop lowering the bitrate, so
// tiny sources (e.g. 320x240) still get enough bits for legible motion.
const MIN_BITRATE_AREA_FRACTION = 0.25;

// The rung's target bitrate, scaled down when the source fills less than the
// full box (letterboxed aspect ratios, portrait, sub-box sources) so we don't
// spend 960x540 bits on a 320x240 picture.
export function videoVariantOutputKbps(
  variant: VideoVariant,
  probe: Probe,
): number {
  const [boxW, boxH] = videoVariantToDimensions(variant);
  const [w, h] = videoVariantOutputDimensions(variant, probe);
  const fraction = Math.max(
    Math.min((w * h) / (boxW * boxH), 1),
    MIN_BITRATE_AREA_FRACTION,
  );
  return Math.round(videoVariantToKbps(variant) * fraction);
}

// --- AMA encode-budget cost model -----------------------------------------
//
// The MA35D's binding constraint when transcoding (in H.264 / "single density",
// which is what we emit — AVC, not AV1 Type-1) is the *encoder*, whose per-device
// aggregate throughput is fixed silicon measured in pixels/second (~1x4Kp60 ==
// 4x1080p60 per engine). XRM enforces this hard: oversubscribing a device makes
// jobs fail with "Insufficient resources available for allocation", not slow
// down — so cost must track real pixels/second and the budget must stay at/below
// true device capacity.
//
// A single transcode job here encodes a whole HLS ladder at once (e.g. a 4K
// source -> 4K + 1080p + 720p + 480p renditions), so a job's cost is the SUM of
// its renditions, each weighted by:
//   - output pixel area, relative to 1080p (a 4K rung is 4x a 1080p rung), and
//   - frame rate, relative to 60fps (a 60fps stream is ~2x the encoder load of
//     the same stream at 30fps). The ladder preserves source fps (`-fps_mode
//     cfr`, no `-r`), so the source frame rate is the multiplier.
// The result is in "1080p60-equivalent" units == pixels/second / (1080p60).
//
// Audio (and any non-video / download variant) doesn't touch the video encoder,
// so it costs nothing. See `util/ama-budget.ts` for how this is enforced.
const ONE_EIGHTY_P_PIXELS = 1920 * 1080;
const REFERENCE_FRAME_RATE = 60;

export function variantEncodeUnits(variant: UploadVariantValue): number {
  switch (variant) {
    case 'VIDEO_4K':
    case 'VIDEO_1080P':
    case 'VIDEO_720P':
    case 'VIDEO_480P': {
      const [width, height] = videoVariantToDimensions(variant);
      return (width * height) / ONE_EIGHTY_P_PIXELS;
    }
    default:
      return 0;
  }
}

// Upper bound on a believable source frame rate. Malformed probes can report
// absurd rates (a tiny-resolution clip claiming thousands of fps), which would
// inflate the budget cost past the whole device budget and force a job onto the
// run-alone path — fine when that path works, but not a real load. Clamp so the
// cost stays sane. Covers all realistic content (240fps high-frame-rate video).
const MAX_REASONABLE_FRAME_RATE = 240;

// Source frame rate for cost weighting. Prefers avg_frame_rate, falls back to
// r_frame_rate, then to the 60fps reference — an unknown rate costs the full
// (worst-case) area so we under-pack rather than risk oversubscribing. Clamped
// to MAX_REASONABLE_FRAME_RATE against garbage probe values.
export function probeFrameRate(probe: Probe): number {
  const video = probe.streams.find((s) => s.codec_type === 'video');
  if (!video) {
    return REFERENCE_FRAME_RATE;
  }
  const fps =
    parseFrameRate(video.avg_frame_rate) ??
    parseFrameRate(video.r_frame_rate) ??
    REFERENCE_FRAME_RATE;
  return Math.min(fps, MAX_REASONABLE_FRAME_RATE);
}

export function variantsToEncodeCost(
  variants: Array<UploadVariantValue>,
  frameRate: number = REFERENCE_FRAME_RATE,
): number {
  const area = variants.reduce(
    (sum, variant) => sum + variantEncodeUnits(variant),
    0,
  );
  const fps = frameRate > 0 ? frameRate : REFERENCE_FRAME_RATE;
  return area * (fps / REFERENCE_FRAME_RATE);
}

// Cost of DECODING the source once, in the same 1080p60-equivalent units as
// `variantsToEncodeCost` — the source's own pixel area x frame rate. Used to
// budget AMA work that exercises the decoder: thumbnail extraction (decode
// only) and the decode half of a transcode. Note this can EXCEED a job's
// encode-ladder cost (a 1440p source decodes ~1.78 units but its ladder tops
// out at 1080p), which is why callers charge `max(encode, decode)` rather than
// assuming encode dominates — see util/ama-budget.ts. Audio-only uploads have
// no video stream and cost nothing.
export function probeToDecodeCost(probe: Probe, frameRate?: number): number {
  const video = probe.streams.find(
    (s): s is Extract<typeof s, { codec_type: 'video' }> =>
      s.codec_type === 'video',
  );
  if (!video) {
    return 0;
  }
  const fps = frameRate ?? probeFrameRate(probe);
  const safeFps = fps > 0 ? fps : REFERENCE_FRAME_RATE;
  return (
    ((video.width * video.height) / ONE_EIGHTY_P_PIXELS) *
    (safeFps / REFERENCE_FRAME_RATE)
  );
}

// Number of on-device h264_ama encoder sessions a transcode opens — one per
// video rendition (audio doesn't use the video encoder). The MA35D caps
// concurrent encoder sessions, so this is the count the device budget must
// bound alongside pixel throughput. See util/ama-budget.ts.
export function encodeSessionCount(
  variants: Array<UploadVariantValue>,
): number {
  return variants.filter(
    (v) => v.startsWith('VIDEO') && !v.endsWith('_DOWNLOAD'),
  ).length;
}

// Resolve the configured hardware-accel target (e.g. `ama:0`) from the
// environment. Shared by the transcode and thumbnail activities so they agree
// on which path they're running.
export function resolveHwAccel(): HwAccel {
  const env = process.env.TRANSCODE_HW_ACCEL;
  return env?.startsWith('ama:') ? (env as HwAccel) : 'none';
}

function videoVariantToAvcCodec(variant: VideoVariant): string {
  if (variant === 'VIDEO_4K') {
    return 'avc1.640033';
  } else if (variant === 'VIDEO_1080P') {
    return 'avc1.640028';
  } else if (variant === 'VIDEO_720P') {
    return 'avc1.64001f';
  } else if (variant === 'VIDEO_480P') {
    return 'avc1.64001f';
  } else {
    throw new Error(`Invalid variant: ${String(variant)}`);
  }
}

function videoVariantToLevel(variant: VideoVariant): string {
  if (variant === 'VIDEO_4K') {
    return '5.1';
  } else if (variant === 'VIDEO_1080P') {
    return '4.0';
  } else if (variant === 'VIDEO_720P') {
    return '3.1';
  } else if (variant === 'VIDEO_480P') {
    return '3.1';
  } else {
    throw new Error(`Invalid variant: ${String(variant)}`);
  }
}

function videoVariantToOutputArgs(
  variant: VideoVariant,
  probe: Probe,
  hwAccel: HwAccel,
): string[] {
  const kbps = videoVariantOutputKbps(variant, probe);
  // `-profile:v` / `-level:v` are libx264-only; the AMA encoder manages
  // profile/level itself and doesn't take these flags.
  const profileLevelArgs = hwAccel.startsWith('ama:')
    ? []
    : ['-profile:v', 'high', '-level:v', videoVariantToLevel(variant)];

  // Pixel format + color, software path ONLY. `-pix_fmt yuv420p` forces
  // 8-bit 4:2:0 so 10-bit / 4:2:2 / 4:4:4 sources stay broadly decodable
  // (Safari, iOS, smart TVs); the color flags TAG (not convert) — fine
  // for typical bt709 HD uploads, though genuine bt601/SD sources would
  // need a real colorspace conversion.
  //
  // These must NOT be set on the AMA path. `scaler_ama` emits on-device
  // hardware surfaces (pixel format `vpe`) that `h264_ama` consumes
  // directly; requesting `-pix_fmt yuv420p` makes ffmpeg splice an
  // auto_scale filter to convert `vpe -> yuv420p`, which has no on-device
  // implementation and aborts the graph ("Impossible to convert between
  // the formats supported by 'scaler_ama' and 'auto_scale'", error -38).
  // The AMA encoder manages pixel format and carries input color metadata
  // itself, so we leave these off entirely.
  const formatColorArgs = hwAccel.startsWith('ama:')
    ? []
    : [
        '-pix_fmt',
        'yuv420p',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-color_range',
        'tv',
      ];
  return [
    '-map',
    `[${variant}]`,
    // Video carries no audio — audio is a single shared fMP4 rendition
    // (see audioOutputArgs) referenced from the master playlist, so it's
    // encoded/stored once instead of muxed into every video variant.
    '-an',
    '-c:v',
    hwAccel.startsWith('ama:') ? 'h264_ama' : 'h264',
    ...profileLevelArgs,
    ...formatColorArgs,
    // Pin an IDR to the HLS segment grid + disable scene-cut / open GOP
    // so every segment is exactly HLS_TIME long. The separate AUDIO
    // rendition is cut on the same grid, keeping the two aligned to
    // within the constant B-frame reorder offset. -fps_mode cfr so the
    // time-based force_key_frames expression maps to even boundaries
    // even on variable-frame-rate sources.
    '-force_key_frames',
    `expr:gte(t,n_forced*${HLS_TIME})`,
    '-sc_threshold',
    '0',
    '-g',
    '1000000',
    '-fps_mode',
    'cfr',
    '-b:v',
    `${kbps}k`,
    '-maxrate',
    `${Math.floor(kbps * 1.5)}k`,
    '-bufsize',
    `${Math.floor(kbps * 3)}k`,
    ...BASE_HLS_ARGS,
    '-hls_fmp4_init_filename',
    `${variant}_init.mp4`,
    '-hls_segment_filename',
    `${variant}_%04d.m4s`,
    `${variant}.m3u8`,
  ];
}

function audioOutputArgs(): string[] {
  return [
    '-map',
    '0:a',
    '-vn',
    '-c:a',
    'aac',
    '-ar',
    '48000',
    '-b:a',
    '192k',
    ...BASE_HLS_ARGS,
    '-hls_fmp4_init_filename',
    'AUDIO_init.mp4',
    '-hls_segment_filename',
    'AUDIO_%04d.m4s',
    'AUDIO.m3u8',
  ];
}

export function variantsToMasterVideoPlaylist(
  variants: Array<UploadVariantValue>,
  probe: Probe,
) {
  const videoVariants = variants.filter(
    (v): v is VideoVariant =>
      v.startsWith('VIDEO') && !v.endsWith('_DOWNLOAD') && !v.includes('360P'),
  );

  // Audio is a single shared fMP4 rendition (AUDIO.m3u8), not muxed into
  // the video segments. Reference it as an `#EXT-X-MEDIA` group so the
  // player fetches it once regardless of the selected video quality. The
  // sync that makes this safe comes from the forced-on-grid keyframes in
  // `videoVariantToOutputArgs`.
  const hasAudio = variants.includes('AUDIO');

  // fMP4 segments + audio rendition groups require HLS v6.
  const lines = ['#EXTM3U', '#EXT-X-VERSION:6', ''];

  if (hasAudio) {
    lines.push(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="AUDIO.m3u8"',
      '',
    );
  }

  for (const v of videoVariants) {
    const kbps = videoVariantOutputKbps(v, probe);
    const [w, h] = videoVariantOutputDimensions(v, probe);
    const codec = videoVariantToAvcCodec(v);
    const bandwidth = (Math.floor(kbps * 1.5) + (hasAudio ? 192 : 0)) * 1000;
    const codecStr = hasAudio ? `${codec},mp4a.40.2` : codec;
    const audioAttr = hasAudio ? ',AUDIO="audio"' : '';
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${w}x${h},CODECS="${codecStr}"${audioAttr}`,
      `${v}.m3u8`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export function extraDecodeArgs(probe: Probe, hwAccel: HwAccel) {
  if (hwAccel.startsWith('ama:')) {
    const base = [
      '-hwaccel',
      'ama',
      '-hwaccel_device',
      `/dev/ama_transcoder${hwAccel.split(':').at(-1)}`,
    ];

    const video = primaryVideoStream(probe);
    if (!video) {
      return base;
    }
    const decoder = amaDecoder(probe);
    if (decoder) {
      return [...base, '-c:v', decoder];
    }
    // No on-device decoder (VP8, MPEG-4 Part 2, 10-bit VP9, ...): decode in
    // software and upload to the card (see ffmpegAmaFilterComplex). `-hwaccel`
    // only creates a device when a hardware decoder is used, so create one
    // explicitly for the upload filter.
    const device = `/dev/ama_transcoder${hwAccel.split(':').at(-1)}`;
    return [
      '-init_hw_device',
      `ama=ama0:${device}`,
      '-filter_hw_device',
      'ama0',
    ];
  }

  return [];
}

// Source codecs the MA35D can decode on-device, and their ffmpeg decoders.
const AMA_DECODERS: Record<string, string> = {
  h264: 'h264_ama',
  hevc: 'hevc_ama',
  av1: 'av1_ama',
  vp9: 'vp9_ama',
};

// Codecs decoded on the card only in the pixel formats verified there; others
// are decoded in software and uploaded. vp9_ama was checked on the MA35D with
// 4K 8-bit 4:2:0 (Profile 0): same output as the software decoder, about a
// seventeenth of the CPU time. 10-bit Profile 2 decodes there too, but the
// frames stay 10-bit and h264_ama then encodes H.264 High 10, which most
// browsers and phones can't play. Neither the decoder's -out_fmt nor
// h264_ama's -profile gets 8-bit out of it (AMA SDK 1.5.0), so 10-bit is
// converted to 8-bit in software before the upload.
const AMA_DECODER_PIX_FMTS: Partial<Record<string, ReadonlySet<string>>> = {
  vp9: new Set(['yuv420p']),
};

// Whether the source picture is smaller than the card accepts (any side under
// 144px). Such frames can't go through the on-device decoder or be uploaded
// as-is; they're decoded and enlarged in software first.
function belowAmaMinimum(probe: Probe): boolean {
  const video = primaryVideoStream(probe);
  return !!video && Math.min(video.width, video.height) < MIN_FRAME_SIDE;
}

// The on-device decoder for the source's real picture stream, if any. Keyed on
// the picture rather than any stream: `-c:v` as an input option applies to
// every video stream, so H.264 cover art must not pick the decoder for a VP9
// picture.
function amaDecoder(probe: Probe): string | undefined {
  const video = primaryVideoStream(probe);
  if (!video || belowAmaMinimum(probe)) {
    return undefined;
  }
  const pixFmts = AMA_DECODER_PIX_FMTS[video.codec_name];
  if (pixFmts && !pixFmts.has(video.pix_fmt ?? '')) {
    return undefined;
  }
  return AMA_DECODERS[video.codec_name];
}

// Filter-graph input for the source's real picture stream. Explicit rather
// than `[0:v]` (ffmpeg's first video stream) so embedded cover art listed
// before the video can never be what gets scaled.
function videoInputLabel(probe: Probe): string {
  const stream = primaryVideoStream(probe);
  return `[0:${stream ? stream.index : 'v'}]`;
}

export function ffmpegSoftwareFilterComplex(
  variants: Array<UploadVariantValue>,
  probe: Probe,
): Array<string> {
  // TODO: remove 360P, see above
  const videoVariants = variants.filter(
    (v): v is VideoVariant =>
      v.startsWith('VIDEO') && !v.endsWith('_DOWNLOAD') && !v.includes('360P'),
  );

  if (videoVariants.length === 0) {
    return [];
  }

  const input = videoInputLabel(probe);
  const filterComplex = videoVariants
    .map((v) => {
      const [w, h] = videoVariantOutputDimensions(v, probe);
      return `${input}scale=${w}:${h}:flags=lanczos,setsar=1[${v}]`;
    })
    .join(';');

  return ['-filter_complex', filterComplex];
}

export function ffmpegAmaFilterComplex(
  variants: Array<UploadVariantValue>,
  probe: Probe,
): Array<string> {
  // TODO: remove 360P, see above
  const videoVariants = variants.filter(
    (v): v is VideoVariant =>
      v.startsWith('VIDEO') && !v.endsWith('_DOWNLOAD') && !v.includes('360P'),
  );

  if (videoVariants.length === 0) {
    return [];
  }

  // Software-decoded sources are converted to 8-bit 4:2:0 and uploaded to the
  // card (the device comes from extraDecodeArgs). Generic `hwupload` and
  // other pixel formats fail format negotiation on the AMA build. Sources
  // under the card's 144px minimum are enlarged to the top rung's size first.
  const [topW, topH] = videoVariantOutputDimensions(videoVariants[0], probe);
  const preScale = belowAmaMinimum(probe) ? `scale=${topW}:${topH},` : '';
  const hwUpload = amaDecoder(probe)
    ? ''
    : `${preScale}format=yuv420p,hwupload_ama,`;

  const filterComplex = `${videoInputLabel(probe)}${hwUpload}scaler_ama=outputs=${videoVariants.length}:out_res=${videoVariants
    .map((v) => videoVariantOutputDimensions(v, probe))
    .map((d) => `(${d[0]}x${d[1]})`)
    .join('')} ${videoVariants.map((v) => `[${v}]`).join('')}`;

  return ['-filter_complex', filterComplex];
}

function variantsToOutputMaps(
  variants: Array<UploadVariantValue>,
  probe: Probe,
  hwAccel: HwAccel,
): string[] {
  // TODO: remove 360P, see above
  const videoVariants = variants.filter(
    (v): v is VideoVariant =>
      v.startsWith('VIDEO') && !v.endsWith('_DOWNLOAD') && !v.includes('360P'),
  );

  const hasAudio = variants.includes('AUDIO');

  return [
    ...videoVariants.flatMap((v) =>
      videoVariantToOutputArgs(v, probe, hwAccel),
    ),
    ...(hasAudio ? audioOutputArgs() : []),
  ];
}

export function ffmpegEncodingArgs(
  variants: Array<UploadVariantValue>,
  probe: Probe,
  hwAccel: HwAccel,
): Array<string> {
  const filterComplex = hwAccel.startsWith('ama:')
    ? ffmpegAmaFilterComplex(variants, probe)
    : ffmpegSoftwareFilterComplex(variants, probe);
  const outputMaps = variantsToOutputMaps(variants, probe, hwAccel);

  return [...filterComplex, ...outputMaps];
}

export function ffmpegEncodeArgs(
  inputFilename: string,
  probe: Probe,
  variants: Array<UploadVariantValue>,
  hwAccel: HwAccel,
): Array<string> {
  return [
    // Baseline args
    '-hide_banner',
    '-y',
    // Software path only: cap encoder threads to the cgroup CPU budget so x264
    // doesn't spawn one thread per host core and fight the scheduler. AMA offloads
    // encoding to hardware, so leave its threading alone.
    ...(hwAccel === 'none' && SOFTWARE_THREADS > 0
      ? ['-threads', String(SOFTWARE_THREADS)]
      : []),
    ...extraDecodeArgs(probe, hwAccel),
    '-i',
    inputFilename,
    // KV output for progress
    '-progress',
    '-',
    // Outputs
    ...ffmpegEncodingArgs(variants, probe, hwAccel),
  ];
}

export function runFfmpegEncode({
  cwd,
  inputFilename,
  probe,
  variants,
  hwAccel = 'none',
  signal,
}: {
  cwd: string;
  inputFilename: string;
  probe: Probe;
  variants: Array<UploadVariantValue>;
  hwAccel?: HwAccel;
  signal: AbortSignal;
}) {
  const proc = execa(
    'ffmpeg',
    ffmpegEncodeArgs(inputFilename, probe, variants, hwAccel),
    { cwd, cancelSignal: signal },
  );

  moduleLogger.info(`runFfmpegEncode: ${proc.spawnargs.join(' ')}`);

  return proc;
}

const THUMBNAIL_COUNT = 100;

// The AMA decoder/scaler tops out at 4K (3840x2160); larger sources can't run
// the hardware path.
const AMA_MAX_WIDTH = 3840;
const AMA_MAX_HEIGHT = 2160;

export function thumbnailRate(probe: Probe): number {
  const duration = parseFloat(probe.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    // Degenerate/unknown duration: fall back to ~1fps rather than emit a
    // broken `-r Infinity` / `-r NaN`. Real video probes always carry a
    // positive duration, so this is just a safety net.
    return 1;
  }
  return THUMBNAIL_COUNT / duration;
}

/**
 * The longest stretch of the source with no keyframe, in seconds: before the
 * first one, between two, or after the last one. `packetsCsv` is the output of
 * ffprobeKeyframesArgs. The source runs `durationSeconds` from its first packet
 * (MPEG-TS and others don't start at 0). Null when the source has no keyframes
 * or no duration.
 */
export function maxKeyframeGap(
  packetsCsv: string,
  durationSeconds: number,
): number | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  const times: Array<number> = [];
  let start = Infinity;
  for (const line of packetsCsv.split('\n')) {
    const [pts, flags] = line.trim().split(',');
    const time = Number(pts);
    if (pts === '' || pts === undefined || !Number.isFinite(time)) continue;
    // Discarded packets (`D`: before an MP4 edit list's start) aren't shown.
    if (flags?.includes('D')) continue;
    start = Math.min(start, time);
    if (flags?.includes('K')) times.push(time);
  }
  if (times.length === 0) return null;
  times.sort((a, b) => a - b);
  let gap = Math.max(
    times[0]! - start,
    start + durationSeconds - times.at(-1)!,
  );
  for (let i = 1; i < times.length; i++) {
    gap = Math.max(gap, times[i]! - times[i - 1]!);
  }
  return gap;
}

/**
 * Whether the thumbnails can come from keyframes alone: true when no stretch of
 * the source without a keyframe is longer than the spacing between thumbnails,
 * so each thumbnail still lands on its own frame. Decoding only keyframes skips
 * most of the decode, which is most of the work for 4K sources (above all VP9,
 * which the AMA card can't decode).
 */
export function thumbnailsFitKeyframes(
  probe: Probe,
  keyframeGap: number | null,
): boolean {
  return keyframeGap !== null && keyframeGap <= 1 / thumbnailRate(probe);
}

/**
 * Sources rarely have keyframes closer than this, so with thumbnails spaced
 * more tightly (sources under 200s: 100 thumbnails 2s apart) listing the
 * keyframes is wasted I/O.
 */
const MIN_USEFUL_THUMBNAIL_SPACING = 2;

/**
 * Whether every frame the container flags as a keyframe decodes on its own:
 * VP8, VP9 and AV1 keyframes do, in MP4/MOV and Matroska/WebM. H.264 and HEVC
 * don't always: with intra-refresh, MP4 sync samples and MPEG-TS/Matroska
 * keyframe flags mark recovery points that need the frames before them, so
 * decoding keyframes alone loses frames or smears them. (VP9 4K is where
 * decoding costs most anyway.)
 */
function keyframeFlagsReliable(probe: Probe): boolean {
  const formats = probe.format.format_name.split(',');
  const container = ['mov', 'mp4', 'matroska', 'webm'].some((f) =>
    formats.includes(f),
  );
  const codec = primaryVideoStream(probe)?.codec_name ?? '';
  return container && ['vp8', 'vp9', 'av1'].includes(codec);
}

/**
 * Whether listing the keyframes could let thumbnailsFitKeyframes pass, and
 * its answer be trusted.
 */
export function keyframeScanWorthwhile(probe: Probe): boolean {
  return (
    keyframeFlagsReliable(probe) &&
    1 / thumbnailRate(probe) >= MIN_USEFUL_THUMBNAIL_SPACING
  );
}

/**
 * Whether a keyframe-only run went wrong, from its `-progress` output, so it
 * must be redone decoding every frame: it repeated frames to fill thumbnail
 * slots (`-r` duplicates a frame when nothing new arrived in time: keyframes
 * sparser than the packet list promised), or it wrote too few (the decoder
 * dropped keyframes it couldn't decode on their own). A run that fits writes
 * about THUMBNAIL_COUNT and repeats none.
 */
export function keyframeThumbnailsUnusable(progress: string): boolean {
  const last = (key: string) =>
    Number(
      [...progress.matchAll(new RegExp(`^${key}=(\\d+)$`, 'gm'))].at(-1)?.[1] ??
        0,
    );
  // One repeat, or a couple of slots, can go to rounding at either end.
  return last('dup_frames') > 1 || last('frame') < THUMBNAIL_COUNT - 3;
}

/**
 * ffprobe args that list the source picture stream's packet times and flags
 * (`K` marks a keyframe), one `pts_time,flags` line per packet. Reads the
 * container without decoding.
 */
export function ffprobeKeyframesArgs(
  inputFilename: string,
  probe: Probe,
): Array<string> {
  return [
    '-v',
    'error',
    '-select_streams',
    `${primaryVideoStream(probe)?.index ?? 'v:0'}`,
    '-show_entries',
    'packet=pts_time,flags',
    '-of',
    'csv=p=0',
    inputFilename,
  ];
}

/**
 * Input args that hand the decoder only keyframes: the packets are dropped
 * before decoding. (`-skip_frame nokey` would be the obvious way, but ffmpeg's
 * VP9 decoder ignores it, and VP9 4K sources are where decoding costs most: on
 * tnw-worker-01 these args took 12s against 222s for 2 minutes of 4K VP9.)
 */
const KEYFRAMES_ONLY_INPUT_ARGS = ['-bsf:v', 'noise=drop=not(key)'];

let canDropToKeyframes: Promise<boolean> | undefined;

/**
 * Whether this worker's ffmpeg takes KEYFRAMES_ONLY_INPUT_ARGS. Input bitstream
 * filters need ffmpeg 7 or later: the AMA image's ffmpeg has them, Debian
 * bookworm's 5.1 (the software worker) doesn't. A yes, or ffmpeg refusing
 * the option, is kept for the life of the process; anything else (a timeout,
 * a kill, a failed spawn) is asked again next time.
 */
export function ffmpegCanDropToKeyframes(): Promise<boolean> {
  canDropToKeyframes ??= execa(
    'ffmpeg',
    [
      '-hide_banner',
      '-v',
      'error',
      ...KEYFRAMES_ONLY_INPUT_ARGS,
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=0.1',
      '-f',
      'null',
      '-',
    ],
    { timeout: 30_000 },
  ).then(
    () => {
      moduleLogger.info(
        'ffmpeg can drop to keyframes: thumbnails may skip decoding',
      );
      return true;
    },
    (err: unknown) => {
      const e = err as {
        exitCode?: number;
        signal?: string;
        timedOut?: boolean;
      } | null;
      const refused =
        typeof e?.exitCode === 'number' && !e.signal && !e.timedOut;
      if (refused) {
        moduleLogger.info(
          'ffmpeg cannot drop to keyframes: thumbnails decode every frame',
        );
      } else {
        canDropToKeyframes = undefined;
      }
      return false;
    },
  );
  return canDropToKeyframes;
}

export function runFfprobeKeyframes(
  cwd: string,
  inputFilename: string,
  probe: Probe,
  signal: AbortSignal,
) {
  return execa('ffprobe', ffprobeKeyframesArgs(inputFilename, probe), {
    cwd,
    cancelSignal: signal,
  });
}

// Whether thumbnail extraction should run on AMA hardware. Requires the opt-in
// `AMA_HW_THUMBNAILS` flag (the exact decode->jpeg_ama graph needs validating on
// real hardware before it's the default), an AMA target, a hardware decoder for
// the source codec, and a source within the device's 4K decode limit. We reuse
// `extraDecodeArgs` so the codec support list lives in exactly one place: if it
// chose a `-c:v *_ama` decoder, the source is hardware-decodable.
export function thumbnailsUseAma(probe: Probe, hwAccel: HwAccel): boolean {
  if (process.env.AMA_HW_THUMBNAILS !== 'true' || !hwAccel.startsWith('ama:')) {
    return false;
  }
  if (!extraDecodeArgs(probe, hwAccel).includes('-c:v')) {
    return false;
  }
  const video = probe.streams.find(
    (s): s is Extract<typeof s, { codec_type: 'video' }> =>
      s.codec_type === 'video',
  );
  return (
    !!video && video.width <= AMA_MAX_WIDTH && video.height <= AMA_MAX_HEIGHT
  );
}

/**
 * Where the thumbnail pass also writes the upload's storyboard sheets (see
 * util/storyboard), sampling one frame per `interval` seconds. Software path
 * only.
 */
export type ThumbnailStoryboard = { interval: number; dir: string };

export function ffmpegThumbnailArgs(
  inputFilename: string,
  probe: Probe,
  hwAccel: HwAccel,
  storyboard?: ThumbnailStoryboard,
  // Decode only keyframes (software path; see thumbnailsFitKeyframes and
  // ffmpegCanDropToKeyframes).
  keyframesOnly = false,
): Array<string> {
  const rate = thumbnailRate(probe);
  const skipFrames = keyframesOnly ? KEYFRAMES_ONLY_INPUT_ARGS : [];

  if (thumbnailsUseAma(probe, hwAccel)) {
    return [
      '-hide_banner',
      '-y',
      // Hardware-decode the source on the AMA device (the expensive part).
      ...extraDecodeArgs(probe, hwAccel),
      '-i',
      inputFilename,
      '-progress',
      '-',
      '-r',
      `${rate}`,
      // Encode the sampled frames with the on-device JPEG encoder so the whole
      // decode->jpeg pipeline stays on the card and off the host CPU.
      '-c:v',
      'jpeg_ama',
      'screenshot_v1_%03d.jpg',
    ];
  }

  if (storyboard) {
    // One decode feeds both outputs: the thumbnail candidates, and the
    // storyboard's frames tiled into sprite sheets.
    return [
      '-hide_banner',
      '-y',
      ...skipFrames,
      '-i',
      inputFilename,
      '-progress',
      '-',
      '-filter_complex',
      `${videoInputLabel(probe)}split=2[thumbs][sb];[sb]${storyboardFilters(storyboard.interval)}[storyboard]`,
      '-map',
      '[thumbs]',
      '-r',
      `${rate}`,
      'screenshot_v1_%03d.jpg',
      '-map',
      '[storyboard]',
      ...STORYBOARD_OUTPUT_ARGS,
      `${storyboard.dir}/${STORYBOARD_SHEET_PATTERN}`,
    ];
  }

  const stream = primaryVideoStream(probe);
  return [
    // Baseline args
    '-hide_banner',
    '-y',
    ...skipFrames,
    '-i',
    inputFilename,
    // KV output for progress
    '-progress',
    '-',
    // Keyframe-only: decode the stream whose keyframes were measured, not
    // whichever ffmpeg would pick.
    ...(keyframesOnly && stream ? ['-map', `0:${stream.index}`] : []),
    // Output
    '-r',
    `${rate}`,
    'screenshot_v1_%03d.jpg',
  ];
}

export function runFfmpegThumbnails(
  cwd: string,
  inputFilename: string,
  probe: Probe,
  signal: AbortSignal,
  hwAccel: HwAccel = 'none',
  storyboard?: ThumbnailStoryboard,
  keyframesOnly = false,
) {
  const proc = execa(
    'ffmpeg',
    ffmpegThumbnailArgs(
      inputFilename,
      probe,
      hwAccel,
      storyboard,
      keyframesOnly,
    ),
    { cwd, cancelSignal: signal },
  );

  moduleLogger.info(`runFfmpegThumbnails: ${proc.spawnargs.join(' ')}`);

  return proc;
}

export function parseM3u8(content: string): {
  segments: string[];
  hlsTime: number;
} {
  const lines = content.split('\n').map((l) => l.trim());
  const segments: string[] = [];
  let hlsTime = 7;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const val = parseInt(line.slice(22), 10);
      if (!Number.isNaN(val) && val > 0) hlsTime = val;
    } else if (line.length > 0 && !line.startsWith('#')) {
      segments.push(line);
    }
  }

  return { segments, hlsTime };
}

// ffprobe -v quiet -print_format json -show_format -show_streams Stars.mp4
export function runFfprobe(
  cwd: string,
  inputFilename: string,
  signal: AbortSignal,
) {
  const proc = execa(
    'ffprobe',
    [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      /* '-count_frames', */
      inputFilename,
    ],
    { cwd, cancelSignal: signal },
  );

  moduleLogger.info(`runFfmpegProbe: ${proc.spawnargs.join(' ')}`);

  return proc;
}

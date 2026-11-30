/**
 * Timeline storyboards: small frames sampled at a fixed interval, tiled into
 * JPEG sprite sheets, plus a WebVTT index whose cues point at each frame with
 * a `#xywh=` fragment. The player reads the VTT as a `kind="metadata"` track
 * labeled "thumbnails" and shows the frame under the pointer while scrubbing.
 *
 * New uploads get theirs from the thumbnail pass (createThumbnails), which
 * already decodes the whole original: the frames are a second output of the
 * same decode. Uploads processed before that, and re-runs, sample the lowest
 * video rendition instead (createStoryboard): it's already in the public
 * bucket (originals may be archived), it's a fraction of the download, and
 * 320px frames don't need more resolution. The rendition is downloaded
 * through the S3 API rather than read from the CDN, so a backfill doesn't
 * pay for (or churn) CDN traffic.
 */

/**
 * Width of one storyboard frame; the height follows the video's aspect. The
 * player shows frames 160px wide, so 320 stays sharp on 2x (HiDPI) screens.
 */
export const STORYBOARD_FRAME_WIDTH = 320;
/** Frames per sprite sheet: 5x5 keeps a sheet around 150–250 KB. */
export const STORYBOARD_COLUMNS = 5;
export const STORYBOARD_ROWS = 5;
/**
 * Pixels of black between cells. Without a gutter, neighboring frames bleed
 * into the crop's edges: browsers sample across the cell boundary when they
 * scale the sheet (any HiDPI screen), and JPEG blocks straddle it.
 */
export const STORYBOARD_PADDING = 4;
/** One frame every 5 seconds, unless that would make too many frames. */
export const STORYBOARD_MIN_INTERVAL = 5;
/** At most this many frames per upload (~one hour at the minimum interval). */
export const STORYBOARD_MAX_FRAMES = 720;

export const STORYBOARD_VTT = 'storyboard.vtt';

export function storyboardSheetName(index: number): string {
  return `storyboard_${String(index + 1).padStart(3, '0')}.jpg`;
}

/** Seconds between frames: the minimum, stretched for long uploads. */
export function storyboardInterval(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return STORYBOARD_MIN_INTERVAL;
  }
  return Math.max(
    STORYBOARD_MIN_INTERVAL,
    Math.ceil(durationSeconds / STORYBOARD_MAX_FRAMES),
  );
}

/**
 * Number of frames ffmpeg's `fps=1/interval` emits (one at 0, I, 2I, …): it
 * rounds the output frame count to the nearest whole frame, half up, so a
 * trailing partial interval only gets a frame if it's at least half long.
 * Clips shorter than half an interval get none.
 */
export function storyboardFrameCount(
  durationSeconds: number,
  interval: number,
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.round(durationSeconds / interval);
}

/**
 * The lowest-bandwidth video variant in a master playlist (its URI, relative
 * to the master). Null when the playlist has no video variants.
 */
export function lowestVideoVariant(masterPlaylist: string): string | null {
  const lines = masterPlaylist.split('\n').map((l) => l.trim());
  let best: { uri: string; bandwidth: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line?.startsWith('#EXT-X-STREAM-INF:')) continue;
    // A video variant has a resolution (audio-only variants don't).
    if (!/RESOLUTION=/.test(line)) continue;
    const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(line)?.[1] ?? Infinity);
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (uri && (!best || bandwidth < best.bandwidth)) {
      best = { uri, bandwidth };
    }
  }
  return best?.uri ?? null;
}

/**
 * Every file a media playlist references, relative to it: the init segment
 * (`#EXT-X-MAP`) and the media segments, in order.
 */
export function playlistFiles(mediaPlaylist: string): string[] {
  const files: string[] = [];
  for (const raw of mediaPlaylist.split('\n')) {
    const line = raw.trim();
    const map = /^#EXT-X-MAP:.*URI="([^"]+)"/.exec(line);
    if (map?.[1]) files.push(map[1]);
    else if (line && !line.startsWith('#')) files.push(line);
  }
  return files;
}

/** Total duration of a media playlist: the sum of its segment durations. */
export function playlistDuration(mediaPlaylist: string): number {
  let total = 0;
  for (const match of mediaPlaylist.matchAll(/#EXTINF:([\d.]+)/g)) {
    total += Number(match[1]);
  }
  return total;
}

function vttTimestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rest = ms % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(rest, 3)}`;
}

/**
 * The storyboard's WebVTT index. Each cue covers one interval and points at
 * its frame's cell in a sprite sheet; sheet names are relative to the VTT.
 */
export function buildStoryboardVtt({
  durationSeconds,
  interval,
  frameWidth,
  frameHeight,
  frames = storyboardFrameCount(durationSeconds, interval),
  columns = STORYBOARD_COLUMNS,
  rows = STORYBOARD_ROWS,
  padding = STORYBOARD_PADDING,
}: {
  durationSeconds: number;
  interval: number;
  frameWidth: number;
  frameHeight: number;
  /** Frames actually in the sheets; defaults to what ffmpeg should emit. */
  frames?: number;
  columns?: number;
  rows?: number;
  padding?: number;
}): string {
  const perSheet = columns * rows;
  const cues: string[] = ['WEBVTT', ''];
  for (let i = 0; i < frames; i += 1) {
    const start = i * interval;
    // The last frame covers the rest of the upload, however long that is
    // (and at least a full interval, should it start at the very end).
    const end =
      i === frames - 1
        ? Math.max(durationSeconds, start + interval)
        : (i + 1) * interval;
    const cell = i % perSheet;
    const x = (cell % columns) * (frameWidth + padding);
    const y = Math.floor(cell / columns) * (frameHeight + padding);
    cues.push(
      `${vttTimestamp(start)} --> ${vttTimestamp(end)}`,
      `${storyboardSheetName(Math.floor(i / perSheet))}#xywh=${x},${y},${frameWidth},${frameHeight}`,
      '',
    );
  }
  return cues.join('\n');
}

/**
 * One frame's size from a sheet's size: every sheet is a full grid (ffmpeg
 * pads the last one) with `padding` between cells and none around the edge.
 */
export function storyboardFrameSize(
  sheetWidth: number,
  sheetHeight: number,
): { width: number; height: number } {
  return {
    width: Math.round(
      (sheetWidth - (STORYBOARD_COLUMNS - 1) * STORYBOARD_PADDING) /
        STORYBOARD_COLUMNS,
    ),
    height: Math.round(
      (sheetHeight - (STORYBOARD_ROWS - 1) * STORYBOARD_PADDING) /
        STORYBOARD_ROWS,
    ),
  };
}

/**
 * How many frames ffmpeg sampled, from the `showinfo` filter's per-frame
 * lines in its stderr (they can share a line with a progress update).
 */
export function countSampledFrames(ffmpegStderr: string): number {
  return (
    ffmpegStderr.match(/\[Parsed_showinfo_\d+ @ [^\]]+\] n:\s*\d+/g) ?? []
  ).length;
}

/** Whether a public-bucket file name is a storyboard sprite sheet. */
export function isStoryboardSheet(filename: string): boolean {
  return /^storyboard_\d+\.jpg$/.test(filename);
}

/**
 * The filter chain that samples one frame per `interval` and tiles the frames
 * into sprite sheets.
 */
export function storyboardFilters(interval: number): string {
  return [
    `fps=1/${interval}`,
    // Logs each sampled frame, so the cues can match what was written
    // (see countSampledFrames).
    'showinfo',
    // The height follows the display aspect ratio (non-square pixels
    // applied; rotation is already applied by the decoder), rounded to an
    // even number; the frames are then square-pixeled.
    `scale=w=${STORYBOARD_FRAME_WIDTH}:h=trunc(${STORYBOARD_FRAME_WIDTH}/dar/2)*2`,
    'setsar=1',
    `tile=${STORYBOARD_COLUMNS}x${STORYBOARD_ROWS}:padding=${STORYBOARD_PADDING}`,
  ].join(',');
}

/** Output options for the sprite sheets (the filtered stream's encoder). */
export const STORYBOARD_OUTPUT_ARGS = [
  // JPEG quality (2 = best, 31 = worst). At 160px, 8 looks the same as 5
  // at about two thirds of the size (~190 KB per full sheet).
  '-q:v',
  '8',
  // Every tile is a new image; without this ffmpeg treats the sequence as
  // one stream and may drop the partially filled final sheet.
  '-fps_mode',
  'passthrough',
] as const;

/** The sheets' output pattern; ffmpeg numbers them from 001. */
export const STORYBOARD_SHEET_PATTERN = 'storyboard_%03d.jpg';

/** ffmpeg arguments that sample frames from `input` into sprite sheets. */
export function ffmpegStoryboardArgs(
  input: string,
  interval: number,
): string[] {
  return [
    '-hide_banner',
    '-y',
    // The rendition is a local copy of the HLS playlist and its fMP4
    // segments; let the demuxer open the .m4s segments.
    '-allowed_extensions',
    'ALL',
    '-i',
    input,
    '-an',
    '-progress',
    '-',
    '-vf',
    storyboardFilters(interval),
    ...STORYBOARD_OUTPUT_ARGS,
    STORYBOARD_SHEET_PATTERN,
  ];
}

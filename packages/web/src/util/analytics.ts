export const ANALYTICS_RANGES = ['28d', '90d', '12m', 'all'] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export const ANALYTICS_RANGE_LABELS: Record<AnalyticsRange, string> = {
  '28d': '28 days',
  '90d': '90 days',
  '12m': '12 months',
  all: 'All time',
};

/** Fewer plays than this says more about a viewer or two than the video. */
export const MIN_HEATMAP_PLAYS = 5;
/** A retention curve over fewer plays is mostly noise. */
export const MIN_RETENTION_PLAYS = 20;
/** A channel sees a search term only once this many people have used it. */
export const MIN_TERM_SEARCHERS = 3;
/** Into how many parts a video's timeline is divided. */
const TIMELINE_PARTS = 100;

type Unit = 'day' | 'week' | 'month';

/** The start (UTC) of the day, ISO week, or month a date is in. */
function startOf(unit: Unit, date: Date): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  if (unit === 'month') return new Date(Date.UTC(y, m, 1));
  if (unit === 'day') return new Date(Date.UTC(y, m, d));
  // Weeks start on Monday, as Postgres's date_trunc('week') has it.
  return new Date(Date.UTC(y, m, d - ((date.getUTCDay() + 6) % 7)));
}

function shift(unit: Unit, date: Date, by: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  if (unit === 'month') return new Date(Date.UTC(y, m + by, 1));
  return new Date(Date.UTC(y, m, d + by * (unit === 'week' ? 7 : 1)));
}

export type RangeBounds = {
  unit: Unit;
  /** Null for all time. */
  start: Date | null;
  /** The start of the equally long period before, if there is one. */
  previousStart: Date | null;
};

/**
 * The period a range covers, up to now. It starts on a whole day, week, or
 * month so that the first bar of a chart isn't cut short.
 */
export function rangeBounds(range: AnalyticsRange, now: Date): RangeBounds {
  if (range === 'all') {
    return { unit: 'month', start: null, previousStart: null };
  }
  const [unit, bars] = (
    {
      '28d': ['day', 28],
      '90d': ['week', 13],
      '12m': ['month', 12],
    } as const
  )[range];
  const start = shift(unit, startOf(unit, now), 1 - bars);
  return {
    unit,
    start,
    // The same length of time, so that a period still in progress isn't
    // compared with a longer one.
    previousStart: new Date(
      start.getTime() - (now.getTime() - start.getTime()),
    ),
  };
}

/** One entry per day, week, or month, including those where nothing happened. */
export function fillSeries<T extends { date: string }>(
  rows: readonly T[],
  { unit, start }: RangeBounds,
  now: Date,
  empty: Omit<T, 'date'>,
): T[] {
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const firstDate = rows.map((row) => row.date).sort()[0];
  const first =
    start ?? (firstDate ? new Date(`${firstDate}T00:00:00Z`) : null);
  if (!first) return [];
  const series: T[] = [];
  for (
    let date = startOf(unit, first);
    date.getTime() <= now.getTime();
    date = shift(unit, date, 1)
  ) {
    const key = date.toISOString().slice(0, 10);
    series.push(byDate.get(key) ?? ({ ...empty, date: key } as T));
  }
  return series;
}

/** Percentage change, or null when there's nothing to compare with. */
export function percentChange(
  current: number,
  previous: number | null,
): number | null {
  if (!previous) return null;
  return Math.round(((current - previous) / previous) * 100);
}

export type TimelinePart = {
  startSeconds: number;
  endSeconds: number;
  value: number;
};

/**
 * How many seconds of a video can be played: one counts once its middle has
 * (see PlayTracker), so a last bit shorter than that never does.
 */
export function playableSeconds(lengthSeconds: number): number {
  return Math.max(1, Math.round(lengthSeconds));
}

/** Seconds per part when dividing a video into about a hundred. */
export function timelinePartSeconds(lengthSeconds: number): number {
  return Math.max(
    1,
    Math.ceil(playableSeconds(lengthSeconds) / TIMELINE_PARTS),
  );
}

/**
 * A value for every part of a video's timeline. With `perSecond`, the values
 * are totals over a part's seconds, and come out as the average at any moment
 * (the last part is usually shorter than the others).
 */
export function fillTimeline(
  rows: ReadonlyArray<{ part: number; value: number }>,
  lengthSeconds: number,
  { perSecond = false }: { perSecond?: boolean } = {},
): TimelinePart[] {
  const width = timelinePartSeconds(lengthSeconds);
  const values = new Map(rows.map((row) => [row.part, row.value]));
  const end = playableSeconds(lengthSeconds);
  return Array.from({ length: Math.ceil(end / width) }, (_, part) => {
    const startSeconds = part * width;
    const endSeconds = Math.min(end, startSeconds + width);
    const value = values.get(part) ?? 0;
    return {
      startSeconds,
      endSeconds,
      value: perSecond ? value / (endSeconds - startSeconds) : value,
    };
  });
}

/**
 * The parts with the highest values, best first, leaving out neighbours of one
 * already picked.
 */
export function topParts(
  parts: readonly TimelinePart[],
  limit: number,
): TimelinePart[] {
  const picked: number[] = [];
  const order = parts
    .map((part, index) => ({ value: part.value, index }))
    .filter(({ value }) => value > 0)
    .sort((a, b) => b.value - a.value || a.index - b.index);
  for (const { index } of order) {
    if (picked.length >= limit) break;
    if (picked.every((other) => Math.abs(other - index) > 2))
      picked.push(index);
  }
  return picked.map((index) => parts[index]!);
}

/**
 * Where viewing picks up: the parts at which more people were watching than just
 * before, biggest rise first. Almost every video is played most at the start and
 * less as it goes on, so the highest values alone would only ever say that.
 */
export function pickupParts(
  parts: readonly TimelinePart[],
  limit: number,
): TimelinePart[] {
  const BEFORE = 5;
  const rises = parts.map(({ value }, index) => {
    const before = parts.slice(Math.max(0, index - BEFORE), index);
    // The opening has nothing to rise from.
    if (before.length < 2) return 0;
    const average = before.reduce((sum, p) => sum + p.value, 0) / before.length;
    // At least one more viewer, and a tenth more.
    const rise = value - average;
    return rise >= 1 && rise >= average * 0.1 ? rise : 0;
  });
  const picked: Array<{ part: TimelinePart; rise: number }> = [];
  for (let start = 0; start < parts.length; start++) {
    if (!rises[start]) continue;
    // A popular passage rises once but stays up for a while: one pick, at the
    // point where most of its viewers have arrived.
    let end = start;
    while (end < parts.length && rises[end]) end++;
    const run = parts.slice(start, end);
    const peak = Math.max(...run.map((p) => p.value));
    picked.push({
      part: run.find((p) => p.value >= peak * 0.9)!,
      rise: Math.max(...rises.slice(start, end)),
    });
    start = end;
  }
  return picked
    .sort((a, b) => b.rise - a.rise)
    .slice(0, limit)
    .map(({ part }) => part);
}

/** "3h 20m", "45m", "30s". */
export function formatWatchTime(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 100) return `${hours.toLocaleString('en-US')}h`;
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

import { describe, expect, it } from 'vitest';

import {
  fillSeries,
  fillTimeline,
  formatWatchTime,
  percentChange,
  rangeBounds,
  pickupParts,
  topParts,
} from './analytics';

const now = new Date('2026-12-17T15:30:00Z'); // a Thursday
const iso = (date: Date | null) => date?.toISOString() ?? null;
const parts = (values: number[]) =>
  values.map((value, i) => ({
    startSeconds: i * 10,
    endSeconds: i * 10 + 10,
    value,
  }));

describe('rangeBounds', () => {
  it('covers whole days, Monday weeks, or months, including this one', () => {
    expect(iso(rangeBounds('28d', now).start)).toBe('2026-11-20T00:00:00.000Z');
    expect(iso(rangeBounds('90d', now).start)).toBe('2026-09-21T00:00:00.000Z');
    expect(iso(rangeBounds('12m', now).start)).toBe('2026-01-01T00:00:00.000Z');
    expect(rangeBounds('all', now)).toEqual({
      unit: 'month',
      start: null,
      previousStart: null,
    });
  });

  it('compares with an equally long period', () => {
    const { start, previousStart } = rangeBounds('28d', now);
    expect(start!.getTime() - previousStart!.getTime()).toBe(
      now.getTime() - start!.getTime(),
    );
  });
});

describe('fillSeries', () => {
  const row = { date: '2026-12-07', plays: 3 };

  it('includes weeks with nothing in them', () => {
    const series = fillSeries([row], rangeBounds('90d', now), now, {
      plays: 0,
    });
    expect(series).toHaveLength(13);
    expect(series.at(-1)).toEqual({ date: '2026-12-14', plays: 0 });
    expect(series.at(-2)).toEqual(row);
  });

  it('starts all time at the first month with anything', () => {
    const bounds = rangeBounds('all', now);
    expect(
      fillSeries([{ date: '2026-10-01', plays: 1 }], bounds, now, {
        plays: 0,
      }).map(({ date }) => date),
    ).toEqual(['2026-10-01', '2026-11-01', '2026-12-01']);
    expect(fillSeries<typeof row>([], bounds, now, { plays: 0 })).toEqual([]);
  });
});

describe('fillTimeline', () => {
  it('averages over the seconds each part really has', () => {
    // 250 seconds in parts of 3: the last part is one second long.
    const timeline = fillTimeline(
      [
        { part: 0, value: 30 },
        { part: 83, value: 4 },
      ],
      250,
      { perSecond: true },
    );
    expect(timeline).toHaveLength(84);
    expect(timeline[0]!.value).toBe(10);
    expect(timeline[1]!.value).toBe(0);
    expect(timeline[83]).toEqual({
      startSeconds: 249,
      endSeconds: 250,
      value: 4,
    });
  });

  it('never divides a video finer than a second', () => {
    expect(fillTimeline([], 12.4)).toHaveLength(12);
    expect(fillTimeline([], 12.6)).toHaveLength(13);
    expect(fillTimeline([], 0.3)).toHaveLength(1);
    // Still in parts of one second.
    expect(fillTimeline([], 100.4)).toHaveLength(100);
  });
});

describe('topParts', () => {
  it('skips neighbours of a part already picked', () => {
    const top = topParts(parts([1, 9, 8, 0, 0, 5, 0]), 3);
    expect(top.map((p) => p.value)).toEqual([9, 5]);
  });
});

describe('pickupParts', () => {
  it('finds a bump, not the opening or a steady decline', () => {
    expect(pickupParts(parts([50, 40, 32, 26, 21, 17, 14, 11]), 5)).toEqual([]);
    // A passage several parts long is one moment: where it begins.
    const passage = parts([50, 40, 30, 20, 20, 45, 46, 45, 44, 45, 20, 18]);
    expect(pickupParts(passage, 5).map((p) => p.startSeconds)).toEqual([50]);
    const bump = parts([50, 40, 30, 20, 20, 45, 20, 20, 18, 18]);
    expect(pickupParts(bump, 5).map((p) => p.startSeconds)).toEqual([50]);
  });
});

it('percentChange has nothing to say without a baseline', () => {
  expect(percentChange(5, 0)).toBeNull();
  expect(percentChange(5, null)).toBeNull();
  expect(percentChange(5, 10)).toBe(-50);
});

it('formatWatchTime', () => {
  expect([0, 59, 90, 3600, 12_000, 720_000].map(formatWatchTime)).toEqual([
    '0s',
    '59s',
    '2m',
    '1h',
    '3h 20m',
    '200h',
  ]);
});

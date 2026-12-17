import { areaY, barY, defineChart, lineY, rect } from '@tanstack/charts';
import { Chart } from '@tanstack/charts/react';
import { scaleBand } from '@tanstack/charts/scales/band';
import { scaleLinear } from '@tanstack/charts/scales/linear';
import { tooltip } from '@tanstack/charts/tooltip';
import { useMemo } from 'react';

import type { TimelinePart } from '@/util/analytics';
import { formatTime } from '@/util/format';

// Close to the dashboard's usual content width, so charts barely shift when
// they're measured after hydration.
const INITIAL_WIDTH = 880;

// Paints are CSS variables, so charts follow light and dark mode on their own.
const CHART_CLASS =
  'text-secondary [--ts-chart-tooltip-background:var(--dashboard-raised)] [--ts-chart-tooltip-border:1px_solid_var(--dashboard-rule)] [--ts-chart-tooltip-color:var(--dashboard-ink)]';
const BRAND = 'var(--color-brand)';

type Unit = 'day' | 'week' | 'month';

// A fixed locale and time zone, so server and browser agree.
const dayFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});
const monthFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
export function formatPeriod(date: string, unit: Unit): string {
  const start = new Date(`${date}T00:00:00Z`);
  if (unit === 'month') return monthFormat.format(start);
  const day = dayFormat.format(start);
  return unit === 'week' ? `Week of ${day}` : day;
}

/** Bars over time. `date`s must be unique and in order. */
export function TimeSeriesChart({
  rows,
  unit,
  label,
  format = (value) => value.toLocaleString('en-US'),
  height = 240,
}: {
  rows: ReadonlyArray<{ date: string; value: number }>;
  unit: Unit;
  /** What's counted, e.g. "Views". */
  label: string;
  format?: (value: number) => string;
  height?: number;
}) {
  const definition = useMemo(
    () =>
      defineChart(
        ({ width }) => {
          // Label as many bars as fit, always including the latest.
          const every = Math.max(1, Math.ceil(rows.length / (width / 80)));
          return {
            marks: [
              barY(rows, {
                x: 'date',
                y: 'value',
                key: 'date',
                fill: BRAND,
                radius: { end: 3 },
                maxThickness: 48,
              }),
            ],
            scales: {
              x: {
                scale: () => scaleBand<string>().padding(0.25),
                axis: {
                  ticks: {
                    values: rows
                      .filter((_, i) => (rows.length - 1 - i) % every === 0)
                      .map((row) => row.date),
                    format: (date: string) =>
                      formatPeriod(date, unit === 'month' ? 'month' : 'day'),
                  },
                },
              },
              y: {
                // Never an axis of fractions, or none at all, for small counts.
                scale: scaleLinear().domain([
                  0,
                  Math.max(4, ...rows.map((row) => row.value)),
                ]),
                nice: true,
                grid: true,
                axis: { ticks: { count: 4, format } },
              },
            },
          };
        },
        {
          tooltip: {
            use: tooltip,
            format: ({ datum }) =>
              `${formatPeriod(datum.date, unit)}: ${format(datum.value)} ${label.toLowerCase()}`,
          },
        },
      ),
    [rows, unit, label, format],
  );
  return (
    <Chart
      definition={definition}
      height={height}
      initialWidth={INITIAL_WIDTH}
      className={CHART_CLASS}
      ariaLabel={`${label} per ${unit}`}
    />
  );
}

/** Ticks at round times: every 30 seconds, 5 minutes, half hour, and so on. */
function timeTicks(lengthSeconds: number, width: number): number[] {
  const wanted = Math.max(2, width / 110);
  const step =
    [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].find(
      (seconds) => lengthSeconds / seconds <= wanted,
    ) ?? 14_400;
  return Array.from(
    { length: Math.floor(lengthSeconds / step) + 1 },
    (_, i) => i * step,
  );
}

const formatSeconds = (seconds: number) => formatTime(seconds * 1000);
const formatPart = (part: TimelinePart) =>
  `${formatSeconds(part.startSeconds)}–${formatSeconds(part.endSeconds)}`;

const timelineAxis = (length: number, width: number) => ({
  scale: scaleLinear().domain([0, length]),
  grid: false,
  axis: {
    ticks: { values: timeTicks(length, width), format: formatSeconds },
  },
});

// Besides the one for nothing at all.
const SHADES = 8;

/** A video's timeline, coloured by how much each part was played or found. */
export function HeatStrip({
  parts,
  label,
  describe,
}: {
  parts: readonly TimelinePart[];
  label: string;
  /** The tooltip for a part's value, e.g. "12 viewers". */
  describe: (value: number) => string;
}) {
  const definition = useMemo(() => {
    const length = parts.at(-1)?.endSeconds ?? 1;
    const peak = Math.max(...parts.map((part) => part.value)) || 1;
    return defineChart(
      ({ width }) => ({
        // A mark has one fill, so each shade gets its own.
        marks: Array.from({ length: SHADES + 1 }, (_, shade) =>
          rect(
            parts.filter(
              (part) => Math.ceil((part.value / peak) * SHADES) === shade,
            ),
            {
              id: `shade-${shade}`,
              x1: 'startSeconds',
              x2: 'endSeconds',
              y1: () => 0,
              y2: () => 1,
              key: 'startSeconds',
              inset: 0,
              fill: `color-mix(in oklab, ${BRAND} ${(shade / SHADES) * 100}%, var(--dashboard-accent-soft))`,
            },
          ),
        ),
        scales: {
          x: timelineAxis(length, width),
          y: { scale: scaleLinear().domain([0, 1]), grid: false, axis: false },
        },
      }),
      {
        // The strip is one row, so only where you are along it matters.
        maxFocusDistance: Number.POSITIVE_INFINITY,
        tooltip: {
          use: tooltip,
          format: ({ datum }) =>
            `${formatPart(datum)}: ${describe(datum.value)}`,
        },
      },
    );
  }, [parts, describe]);
  return (
    <div>
      <Chart
        definition={definition}
        height={76}
        initialWidth={INITIAL_WIDTH}
        className={CHART_CLASS}
        ariaLabel={label}
      />
      <div
        aria-hidden
        className="text-secondary mt-1 flex items-center justify-end gap-2 text-xs"
      >
        Less
        <span className="from-dashboard-accent-soft to-brand h-2 w-20 rounded-full bg-linear-to-r" />
        More
      </div>
    </div>
  );
}

/** The share of viewers watching at each point of a video. */
export function RetentionChart({ parts }: { parts: readonly TimelinePart[] }) {
  const definition = useMemo(() => {
    const length = parts.at(-1)?.endSeconds ?? 1;
    const percent = (value: number) => `${Math.round(value * 100)}%`;
    return defineChart(
      ({ width }) => ({
        marks: [
          areaY(parts, {
            x: 'startSeconds',
            y1: 0,
            y2: 'value',
            fill: BRAND,
            fillOpacity: 0.15,
          }),
          lineY(parts, { x: 'startSeconds', y: 'value', stroke: BRAND }),
        ],
        scales: {
          x: timelineAxis(length, width),
          y: {
            scale: scaleLinear().domain([0, 1]),
            grid: true,
            axis: { ticks: { count: 4, format: percent } },
          },
        },
      }),
      {
        maxFocusDistance: Number.POSITIVE_INFINITY,
        tooltip: {
          use: tooltip,
          format: ({ datum }) =>
            `${formatPart(datum)}: ${percent(datum.value)} watching`,
        },
      },
    );
  }, [parts]);
  return (
    <Chart
      definition={definition}
      height={220}
      initialWidth={INITIAL_WIDTH}
      className={CHART_CLASS}
      ariaLabel="Share of viewers watching at each point of the video"
    />
  );
}

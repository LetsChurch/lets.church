import { Popover } from '@base-ui/react/popover';
import {
  IconArrowDownRight,
  IconArrowUpRight,
  IconInfoCircle,
} from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useMemo, useState } from 'react';

import { SegmentedToggle } from '@/components/analytics/segmented-toggle';
import {
  DashboardPanel,
  DashboardSection,
} from '@/components/dashboard/dashboard-ui';
import { Table, Text } from '@/components/ui';
import type { RouterOutputs } from '@/trpc/types';
import {
  ANALYTICS_RANGE_LABELS,
  ANALYTICS_RANGES,
  type AnalyticsRange,
  formatWatchTime,
  MIN_TERM_SEARCHERS,
  percentChange,
  type TimelinePart,
} from '@/util/analytics';
import { cn } from '@/util/cn';
import { formatTime } from '@/util/format';
import type { TrafficSource } from '@/util/traffic-source';

import { formatPeriod, TimeSeriesChart } from './charts';

type Analytics = RouterOutputs['dashboard']['analytics'];
type Shared = Pick<
  Analytics['getUpload'],
  'unit' | 'totals' | 'series' | 'traffic' | 'downloads' | 'search'
>;

const number = (value: number) => value.toLocaleString('en-US');

export function RangePicker({
  value,
  onChange,
}: {
  value: AnalyticsRange;
  onChange: (range: AnalyticsRange) => void;
}) {
  return (
    <SegmentedToggle
      label="Time period"
      value={value}
      onChange={onChange}
      options={ANALYTICS_RANGES.map((range) => ({
        value: range,
        label: ANALYTICS_RANGE_LABELS[range],
      }))}
    />
  );
}

export function Stat({
  label,
  value,
  change,
  note,
  info,
}: {
  label: string;
  /** Explains the figure in a tooltip beside the label. */
  info?: ReactNode;
  value: ReactNode;
  /** Percentage change from the period before; null to leave it out. */
  change?: number | null;
  note?: ReactNode;
}) {
  return (
    <DashboardPanel>
      <dt className="text-secondary flex items-center gap-1 text-sm">
        {label}
        {info ? <InfoPopover label={label}>{info}</InfoPopover> : null}
      </dt>
      <dd className="text-dashboard-ink mt-1 text-2xl font-semibold tabular-nums">
        {value}
      </dd>
      {change != null ? (
        <dd
          className={cn(
            'mt-1 flex items-center gap-1 text-xs',
            change > 0
              ? 'text-green-700 dark:text-green-400'
              : change < 0
                ? 'text-red-700 dark:text-red-400'
                : 'text-secondary',
          )}
        >
          {change > 0 ? (
            <IconArrowUpRight size={14} aria-hidden />
          ) : change < 0 ? (
            <IconArrowDownRight size={14} aria-hidden />
          ) : null}
          {change > 0 ? '+' : ''}
          {number(change)}% from the period before
        </dd>
      ) : null}
      {note ? <dd className="text-secondary mt-1 text-xs">{note}</dd> : null}
    </DashboardPanel>
  );
}

/**
 * An (i) that explains the thing beside it. A popover rather than a tooltip,
 * so a tap opens it on a phone and screen readers announce what it says.
 */
function InfoPopover({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        delay={0}
        aria-label={`About ${label.toLowerCase()}`}
        className="text-secondary hover:bg-dashboard-rule/60 -my-1 flex size-5 shrink-0 items-center justify-center rounded-full opacity-70 transition-colors hover:opacity-100"
      >
        <IconInfoCircle size={14} aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={8}
          className="z-50"
        >
          <Popover.Popup className="border-fancy-pants dark:text-primary max-w-60 rounded-lg bg-white px-2 py-1.5 text-xs leading-snug shadow-lg outline-none dark:bg-zinc-900">
            <Popover.Description>{children}</Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A section title with an (i) explaining it. */
export function InfoTitle({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {title}
      <InfoPopover label={title}>{children}</InfoPopover>
    </span>
  );
}

export function StatGrid({ children }: { children: ReactNode }) {
  return (
    <dl className="mb-8 grid grid-cols-2 gap-4 lg:grid-cols-4">{children}</dl>
  );
}

/** Views, watch time, average, and downloads: the top of every page. */
export function PlayStats({ data }: { data: Shared }) {
  const { current, previous } = data.totals;
  const average = (t: { plays: number; watchSeconds: number }) =>
    t.plays ? t.watchSeconds / t.plays : 0;
  const { podcast, audio, video } = data.downloads;
  return (
    <>
      <Stat
        label="Views"
        info="A view is someone playing at least 10 seconds of a video, counted once per person per day."
        value={number(current.plays)}
        change={percentChange(current.plays, previous?.plays ?? null)}
        note={
          current.embedPlays
            ? `${number(current.embedPlays)} on other websites`
            : undefined
        }
      />
      <Stat
        label="Watch time"
        value={formatWatchTime(current.watchSeconds)}
        change={percentChange(
          current.watchSeconds,
          previous?.watchSeconds ?? null,
        )}
      />
      <Stat
        label="Average watch time"
        value={formatWatchTime(average(current))}
        change={percentChange(
          average(current),
          previous ? average(previous) : null,
        )}
      />
      <Stat
        label="Podcast and downloads"
        value={number(podcast + audio + video)}
        note={`${number(podcast)} podcast, ${number(audio)} audio, ${number(video)} video`}
      />
    </>
  );
}

export function PlaysOverTime({ data }: { data: Shared }) {
  const [metric, setMetric] = useState<'views' | 'watchTime'>('views');
  // Hours would round a small channel's days to nothing.
  const mostWatched = Math.max(0, ...data.series.map((p) => p.watchSeconds));
  const secondsPerUnit = mostWatched < 10 * 3600 ? 60 : 3600;
  const rows = useMemo(
    () =>
      data.series.map(({ date, plays, watchSeconds }) => ({
        date,
        value:
          metric === 'views'
            ? plays
            : Math.round((watchSeconds / secondsPerUnit) * 10) / 10,
      })),
    [data.series, metric, secondsPerUnit],
  );
  const label =
    metric === 'views'
      ? 'Views'
      : secondsPerUnit === 60
        ? 'Minutes watched'
        : 'Hours watched';
  return (
    <DashboardSection
      title="Over time"
      action={
        <SegmentedToggle
          label="Show"
          value={metric}
          onChange={setMetric}
          options={[
            { value: 'views', label: 'Views' },
            { value: 'watchTime', label: 'Watch time' },
          ]}
        />
      }
    >
      <DashboardPanel>
        {data.series.some(({ plays }) => plays > 0) ? (
          <>
            <TimeSeriesChart rows={rows} unit={data.unit} label={label} />
            <details className="mt-3 text-sm">
              <summary className="text-secondary cursor-pointer">
                Show as a table
              </summary>
              <Table className="mt-2">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th className="capitalize">{data.unit}</Table.Th>
                    <Table.Th>{label}</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {rows.toReversed().map((row) => (
                    <Table.Tr key={row.date}>
                      <Table.Td>{formatPeriod(row.date, data.unit)}</Table.Td>
                      <Table.Td>{number(row.value)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </details>
          </>
        ) : (
          <Empty>No views in this period.</Empty>
        )}
      </DashboardPanel>
    </DashboardSection>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <Text c="dimmed" size="sm">
      {children}
    </Text>
  );
}

/** A ranked list with a bar behind each row showing its share of the top one. */
export function RankedList({
  rows,
  empty,
}: {
  rows: ReadonlyArray<{
    key: string;
    label: ReactNode;
    value: number;
    detail?: string;
  }>;
  empty: ReactNode;
}) {
  if (rows.length === 0) return <Empty>{empty}</Empty>;
  const top = Math.max(...rows.map((row) => row.value));
  return (
    <ol className="flex flex-col gap-1.5">
      {rows.map((row) => (
        <li
          key={row.key}
          className="relative flex items-center justify-between gap-4 overflow-hidden rounded-md px-2.5 py-1.5 text-sm"
        >
          <span
            aria-hidden
            className="bg-dashboard-accent-soft absolute inset-y-0 left-0 rounded-md"
            style={{ width: `${(row.value / top) * 100}%` }}
          />
          <span className="text-dashboard-ink relative min-w-0 truncate">
            {row.label}
          </span>
          <span className="text-dashboard-ink relative shrink-0 tabular-nums">
            {number(row.value)}
            {row.detail ? (
              <span className="text-secondary"> · {row.detail}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

const SOURCE_LABELS: Record<TrafficSource, string> = {
  SEARCH: "Let's Church search",
  LETS_CHURCH: "Elsewhere on Let's Church",
  EMBED: 'Embedded on other websites',
  SEARCH_ENGINE: 'Search engines',
  SOCIAL: 'Social media',
  EXTERNAL: 'Links on other websites',
  DIRECT: 'Direct, apps, or email',
};

export function TrafficSection({ data }: { data: Shared }) {
  const { sources, hosts } = data.traffic;
  const { timestampPlays } = data.totals.current;
  return (
    <DashboardSection title="Where viewers came from">
      <div className="grid gap-4 md:grid-cols-2">
        <DashboardPanel>
          <RankedList
            rows={sources.map(({ source, plays }) => ({
              key: source,
              label: SOURCE_LABELS[source],
              value: plays,
            }))}
            empty="Nothing recorded in this period yet."
          />
          {timestampPlays > 0 ? (
            <Text size="sm" c="dimmed" className="mt-3">
              {number(timestampPlays)} {timestampPlays === 1 ? 'view' : 'views'}{' '}
              started from a link to a moment in the video.
            </Text>
          ) : null}
        </DashboardPanel>
        <DashboardPanel>
          <h3 className="text-dashboard-ink mb-2 text-sm font-semibold">
            Top websites
          </h3>
          <RankedList
            rows={hosts.map(({ host, plays }) => ({
              key: host,
              label: host,
              value: plays,
            }))}
            empty="No views from other websites in this period."
          />
        </DashboardPanel>
      </div>
    </DashboardSection>
  );
}

export function SearchSummary({ search }: { search: Shared['search'] }) {
  return (
    <Text size="sm">
      Shown in search results {number(search.results)}{' '}
      {search.results === 1 ? 'time' : 'times'} and cited{' '}
      {number(search.answers)} {search.answers === 1 ? 'time' : 'times'} in AI
      answers, leading to {number(search.plays)}{' '}
      {search.plays === 1 ? 'view' : 'views'}.
    </Text>
  );
}

export function SearchTerms({
  terms: { shown, hidden },
}: {
  terms: Analytics['getChannel']['terms'];
}) {
  return (
    <>
      <RankedList
        rows={shown.map(({ term, searches }) => ({
          key: term,
          label: term,
          value: searches,
        }))}
        empty={`No search term has been used by ${MIN_TERM_SEARCHERS} or more people yet.`}
      />
      {hidden > 0 ? (
        <Text size="xs" c="dimmed" className="mt-3">
          {number(hidden)} other {hidden === 1 ? 'search' : 'searches'} used by
          fewer than {MIN_TERM_SEARCHERS} people {hidden === 1 ? 'is' : 'are'}{' '}
          not shown, to protect their privacy.
        </Text>
      ) : null}
    </>
  );
}

export function TopUploads({
  uploads,
  showChannel = false,
}: {
  uploads: Analytics['getChannel']['topUploads'];
  showChannel?: boolean;
}) {
  return (
    <DashboardSection title="Top videos">
      <DashboardPanel>
        <RankedList
          rows={uploads.map((upload) => ({
            key: upload.id,
            label: (
              <>
                <Link
                  to="/dashboard/channels/$channelId/uploads/$uploadId/analytics"
                  params={{
                    channelId: upload.channelId,
                    uploadId: upload.id,
                  }}
                  className="underline-offset-4 hover:underline"
                >
                  {upload.title ?? 'Untitled'}
                </Link>
                {showChannel ? (
                  <span className="text-secondary"> {upload.channelName}</span>
                ) : null}
              </>
            ),
            value: upload.plays,
            detail: formatWatchTime(upload.watchSeconds),
          }))}
          empty="No views in this period."
        />
      </DashboardPanel>
    </DashboardSection>
  );
}

/** Moments in a video, linked to so they can be played. */
export function Moments({
  mediaId,
  moments,
  describe,
}: {
  mediaId: string;
  moments: ReadonlyArray<TimelinePart & { text: string | null }>;
  describe: (value: number) => string;
}) {
  return (
    <ul className="mt-3 flex flex-col gap-2 text-sm">
      {moments.map((moment) => (
        <li key={moment.startSeconds} className="flex items-baseline gap-3">
          <Link
            to="/media/$mediaId"
            params={{ mediaId }}
            hash={`t=${moment.startSeconds}`}
            className="text-brand min-w-10 shrink-0 tabular-nums underline-offset-4 hover:underline"
          >
            {formatTime(moment.startSeconds * 1000)}
          </Link>
          <span className="text-dashboard-ink min-w-0">
            {moment.text ?? 'No transcript here'}{' '}
            <span className="text-secondary">({describe(moment.value)})</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';

import { TimeSeriesChart } from '@/components/analytics/charts';
import {
  Empty,
  PlaysOverTime,
  PlayStats,
  RangePicker,
  RankedList,
  SearchSummary,
  Stat,
  StatGrid,
  TopUploads,
  TrafficSection,
} from '@/components/analytics/sections';
import { SegmentedToggle } from '@/components/analytics/segmented-toggle';
import {
  DashboardPageHeader,
  DashboardPanel,
  DashboardSection,
} from '@/components/dashboard/dashboard-ui';
import { Loader } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import type { RouterOutputs } from '@/trpc/types';
import {
  ANALYTICS_RANGES,
  formatWatchTime,
  percentChange,
} from '@/util/analytics';

export const Route = createFileRoute('/_main/dashboard/admin_/analytics')({
  component: SiteAnalyticsPage,
  validateSearch: z.object({
    range: z.enum(ANALYTICS_RANGES).optional().catch(undefined),
  }),
  beforeLoad: async ({ context }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (!hasSession) throw redirect({ to: '/auth/login' });

    const currentUser = await context.queryClient.fetchQuery(
      context.trpc.common.getCurrentUser.queryOptions(),
    );
    if (currentUser.role !== 'ADMIN') throw redirect({ to: '/dashboard' });
  },
  loaderDeps: ({ search }) => ({ range: search.range }),
  loader: async ({ context: { queryClient, trpc }, deps }) => {
    await Promise.all([
      queryClient.ensureQueryData(
        trpc.dashboard.analytics.getSite.queryOptions({ range: deps.range }),
      ),
      // Never throws: if growth fails, the rest of the page still shows.
      queryClient.prefetchQuery(
        trpc.dashboard.analytics.getSiteGrowth.queryOptions({
          range: deps.range,
        }),
      ),
    ]);
    return {
      backNavigation: { label: 'Admin', to: '/dashboard/admin' },
    };
  },
});

const number = (value: number) => value.toLocaleString('en-US');

function SiteAnalyticsPage() {
  const { range } = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();
  const { data } = useQuery({
    ...trpc.dashboard.analytics.getSite.queryOptions({ range }),
    placeholderData: keepPreviousData,
  });
  const { data: growth } = useQuery({
    ...trpc.dashboard.analytics.getSiteGrowth.queryOptions({ range }),
    placeholderData: keepPreviousData,
  });
  if (!data) return <Loader />;
  const { plays } = data.totals.current;
  const { pageOpens, signedInPlays, channels } = data.audience;
  const share = (part: number, whole: number) =>
    whole ? `${((part / whole) * 100).toFixed(1)}%` : '0%';

  return (
    <div>
      <DashboardPageHeader
        eyebrow="Admin"
        title="Analytics"
        actions={
          <RangePicker
            value={range ?? '90d'}
            onChange={(next) =>
              navigate({ search: { range: next }, replace: true })
            }
          />
        }
      />
      <StatGrid>
        <PlayStats data={data} />
        <Stat
          label="Video page opens"
          value={number(pageOpens)}
          note={`${share(plays, pageOpens)} became views. Includes crawlers.`}
        />
        <Stat
          label="Signed-in views"
          value={number(signedInPlays)}
          note={`${share(signedInPlays, plays)} of views`}
        />
        <Stat label="Channels viewed" value={number(channels)} />
        <Stat label="Searches" value={number(data.searches.total)} />
      </StatGrid>
      <PlaysOverTime data={data} />
      {growth ? (
        <>
          <GrowthSection data={growth} />
          <LibrarySection library={growth.library} />
        </>
      ) : null}
      <DashboardSection title="Top channels">
        <DashboardPanel>
          <RankedList
            rows={data.topChannels.map((channel) => ({
              key: channel.id,
              label: (
                <Link
                  to="/dashboard/channels/$channelId/analytics"
                  params={{ channelId: channel.id }}
                  className="underline-offset-4 hover:underline"
                >
                  {channel.name}
                </Link>
              ),
              value: channel.plays,
              detail: formatWatchTime(channel.watchSeconds),
            }))}
            empty="No views in this period."
          />
        </DashboardPanel>
      </DashboardSection>
      <TopUploads uploads={data.topUploads} showChannel />
      <TrafficSection data={data} />
      <DashboardSection
        title="Search"
        action={
          <Link
            to="/dashboard/admin/searches"
            className="text-brand text-sm underline-offset-4 hover:underline"
          >
            Search log
          </Link>
        }
      >
        <div className="grid gap-4 md:grid-cols-2">
          <DashboardPanel className="md:col-span-2">
            <SearchSummary search={data.search} />
          </DashboardPanel>
          <DashboardPanel>
            <h3 className="text-dashboard-ink mb-2 text-sm font-semibold">
              Most searched
            </h3>
            <RankedList
              rows={data.searches.popular.map(({ term, searches }) => ({
                key: term,
                label: term,
                value: searches,
              }))}
              empty="No searches in this period."
            />
          </DashboardPanel>
          <DashboardPanel>
            <h3 className="text-dashboard-ink mb-2 text-sm font-semibold">
              Searches with no keyword matches
            </h3>
            <RankedList
              rows={data.searches.unmatched.map(({ term, searches }) => ({
                key: term,
                label: term,
                value: searches,
              }))}
              empty="None in this period."
            />
          </DashboardPanel>
        </div>
      </DashboardSection>
    </div>
  );
}

type Growth = RouterOutputs['dashboard']['analytics']['getSiteGrowth'];

const GROWTH_METRICS = [
  { value: 'accounts', label: 'New accounts' },
  { value: 'uploadsFinalized', label: 'Uploads' },
  { value: 'transcoded', label: 'Transcodes' },
  { value: 'transcribed', label: 'Transcriptions' },
] as const;
type GrowthMetric = (typeof GROWTH_METRICS)[number]['value'];

function GrowthSection({ data }: { data: Growth }) {
  const [metric, setMetric] = useState<GrowthMetric>('accounts');
  const { current, previous } = data.growth;
  const label =
    GROWTH_METRICS.find((m) => m.value === metric)?.label ?? 'Count';
  const rows = data.series.map((point) => ({
    date: point.date,
    value: point[metric],
  }));
  return (
    <DashboardSection
      title="Growth and processing"
      action={
        <SegmentedToggle
          label="Show"
          value={metric}
          onChange={setMetric}
          options={GROWTH_METRICS}
        />
      }
    >
      <StatGrid>
        <Stat
          label="New accounts"
          value={number(current.accounts)}
          change={percentChange(current.accounts, previous?.accounts ?? null)}
        />
        <Stat
          label="Uploads"
          info="Uploads whose file finished uploading, from the dashboard, imports, or the API."
          value={number(current.uploadsFinalized)}
          change={percentChange(
            current.uploadsFinalized,
            previous?.uploadsFinalized ?? null,
          )}
        />
        <Stat
          label="Transcodes"
          info="Uploads whose latest transcode finished in this period. Re-transcoding moves an upload to the day it was redone, so this counts processing work rather than new uploads."
          value={number(current.transcoded)}
          change={percentChange(
            current.transcoded,
            previous?.transcoded ?? null,
          )}
        />
        <Stat
          label="Transcriptions"
          info="Uploads whose latest transcription finished in this period. Re-transcribing moves an upload to the day it was redone, so this counts processing work rather than new uploads."
          value={number(current.transcribed)}
          change={percentChange(
            current.transcribed,
            previous?.transcribed ?? null,
          )}
        />
      </StatGrid>
      <DashboardPanel>
        {rows.some(({ value }) => value > 0) ? (
          <TimeSeriesChart rows={rows} unit={data.unit} label={label} />
        ) : (
          <Empty>None in this period.</Empty>
        )}
      </DashboardPanel>
    </DashboardSection>
  );
}

/** Decimal units, as storage providers bill them. */
function storageSize(bytes: number) {
  const [unit, size] =
    bytes >= 1e12 ? ['TB', 1e12] : bytes >= 1e9 ? ['GB', 1e9] : ['MB', 1e6];
  return `${(bytes / size).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${unit}`;
}

function LibrarySection({ library }: { library: Growth['library'] }) {
  const storage = library.originalBytes + library.processedBytes;
  return (
    <DashboardSection title="All time">
      <StatGrid>
        <Stat label="Accounts" value={number(library.accounts)} />
        <Stat
          label="Channels"
          value={number(library.channels)}
          note={`${number(library.publicChannels)} public`}
        />
        <Stat
          label="Processed uploads"
          info="Transcoded and transcribed."
          value={number(library.processedUploads)}
          note={`${number(library.publicUploads)} public`}
        />
        <Stat
          label="Public media"
          info="The length of every processed upload that is public on a public channel."
          value={formatWatchTime(library.publicSeconds)}
        />
        <Stat
          label="Storage"
          value={storageSize(storage)}
          note={
            <>
              {storageSize(library.originalBytes)} originals,{' '}
              {storageSize(library.processedBytes)} processed
              {library.unmeasuredUploads > 0
                ? `, ${number(library.unmeasuredUploads)} uploads not yet measured`
                : ''}
            </>
          }
        />
      </StatGrid>
    </DashboardSection>
  );
}

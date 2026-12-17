import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import { z } from 'zod';

import {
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
import {
  DashboardPageHeader,
  DashboardPanel,
  DashboardSection,
} from '@/components/dashboard/dashboard-ui';
import { Loader } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import { ANALYTICS_RANGES, formatWatchTime } from '@/util/analytics';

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
    await queryClient.ensureQueryData(
      trpc.dashboard.analytics.getSite.queryOptions({ range: deps.range }),
    );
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

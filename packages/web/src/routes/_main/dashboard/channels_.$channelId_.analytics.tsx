import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';

import {
  PlaysOverTime,
  PlayStats,
  RangePicker,
  SearchSummary,
  SearchTerms,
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
import { ANALYTICS_RANGES } from '@/util/analytics';

export const Route = createFileRoute(
  '/_main/dashboard/channels_/$channelId_/analytics',
)({
  component: ChannelAnalyticsPage,
  validateSearch: z.object({
    range: z.enum(ANALYTICS_RANGES).optional().catch(undefined),
  }),
  beforeLoad: async ({ context }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (!hasSession) throw redirect({ to: '/auth/login' });
  },
  loaderDeps: ({ search }) => ({ range: search.range }),
  loader: async ({ context: { queryClient, trpc }, params, deps }) => {
    await queryClient.ensureQueryData(
      trpc.dashboard.analytics.getChannel.queryOptions({
        channelId: params.channelId,
        range: deps.range,
      }),
    );
    return {
      backNavigation: {
        label: 'Channel',
        to: `/dashboard/channels/${params.channelId}`,
      },
    };
  },
});

function ChannelAnalyticsPage() {
  const { channelId } = Route.useParams();
  const { range } = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();
  const { data } = useQuery({
    ...trpc.dashboard.analytics.getChannel.queryOptions({ channelId, range }),
    placeholderData: keepPreviousData,
  });
  if (!data) return <Loader />;
  const { gained, lost, total } = data.subscribers;

  return (
    <div>
      <DashboardPageHeader
        eyebrow={data.channelName}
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
          label="Subscribers"
          value={total.toLocaleString('en-US')}
          note={`${gained.toLocaleString('en-US')} gained, ${lost.toLocaleString('en-US')} lost`}
        />
      </StatGrid>
      <PlaysOverTime data={data} />
      <TopUploads uploads={data.topUploads} />
      <TrafficSection data={data} />
      <DashboardSection title="Search">
        <DashboardPanel className="flex flex-col gap-4">
          <SearchSummary search={data.search} />
          <div>
            <SearchTerms terms={data.terms} />
          </div>
        </DashboardPanel>
      </DashboardSection>
    </div>
  );
}

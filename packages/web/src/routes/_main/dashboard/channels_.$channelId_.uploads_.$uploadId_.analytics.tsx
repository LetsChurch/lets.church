import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';

import { HeatStrip, RetentionChart } from '@/components/analytics/charts';
import {
  Empty,
  InfoTitle,
  Moments,
  PlaysOverTime,
  PlayStats,
  RangePicker,
  SearchSummary,
  SearchTerms,
  StatGrid,
  TrafficSection,
} from '@/components/analytics/sections';
import {
  DashboardPageHeader,
  DashboardPanel,
  DashboardSection,
} from '@/components/dashboard/dashboard-ui';
import { Loader } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import {
  ANALYTICS_RANGES,
  MIN_HEATMAP_PLAYS,
  MIN_RETENTION_PLAYS,
} from '@/util/analytics';

export const Route = createFileRoute(
  '/_main/dashboard/channels_/$channelId_/uploads_/$uploadId_/analytics',
)({
  component: UploadAnalyticsPage,
  validateSearch: z.object({
    range: z.enum(ANALYTICS_RANGES).optional().catch(undefined),
  }),
  beforeLoad: async ({ context }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (!hasSession) throw redirect({ to: '/auth/login' });
  },
  loaderDeps: ({ search }) => ({ range: search.range ?? ('all' as const) }),
  loader: async ({ context: { queryClient, trpc }, params, deps }) => {
    await queryClient.ensureQueryData(
      trpc.dashboard.analytics.getUpload.queryOptions({
        ...params,
        range: deps.range,
      }),
    );
    return {
      backNavigation: {
        label: 'Channel analytics',
        to: `/dashboard/channels/${params.channelId}/analytics`,
      },
    };
  },
});

const describeViewers = (value: number) => {
  // An average over the part's seconds, so it's rarely whole.
  const rounded = Math.round(value);
  return `${rounded} ${rounded === 1 ? 'viewer' : 'viewers'}`;
};
const describeSearches = (value: number) =>
  `found ${value} ${value === 1 ? 'time' : 'times'}`;

function UploadAnalyticsPage() {
  const params = Route.useParams();
  // One video rarely gets enough views in a few months to say much, so this
  // starts from all of them.
  const { range = 'all' } = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();
  const { data } = useQuery({
    ...trpc.dashboard.analytics.getUpload.queryOptions({ ...params, range }),
    placeholderData: keepPreviousData,
  });
  if (!data) return <Loader />;

  return (
    <div>
      <DashboardPageHeader
        eyebrow="Analytics"
        title={data.title ?? 'Untitled'}
        actions={
          <RangePicker
            value={range}
            onChange={(next) =>
              navigate({ search: { range: next }, replace: true })
            }
          />
        }
      />
      <StatGrid>
        <PlayStats data={data} />
      </StatGrid>

      <DashboardSection
        title={
          <InfoTitle title="Most played parts">
            How many people played each part of the video.
          </InfoTitle>
        }
      >
        <DashboardPanel>
          {data.played ? (
            <>
              <HeatStrip
                parts={data.played}
                label="How many people played each part of the video"
                describe={describeViewers}
              />
              {data.playedMoments.length > 0 ? (
                <>
                  <h3 className="text-dashboard-ink mt-3 text-sm font-semibold">
                    Where more people start watching
                  </h3>
                  <Moments
                    mediaId={data.publicId}
                    moments={data.playedMoments}
                    describe={describeViewers}
                  />
                </>
              ) : null}
            </>
          ) : (
            <Empty>
              Shown once the video has {MIN_HEATMAP_PLAYS} views in this period.
            </Empty>
          )}
        </DashboardPanel>
      </DashboardSection>

      <DashboardSection title="How long people watch">
        <DashboardPanel>
          {data.retention ? (
            <RetentionChart parts={data.retention} />
          ) : (
            <Empty>
              Shown once the video has {MIN_RETENTION_PLAYS} views in this
              period.
            </Empty>
          )}
        </DashboardPanel>
      </DashboardSection>

      <DashboardSection
        title={
          <InfoTitle title="Found in search">
            Which parts of the video matched what people searched for on
            Let&apos;s Church.
          </InfoTitle>
        }
      >
        <DashboardPanel className="flex flex-col gap-4">
          <SearchSummary search={data.search} />
          {data.searched ? (
            <div>
              <HeatStrip
                parts={data.searched}
                label="How often each part of the video was found in searches"
                describe={describeSearches}
              />
              <h3 className="text-dashboard-ink mt-3 text-sm font-semibold">
                Found most often
              </h3>
              <Moments
                mediaId={data.publicId}
                moments={data.searchedMoments}
                describe={describeSearches}
              />
            </div>
          ) : (
            <Empty>No part of the video was found in this period.</Empty>
          )}
          <div>
            <h3 className="text-dashboard-ink mb-2 text-sm font-semibold">
              Search terms
            </h3>
            <SearchTerms terms={data.terms} />
          </div>
        </DashboardPanel>
      </DashboardSection>

      <PlaysOverTime data={data} />
      <TrafficSection data={data} />
    </div>
  );
}

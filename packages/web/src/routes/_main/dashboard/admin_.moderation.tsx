import {
  IconCheck,
  IconExternalLink,
  IconEyeOff,
  IconFlag,
  IconRefresh,
  IconRotate,
} from '@tabler/icons-react';
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useState } from 'react';

import {
  ActionIcon,
  Badge,
  Button,
  type LcColor,
  Pagination,
  Tabs,
  Text,
  Textarea,
  Title,
  Tooltip,
} from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import { useTRPC } from '@/trpc/react';
import type { AppRouter } from '@/trpc/types';
import { formatDate } from '@/util/format';

type Status = 'PENDING' | 'DISMISSED' | 'ACTIONED' | 'CLEAR';
const STATUSES: ReadonlyArray<{ value: Status; label: string }> = [
  { value: 'PENDING', label: 'Needs review' },
  { value: 'ACTIONED', label: 'Confirmed' },
  { value: 'DISMISSED', label: 'Dismissed' },
  { value: 'CLEAR', label: 'Clear' },
];

function isStatus(value: unknown): value is Status {
  return STATUSES.some((s) => s.value === value);
}

export const Route = createFileRoute('/_main/dashboard/admin_/moderation')({
  component: ModerationPage,
  validateSearch: (
    search: Record<string, unknown>,
  ): { status?: Status; page?: number } => {
    const page = Number(search.page);
    return {
      status: isStatus(search.status) ? search.status : undefined,
      page: Number.isInteger(page) && page > 1 ? page : undefined,
    };
  },
  beforeLoad: async ({ context }) => {
    const hasSession = await context.queryClient.fetchQuery(
      context.trpc.common.hasValidSession.queryOptions(),
    );
    if (!hasSession) {
      throw redirect({ to: '/auth/login' });
    }
    const currentUser = await context.queryClient.fetchQuery(
      context.trpc.common.getCurrentUser.queryOptions(),
    );
    if (currentUser.role !== 'ADMIN') {
      throw redirect({ to: '/dashboard' });
    }
  },
  loaderDeps: ({ search }) => ({
    status: search.status ?? 'PENDING',
    page: search.page ?? 1,
  }),
  loader: async ({ context: { queryClient, trpc }, deps }) => {
    await queryClient.ensureQueryData(
      trpc.dashboard.admin.moderation.list.queryOptions(deps),
    );
    return {
      backNavigation: { label: 'Admin', to: '/dashboard/admin' },
    };
  },
});

type Item =
  inferRouterOutputs<AppRouter>['dashboard']['admin']['moderation']['list']['items'][number];

const DECISION_COLORS: Record<string, LcColor> = {
  allow: 'green',
  review: 'orange',
  reject: 'red',
};

function DecisionBadge({ decision }: { decision: string | null }) {
  if (!decision) return null;
  return (
    <Badge color={DECISION_COLORS[decision] ?? 'gray'} size="sm">
      {decision}
    </Badge>
  );
}

function percent(p: number) {
  return `${Math.round(p * 100)}%`;
}

function ModerationPage() {
  const trpc = useTRPC();
  const navigate = Route.useNavigate();
  const { status = 'PENDING', page = 1 } = Route.useSearch();
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.list.queryOptions({ status, page }),
    // Luna's opinion lands minutes to hours after the screen (Flex).
    refetchInterval: 30_000,
  });

  // Resolving the last item on the last page shrinks the list under the
  // current page; move back to the last page that has items.
  useEffect(() => {
    if (page > data.totalPages) {
      void navigate({
        search: { status, page: data.totalPages },
        replace: true,
      });
    }
  }, [page, data.totalPages, status, navigate]);

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Title order={1}>Moderation</Title>
        <Text c="dimmed">
          Every transcribed upload is screened against the Terms and the
          Statement of Theology. Flagged uploads wait here with a second opinion
          from an LLM. Nothing is hidden until an admin acts.
        </Text>
      </div>

      <Tabs
        value={status}
        onChange={(value) =>
          navigate({
            search: { status: isStatus(value) ? value : 'PENDING', page: 1 },
          })
        }
      >
        <Tabs.List>
          {STATUSES.map((s) => (
            <Tabs.Tab
              key={s.value}
              value={s.value}
              rightSection={
                <Badge
                  size="sm"
                  color={
                    s.value === 'PENDING' && data.counts.PENDING > 0
                      ? 'orange'
                      : 'gray'
                  }
                >
                  {data.counts[s.value]}
                </Badge>
              }
            >
              {s.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs>

      {data.items.length === 0 ? (
        <Text ta="center" c="dimmed" className="py-12">
          {status === 'PENDING'
            ? 'Nothing waiting for review'
            : 'No uploads in this list'}
        </Text>
      ) : (
        <ul className="flex flex-col gap-4">
          {data.items.map((item) => (
            <li key={item.uploadRecordId}>
              <ModerationCard item={item} />
            </li>
          ))}
        </ul>
      )}

      {data.totalPages > 1 ? (
        <div className="flex justify-center">
          <Pagination
            total={data.totalPages}
            value={page}
            onChange={(next) => navigate({ search: { status, page: next } })}
          />
        </div>
      ) : null}
    </div>
  );
}

function ModerationCard({ item }: { item: Item }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');

  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: trpc.dashboard.admin.moderation.pathKey(),
    });

  const resolve = useMutation(
    trpc.dashboard.admin.moderation.resolve.mutationOptions({
      onSuccess: async (_data, vars) => {
        showSuccess({
          message:
            vars.status === 'PENDING'
              ? 'Moved back to review'
              : vars.makePrivate
                ? 'Confirmed and made private'
                : vars.status === 'ACTIONED'
                  ? 'Confirmed as a violation'
                  : 'Dismissed',
        });
        await invalidate();
      },
      onError: (error) => showFailure({ message: error.message }),
    }),
  );

  const rescreen = useMutation(
    trpc.dashboard.admin.moderation.rescreen.mutationOptions({
      onSuccess: () =>
        showSuccess({
          message: 'Re-screen started; results appear here when it finishes',
        }),
      onError: (error) => showFailure({ message: error.message }),
    }),
  );

  const submit = (
    status: 'DISMISSED' | 'ACTIONED' | 'PENDING',
    makePrivate = false,
  ) =>
    resolve.mutate({
      uploadRecordId: item.uploadRecordId,
      status,
      makePrivate,
      note: note || undefined,
    });

  const confirmMakePrivate = () =>
    modals.openConfirmModal({
      title: 'Make this upload private?',
      children: (
        <Text size="sm">
          “{item.title || 'Untitled'}” from {item.channelName} will no longer be
          visible to anyone but its channel. The channel can change this back,
          so follow up with them.
        </Text>
      ),
      labels: { confirm: 'Make private', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => submit('ACTIONED', true),
    });

  const busy = resolve.isPending;
  const topAreas = item.screenAreas.filter((a) => a.probability >= 0.2);

  return (
    <article className="dashboard-card flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link
            to="/dashboard/channels/$channelId/uploads/$uploadId"
            params={{
              channelId: item.channelId,
              uploadId: item.uploadRecordId,
            }}
            className="font-medium hover:underline"
          >
            {item.title || 'Untitled'}
          </Link>
          <Text size="sm" c="dimmed">
            {item.channelName} · @{item.channelSlug} ·{' '}
            {item.scheduledPublishAt
              ? `scheduled ${formatDate(item.scheduledPublishAt, 'short')}`
              : item.visibility.toLowerCase()}{' '}
            · screened {formatDate(item.screenedAt, 'short')}
          </Text>
        </div>
        <div className="flex items-center gap-1">
          <Tooltip label="Watch">
            <ActionIcon
              variant="subtle"
              aria-label="Watch"
              component={Link}
              to="/media/$mediaId"
              params={{ mediaId: item.uploadRecordId }}
            >
              <IconExternalLink size={16} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Re-screen from scratch">
            <ActionIcon
              variant="subtle"
              aria-label="Re-screen from scratch"
              loading={rescreen.isPending}
              onClick={() =>
                rescreen.mutate({ uploadRecordId: item.uploadRecordId })
              }
            >
              <IconRefresh size={16} />
            </ActionIcon>
          </Tooltip>
        </div>
      </header>

      <div className="grid gap-4 md:grid-cols-2">
        <section aria-label="Policy screen" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Text size="sm" fw={600}>
              Screen
            </Text>
            <DecisionBadge decision={item.screenDecision} />
            <Text size="xs" c="dimmed">
              {item.screenModel}
              {item.screenChunks > 1 ? ` · ${item.screenChunks} parts` : ''}
            </Text>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {topAreas.length === 0 ? (
              <Text size="xs" c="dimmed">
                No policy area above 20%
              </Text>
            ) : (
              topAreas.map((a) => (
                <Badge
                  key={a.id}
                  size="sm"
                  variant="light"
                  color={a.probability >= 0.5 ? 'red' : 'gray'}
                >
                  {a.label} {percent(a.probability)}
                </Badge>
              ))
            )}
          </div>
          <Text size="xs" c="dimmed">
            allow {percent(item.screenDecisionProbabilities.allow ?? 0)} ·
            review {percent(item.screenDecisionProbabilities.review ?? 0)} ·
            reject {percent(item.screenDecisionProbabilities.reject ?? 0)}
          </Text>
        </section>

        <section aria-label="Second opinion" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Text size="sm" fw={600}>
              Second opinion
            </Text>
            {item.llmJudgedAt ? (
              <>
                <DecisionBadge decision={item.llmDecision} />
                <Text size="xs" c="dimmed">
                  {item.llmModel}
                  {item.llmConfidence !== null
                    ? ` · ${percent(item.llmConfidence)} confident`
                    : ''}
                </Text>
              </>
            ) : null}
          </div>
          {item.llmJudgedAt ? (
            <>
              {item.llmAreas.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {item.llmAreas.map((a) => (
                    <Badge key={a.id} size="sm" variant="light" color="red">
                      {a.label}
                    </Badge>
                  ))}
                </div>
              ) : null}
              {item.llmRationale ? (
                <Text size="sm">{item.llmRationale}</Text>
              ) : null}
              {item.llmEvidence ? (
                <blockquote className="border-l-2 border-gray-300 pl-3 text-sm text-gray-600 italic dark:border-zinc-600 dark:text-zinc-400">
                  {item.llmEvidence}
                </blockquote>
              ) : null}
            </>
          ) : item.status === 'CLEAR' ? (
            <Text size="sm" c="dimmed">
              Not needed: the screen did not flag this upload.
            </Text>
          ) : (
            <Text size="sm" c="dimmed">
              Waiting for the LLM (runs on discounted Flex capacity, which can
              take a while).
            </Text>
          )}
        </section>
      </div>

      {item.status === 'PENDING' ? (
        <div className="flex flex-col gap-3 border-t border-gray-200 pt-3 dark:border-zinc-800">
          {item.reviewedAt ? (
            // Reopened because the upload's content changed after a review.
            <Text size="sm" c="dimmed">
              The content changed after an earlier review
              {item.reviewerUsername
                ? ` by @${item.reviewerUsername}`
                : ''} on{' '}
              {formatDate(item.reviewedAt, 'short')}
              {item.reviewNote ? `: ${item.reviewNote}` : ''}
            </Text>
          ) : null}
          <Textarea
            label="Note (optional)"
            placeholder="Why you decided this, for other admins"
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            maxLength={2000}
            minRows={1}
            autosize
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="light"
              color="green"
              leftSection={<IconCheck size={16} />}
              onClick={() => submit('DISMISSED')}
              disabled={busy}
            >
              Compliant: dismiss
            </Button>
            <Button
              variant="light"
              color="orange"
              leftSection={<IconFlag size={16} />}
              onClick={() => submit('ACTIONED')}
              disabled={busy}
            >
              Confirm violation
            </Button>
            {/* A scheduled upload is stored PRIVATE until it goes live, so
                it still needs this to cancel the schedule. */}
            {item.visibility !== 'PRIVATE' || item.scheduledPublishAt ? (
              <Button
                variant="light"
                color="red"
                leftSection={<IconEyeOff size={16} />}
                onClick={confirmMakePrivate}
                disabled={busy}
              >
                Confirm and make private
              </Button>
            ) : null}
          </div>
        </div>
      ) : item.status !== 'CLEAR' ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 pt-3 dark:border-zinc-800">
          <Text size="sm" c="dimmed">
            {item.status === 'ACTIONED' ? 'Confirmed' : 'Dismissed'}
            {item.reviewerUsername ? ` by @${item.reviewerUsername}` : ''}
            {item.reviewedAt
              ? ` on ${formatDate(item.reviewedAt, 'short')}`
              : ''}
            {item.reviewNote ? `: ${item.reviewNote}` : ''}
          </Text>
          <Button
            variant="subtle"
            size="xs"
            leftSection={<IconRotate size={14} />}
            onClick={() => submit('PENDING')}
            disabled={busy}
          >
            Reopen
          </Button>
        </div>
      ) : null}
    </article>
  );
}

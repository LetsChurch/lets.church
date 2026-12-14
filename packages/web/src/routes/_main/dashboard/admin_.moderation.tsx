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
  useQuery,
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

type Kind = 'uploads' | 'comments';

function isKind(value: unknown): value is Kind {
  return value === 'uploads' || value === 'comments';
}

export const Route = createFileRoute('/_main/dashboard/admin_/moderation')({
  component: ModerationPage,
  validateSearch: (
    search: Record<string, unknown>,
  ): { kind?: Kind; status?: Status; page?: number } => {
    const page = Number(search.page);
    return {
      kind:
        isKind(search.kind) && search.kind !== 'uploads'
          ? search.kind
          : undefined,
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
    kind: search.kind ?? 'uploads',
    status: search.status ?? 'PENDING',
    page: search.page ?? 1,
  }),
  loader: async ({ context: { queryClient, trpc }, deps }) => {
    const { kind, ...input } = deps;
    if (kind === 'comments') {
      await queryClient.ensureQueryData(
        trpc.dashboard.admin.moderation.commentList.queryOptions(input),
      );
    } else {
      await queryClient.ensureQueryData(
        trpc.dashboard.admin.moderation.list.queryOptions(input),
      );
    }
    return {
      backNavigation: { label: 'Admin', to: '/dashboard/admin' },
    };
  },
});

type ModerationOutputs =
  inferRouterOutputs<AppRouter>['dashboard']['admin']['moderation'];
type Item = ModerationOutputs['list']['items'][number];
type CommentItem = ModerationOutputs['commentList']['items'][number];
type ListData = {
  counts: Record<Status, number>;
  totalPages: number;
};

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
  const { kind = 'uploads' } = Route.useSearch();
  // Waiting counts for both queues, so the other one's backlog shows too.
  const pendingUploads = useQuery(
    trpc.dashboard.admin.moderation.pendingCount.queryOptions(),
  );
  const pendingComments = useQuery(
    trpc.dashboard.admin.moderation.pendingCommentCount.queryOptions(),
  );
  const kinds: ReadonlyArray<{ value: Kind; label: string; pending?: number }> =
    [
      { value: 'uploads', label: 'Uploads', pending: pendingUploads.data },
      { value: 'comments', label: 'Comments', pending: pendingComments.data },
    ];

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Title order={1}>Moderation</Title>
        <Text c="dimmed">
          Uploads and comments are screened against the Terms and the Statement
          of Theology. Flagged ones wait here with a second opinion from an LLM.
          Nothing is hidden until an admin acts.
        </Text>
      </div>

      <Tabs
        value={kind}
        onChange={(value) =>
          navigate({
            search: { kind: value === 'comments' ? 'comments' : undefined },
          })
        }
      >
        <Tabs.List>
          {kinds.map((k) => (
            <Tabs.Tab
              key={k.value}
              value={k.value}
              rightSection={
                k.pending ? (
                  <Badge size="sm" color="orange">
                    {k.pending}
                  </Badge>
                ) : undefined
              }
            >
              {k.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs>

      {kind === 'comments' ? <CommentQueue /> : <UploadQueue />}
    </div>
  );
}

/**
 * The status tabs, empty state and pagination around one queue's cards.
 * Resolving the last item on the last page shrinks the list under the
 * current page, so it moves back to the last page that has items.
 */
function QueueFrame({
  data,
  noun,
  children,
}: {
  data: ListData;
  noun: string;
  children: React.ReactNode;
}) {
  const navigate = Route.useNavigate();
  const { kind, status = 'PENDING', page = 1 } = Route.useSearch();

  useEffect(() => {
    if (page > data.totalPages) {
      void navigate({
        search: { kind, status, page: data.totalPages },
        replace: true,
      });
    }
  }, [page, data.totalPages, kind, status, navigate]);

  return (
    <>
      <Tabs
        value={status}
        onChange={(value) =>
          navigate({
            search: {
              kind,
              status: isStatus(value) ? value : 'PENDING',
              page: 1,
            },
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

      {data.counts[status] === 0 ? (
        <Text ta="center" c="dimmed" className="py-12">
          {status === 'PENDING'
            ? 'Nothing waiting for review'
            : `No ${noun} in this list`}
        </Text>
      ) : (
        <ul className="flex flex-col gap-4">{children}</ul>
      )}

      {data.totalPages > 1 ? (
        <div className="flex justify-center">
          <Pagination
            total={data.totalPages}
            value={page}
            onChange={(next) =>
              navigate({ search: { kind, status, page: next } })
            }
          />
        </div>
      ) : null}
    </>
  );
}

function UploadQueue() {
  const trpc = useTRPC();
  const { status = 'PENDING', page = 1 } = Route.useSearch();
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.list.queryOptions({ status, page }),
    // Luna's opinion lands minutes to hours after the screen (Flex).
    refetchInterval: 30_000,
  });
  return (
    <QueueFrame data={data} noun="uploads">
      {data.items.map((item) => (
        <li key={item.uploadRecordId}>
          <ModerationCard item={item} />
        </li>
      ))}
    </QueueFrame>
  );
}

function CommentQueue() {
  const trpc = useTRPC();
  const { status = 'PENDING', page = 1 } = Route.useSearch();
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.commentList.queryOptions({
      status,
      page,
    }),
    refetchInterval: 30_000,
  });
  return (
    <QueueFrame data={data} noun="comments">
      {data.items.map((item) => (
        <li key={item.commentId}>
          <CommentModerationCard item={item} />
        </li>
      ))}
    </QueueFrame>
  );
}

/** The Jev screen's decision, probabilities and flagged areas. */
function ScreenSection({
  decision,
  model,
  detail,
  areas,
  probabilities,
}: {
  decision: string;
  model: string;
  detail?: string;
  areas: Item['screenAreas'];
  probabilities: Record<string, number>;
}) {
  const topAreas = areas.filter((a) => a.probability >= 0.2);
  return (
    <section aria-label="Policy screen" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Text size="sm" fw={600}>
          Screen
        </Text>
        <DecisionBadge decision={decision} />
        <Text size="xs" c="dimmed">
          {model}
          {detail ? ` · ${detail}` : ''}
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
        allow {percent(probabilities.allow ?? 0)} · review{' '}
        {percent(probabilities.review ?? 0)} · reject{' '}
        {percent(probabilities.reject ?? 0)}
      </Text>
    </section>
  );
}

/** The LLM's second opinion, or why there isn't one yet. */
function SecondOpinionSection({
  item,
  noun,
}: {
  item: Pick<
    Item,
    | 'llmJudgedAt'
    | 'llmDecision'
    | 'llmModel'
    | 'llmConfidence'
    | 'llmAreas'
    | 'llmRationale'
    | 'status'
  > & { llmEvidence?: string | null };
  noun: string;
}) {
  return (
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
          Not needed: the screen did not flag this {noun}.
        </Text>
      ) : (
        <Text size="sm" c="dimmed">
          Waiting for the LLM (runs on discounted Flex capacity, which can take
          a while).
        </Text>
      )}
    </section>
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
        <ScreenSection
          decision={item.screenDecision}
          model={item.screenModel}
          detail={
            item.screenChunks > 1 ? `${item.screenChunks} parts` : undefined
          }
          areas={item.screenAreas}
          probabilities={item.screenDecisionProbabilities}
        />
        <SecondOpinionSection item={item} noun="upload" />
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

function CommentModerationCard({ item }: { item: CommentItem }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');

  const resolve = useMutation(
    trpc.dashboard.admin.moderation.resolveComment.mutationOptions({
      onSuccess: async (_data, vars) => {
        showSuccess({
          message:
            vars.status === 'PENDING'
              ? 'Moved back to review'
              : vars.status === 'ACTIONED'
                ? vars.hide
                  ? 'Confirmed and hidden'
                  : 'Confirmed; the comment stays up'
                : item.hiddenAt
                  ? 'Dismissed; the comment is visible again'
                  : 'Dismissed',
        });
        await queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.moderation.pathKey(),
        });
      },
      onError: (error) => showFailure({ message: error.message }),
    }),
  );

  const rescreen = useMutation(
    trpc.dashboard.admin.moderation.rescreenComment.mutationOptions({
      onSuccess: () =>
        showSuccess({
          message: 'Re-screen started; results appear here when it finishes',
        }),
      onError: (error) => showFailure({ message: error.message }),
    }),
  );

  const submit = (status: 'DISMISSED' | 'ACTIONED' | 'PENDING', hide = false) =>
    resolve.mutate({
      commentId: item.commentId,
      status,
      hide,
      note: note || undefined,
    });

  const busy = resolve.isPending;

  return (
    <article className="dashboard-card flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Text fw={500}>@{item.authorUsername}</Text>
            {item.isReply ? (
              <Badge size="sm" variant="light" color="gray">
                reply
              </Badge>
            ) : null}
            {item.hiddenAt ? (
              <Badge size="sm" variant="light" color="red">
                hidden
              </Badge>
            ) : null}
          </div>
          <Text size="sm" c="dimmed">
            on{' '}
            <Link
              to="/media/$mediaId"
              params={{ mediaId: item.uploadRecordId }}
              className="hover:underline"
            >
              {item.uploadTitle || 'Untitled'}
            </Link>{' '}
            · {item.channelName} · posted {formatDate(item.createdAt, 'short')}{' '}
            · screened {formatDate(item.screenedAt, 'short')}
          </Text>
        </div>
        <div className="flex items-center gap-1">
          <Tooltip label="Open the upload">
            <ActionIcon
              variant="subtle"
              aria-label="Open the upload"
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
              onClick={() => rescreen.mutate({ commentId: item.commentId })}
            >
              <IconRefresh size={16} />
            </ActionIcon>
          </Tooltip>
        </div>
      </header>

      <blockquote className="border-l-2 border-gray-300 pl-3 text-sm break-words whitespace-pre-wrap dark:border-zinc-600">
        {item.text}
      </blockquote>

      <div className="grid gap-4 md:grid-cols-2">
        <ScreenSection
          decision={item.screenDecision}
          model={item.screenModel}
          areas={item.screenAreas}
          probabilities={item.screenDecisionProbabilities}
        />
        <SecondOpinionSection item={item} noun="comment" />
      </div>

      {item.status === 'PENDING' ? (
        <div className="flex flex-col gap-3 border-t border-gray-200 pt-3 dark:border-zinc-800">
          {item.reviewedAt ? (
            <Text size="sm" c="dimmed">
              Reviewed before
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
              {item.hiddenAt
                ? 'Compliant: show it again'
                : 'Compliant: dismiss'}
            </Button>
            <Button
              variant="light"
              color="red"
              leftSection={<IconEyeOff size={16} />}
              onClick={() => submit('ACTIONED', true)}
              disabled={busy}
            >
              Confirm and hide
            </Button>
            <Button
              variant="subtle"
              color="orange"
              leftSection={<IconFlag size={16} />}
              onClick={() => submit('ACTIONED', false)}
              disabled={busy}
            >
              Confirm, keep it up
            </Button>
          </div>
        </div>
      ) : item.status !== 'CLEAR' ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 pt-3 dark:border-zinc-800">
          <Text size="sm" c="dimmed">
            {item.status === 'ACTIONED'
              ? item.hiddenAt
                ? 'Confirmed and hidden'
                : 'Confirmed, left up'
              : 'Dismissed'}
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
      ) : item.hiddenAt ? (
        // A re-screen cleared a comment an admin had hidden.
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 pt-3 dark:border-zinc-800">
          <Text size="sm" c="dimmed">
            Still hidden from an earlier decision.
          </Text>
          <Button
            variant="subtle"
            size="xs"
            onClick={() => submit('DISMISSED')}
            disabled={busy}
          >
            Show it again
          </Button>
        </div>
      ) : null}
    </article>
  );
}

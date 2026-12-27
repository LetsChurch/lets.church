import { IconPlayerPause } from '@tabler/icons-react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { useState } from 'react';

import {
  Alert,
  Badge,
  Button,
  Progress,
  Radio,
  RadioGroup,
  Text,
  TextInput,
  Title,
} from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import type { BackfillAnnotationsStrategy } from '@/schemas/dashboard/backfill-annotations';
import { useTRPC } from '@/trpc/react';
import type { RouterOutputs } from '@/trpc/types';

export const Route = createFileRoute(
  '/_main/dashboard/admin_/backfill-annotations',
)({
  component: BackfillAnnotationsPage,
  beforeLoad: async ({ context }) => {
    const currentUser = await context.queryClient.fetchQuery(
      context.trpc.common.getCurrentUser.queryOptions(),
    );
    if (currentUser?.role !== 'ADMIN') {
      throw redirect({ to: '/dashboard' });
    }
  },
  loader: async ({ context: { queryClient, trpc } }) => {
    await queryClient.ensureQueryData(
      trpc.dashboard.admin.backfillAnnotations.getRun.queryOptions(),
    );
    return { backNavigation: { label: 'Admin', to: '/dashboard/admin' } };
  },
});

type Run = NonNullable<
  RouterOutputs['dashboard']['admin']['backfillAnnotations']['getRun']
>;

// Dollars per upload, summary included, at December 2026 prices
// (docs/annotation-evaluation.md).
const STRATEGIES: Record<
  BackfillAnnotationsStrategy,
  { label: string; description: string; cost: number }
> = {
  'whole-sermon': {
    label: 'Whole sermon',
    description:
      'About $0.004 an upload. Finds about 84% of Bible references, and 63% of allusions.',
    cost: 0.004,
  },
  windows: {
    label: 'Windows',
    description:
      'About $0.010 an upload. Finds about 90% of Bible references, and 81% of allusions. New uploads use this unless the worker is set otherwise.',
    cost: 0.01,
  },
};

const STATUS_BADGES: Record<string, { color: string; label: string }> = {
  running: { color: 'blue', label: 'Running' },
  completed: { color: 'green', label: 'Completed' },
  cancelled: { color: 'yellow', label: 'Cancelled' },
};

const uploads = (n: number) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? 'upload' : 'uploads'}`;

// The field is in UTC, so the server and the browser render the same value.
const toField = (iso: string) => new Date(iso).toISOString().slice(0, 19);
function fromField(value: string) {
  const date = new Date(`${value}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function BackfillAnnotationsPage() {
  const trpc = useTRPC();
  const { data: run } = useSuspenseQuery({
    ...trpc.dashboard.admin.backfillAnnotations.getRun.queryOptions(),
    refetchInterval: (query) =>
      query.state.data?.status === 'running' ? 5000 : false,
  });

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Title order={1}>Redo Annotations</Title>
        <Text c="dimmed" className="max-w-prose">
          Replace the chapters, Bible references, keywords and summaries of
          uploads we already have, and update search. It runs at the lowest
          priority, so new uploads go ahead of it. Transcripts, speaker names
          and speaker labels stay as they are.
        </Text>
      </div>
      {/* Mounted again when the run ends, to fetch its last numbers. */}
      {run ? <LatestRun key={run.status} run={run} /> : null}
      {run?.status === 'running' ? null : (
        <StartForm
          // Take the finished run's start time.
          key={run?.options?.since ?? 'new'}
          lastSince={run?.options?.since ?? null}
        />
      )}
    </div>
  );
}

function LatestRun({ run }: { run: Run }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const running = run.status === 'running';
  const cancel = useMutation(
    trpc.dashboard.admin.backfillAnnotations.cancel.mutationOptions({
      onSuccess: () => {
        showSuccess({
          message: 'Stopping. Start it again with the same time to resume.',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.backfillAnnotations.pathKey(),
        });
      },
      onError: (err) => showFailure({ message: err.message }),
    }),
  );
  const { data: progress, isPending } = useQuery({
    ...trpc.dashboard.admin.backfillAnnotations.getProgress.queryOptions(),
    refetchInterval: running ? 5000 : false,
    staleTime: 0,
  });

  const strategy = run.options?.strategy;
  const badge = STATUS_BADGES[run.status] ?? { color: 'red', label: 'Failed' };
  const total =
    progress && progress.total !== null
      ? Math.min(progress.total, run.options?.limit ?? progress.total)
      : null;

  let summary = 'The worker didn’t answer, so its progress is unknown.';
  if (progress && total !== null) {
    summary = `${progress.processed.toLocaleString('en-US')} of ${uploads(total)}`;
  } else if (progress) {
    summary = 'Counting uploads…';
  } else if (isPending) {
    summary = 'Loading progress…';
  }

  return (
    <section className="dashboard-card flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Title order={3}>{running ? 'Current run' : 'Last run'}</Title>
          <Text size="sm" c="dimmed">
            {summary}
          </Text>
          {run.options ? (
            <Text size="sm" c="dimmed">
              {strategy && strategy in STRATEGIES
                ? STRATEGIES[strategy as BackfillAnnotationsStrategy].label
                : strategy}
              , start time {toField(run.options.since).replace('T', ' ')} UTC
            </Text>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Badge color={badge.color}>{badge.label}</Badge>
          {running ? (
            <Button
              size="xs"
              color="red"
              variant="light"
              loading={cancel.isPending}
              onClick={() => cancel.mutate()}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      </div>
      {running ? (
        <>
          <Progress
            value={total ? (100 * (progress?.processed ?? 0)) / total : 0}
          />
          <Text size="sm" c="dimmed">
            Uploads are counted when their batch of up to 60 is done, so this
            can stand still for a while.
          </Text>
        </>
      ) : null}
      {run.failure ? (
        <Alert color="red" title="The run stopped with an error">
          {run.failure}
        </Alert>
      ) : null}
      {running && progress?.paused ? (
        <Alert icon={<IconPlayerPause size={16} />} color="orange">
          Paused: the search cluster&apos;s disk is {progress.diskPercent}%
          full. It goes on by itself when there is room.
        </Alert>
      ) : null}
      {progress && progress.failed > 0 ? (
        <Alert color="orange">
          {uploads(progress.failed)} failed and{' '}
          {progress.failed === 1 ? 'was' : 'were'} skipped. To retry, start
          again with the same start time once this run ends.
        </Alert>
      ) : null}
    </section>
  );
}

function StartForm({ lastSince }: { lastSince: string | null }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [sinceField, setSinceField] = useState(
    lastSince ? toField(lastSince) : '',
  );
  const [strategy, setStrategy] =
    useState<BackfillAnnotationsStrategy>('whole-sermon');
  // A trial run: a mistake here should cost cents.
  const [limit, setLimit] = useState('100');

  const since = fromField(sinceField);
  const { data: remaining, error } = useQuery({
    ...trpc.dashboard.admin.backfillAnnotations.getRemaining.queryOptions({
      since: since ?? '',
    }),
    enabled: since !== null,
    // Otherwise a time in the future is only refused after several tries.
    retry: false,
    staleTime: 0,
  });

  const start = useMutation(
    trpc.dashboard.admin.backfillAnnotations.start.mutationOptions({
      onSuccess: () => {
        showSuccess({ message: 'Started redoing annotations' });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.backfillAnnotations.pathKey(),
        });
      },
      onError: (err) => showFailure({ message: err.message }),
    }),
  );

  const known = since !== null && !error && remaining !== undefined;
  const chosen = known
    ? Math.min(remaining, limit ? Number(limit) : remaining)
    : 0;
  const cost = `$${(chosen * STRATEGIES[strategy].cost).toFixed(2)}`;

  let estimate = 'Set a start time to see how many uploads are left.';
  if (error) {
    estimate = 'Couldn’t count the uploads. Is the start time in the past?';
  } else if (known) {
    estimate = `${uploads(remaining)} left to redo. This run would do ${chosen.toLocaleString('en-US')}, for about ${cost}.`;
  } else if (since) {
    estimate = 'Counting uploads…';
  }

  function submit() {
    if (!since) return;
    modals.openConfirmModal({
      title: 'Redo annotations?',
      children: (
        <Text size="sm">
          This replaces the annotations and summaries of {uploads(chosen)} and
          costs about {cost}. The old ones aren&apos;t kept.
        </Text>
      ),
      labels: { confirm: 'Start', cancel: 'Go back' },
      onConfirm: () =>
        start.mutate({
          since,
          strategy,
          limit: limit ? Number(limit) : undefined,
        }),
    });
  }

  return (
    <section className="dashboard-card flex flex-col gap-4">
      <Title order={3}>{lastSince ? 'Resume or start again' : 'Start'}</Title>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <RadioGroup
          label="Method"
          value={strategy}
          onChange={(v) => setStrategy(v as BackfillAnnotationsStrategy)}
        >
          {Object.entries(STRATEGIES).map(([value, { label, description }]) => (
            <Radio
              key={value}
              value={value}
              label={label}
              description={description}
            />
          ))}
        </RadioGroup>
        <div className="grid gap-4 sm:grid-cols-2">
          <TextInput
            type="datetime-local"
            step={1}
            label="Start time (UTC)"
            description="When the new annotations went live. Uploads transcribed or annotated since then are left alone. Keep the last run's time to resume it; a later time redoes finished uploads."
            value={sinceField}
            onChange={(e) => setSinceField(e.currentTarget.value)}
            required
          />
          <TextInput
            type="number"
            min={1}
            step={1}
            label="Limit"
            description="Leave empty to do them all."
            value={limit}
            onChange={(e) => setLimit(e.currentTarget.value)}
          />
        </div>
        <Text size="sm" c="dimmed" role="status">
          {estimate}
        </Text>
        <Button
          type="submit"
          className="w-fit"
          disabled={!known || chosen === 0}
          loading={start.isPending}
        >
          Start
        </Button>
      </form>
    </section>
  );
}

import {
  type KeepSpeakersChoice,
  type RetranscribeMode,
  TOUCH_UP_LANGUAGES,
  WHISPER,
} from '@letschurch/temporal/util/transcript-engine';
import { IconAlertTriangle, IconPlayerPause } from '@tabler/icons-react';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { type ReactNode, useState } from 'react';

import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Pagination,
  Progress,
  Radio,
  RadioGroup,
  SegmentedControl,
  Select,
  Table,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { AppRouter } from '@/trpc';
import { trpcClient, useTRPC } from '@/trpc/react';

export const Route = createFileRoute('/_main/dashboard/admin_/retranscribe')({
  component: RetranscribePage,
  beforeLoad: async ({ context }) => {
    const currentUser = await context.queryClient.fetchQuery(
      context.trpc.common.getCurrentUser.queryOptions(),
    );
    if (currentUser?.role !== 'ADMIN') {
      throw redirect({ to: '/dashboard' });
    }
  },
  loader: async ({ context: { queryClient, trpc } }) => {
    await Promise.all([
      queryClient.ensureQueryData(
        trpc.dashboard.admin.retranscribe.getStatus.queryOptions(),
      ),
      queryClient.ensureQueryData(
        trpc.dashboard.admin.retranscribe.getSpeeds.queryOptions({ page: 1 }),
      ),
    ]);
    return { backNavigation: { label: 'Admin', to: '/dashboard/admin' } };
  },
});

type Outputs =
  inferRouterOutputs<AppRouter>['dashboard']['admin']['retranscribe'];
type SpeakerLoss = Outputs['getSpeakerLoss'];
type Selection = Omit<
  inferRouterInputs<AppRouter>['dashboard']['admin']['retranscribe']['getSpeakerLoss'],
  'page'
>;
type Run = Outputs['getStatus']['runs'][number];
type Status = keyof Run['counts'];

const languageNames = new Intl.DisplayNames('en', { type: 'language' });
const touchUpLanguages = new Intl.ListFormat('en').format(
  TOUCH_UP_LANGUAGES[WHISPER].map((code) => languageNames.of(code) ?? code),
);

const MODES: ReadonlyArray<{
  value: RetranscribeMode;
  label: string;
  description: string;
}> = [
  {
    value: 'reconcile',
    label: 'Reconcile',
    description:
      'Puts the new words into the existing paragraphs and moves every annotation onto them. Speaker names stay. No LLM cost. Uploads that would lose an annotation are held back unchanged.',
  },
  {
    value: 'whole-sermon',
    label: 'Whole sermon',
    description:
      'Puts the new words into the existing paragraphs, then annotates the whole sermon in one pass and summarizes again. Speaker names stay. Replaces the old annotations and summary, for about $0.004 an upload.',
  },
  {
    value: 'full',
    label: 'Full pipeline',
    description:
      'Transcribes from scratch: new paragraphs, speakers, annotations and summary. You choose what happens to the speakers. Pays for every LLM step.',
  },
  {
    value: 'touch-up',
    label: 'Touch up',
    description: `Keeps Whisper's transcript and speakers, and corrects its punctuation and misheard words, as for new uploads. Then annotates and summarizes again. Only for ${touchUpLanguages}, including channels that always use Whisper. No GPU.`,
  },
];
const SPEAKERS: ReadonlyArray<{
  value: KeepSpeakersChoice;
  label: string;
  description: string;
}> = [
  {
    value: 'named',
    label: 'Keep where people named them',
    description:
      'Uploads with a speaker name or label set by hand, or a request for one waiting, keep their speakers. The rest are worked out again.',
  },
  {
    value: 'all',
    label: 'Keep all',
    description:
      'Every upload keeps its speakers, even ones that were split into too many.',
  },
  {
    value: 'none',
    label: 'Work them out again',
    description:
      'Speaker names and labels set by hand are removed, and waiting requests to name a speaker are cancelled, unless there is only one speaker.',
  },
];
const modeLabel = (mode: string) =>
  MODES.find((m) => m.value === mode)?.label ?? mode;

const STATUS_LABELS: Record<Status, string> = {
  running: 'In progress',
  done: 'Replaced',
  checked: 'Would replace',
  held_back: 'Held back',
  failed: 'Failed',
  restored: 'Restored',
};

const ENGINES: Record<string, string> = {
  whisper: 'Whisper',
  'cohere-transcribe-2.0': 'Transcribe 2',
};
const KINDS = {
  pipeline: 'Whole transcription',
  reword: 'New words only',
  backfilled: 'Before timings were kept',
} as const;

const times = (n: number | null) => (n ? `${n.toFixed(n < 10 ? 1 : 0)}×` : '–');

function duration(seconds: number | null) {
  if (seconds === null) return '–';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function Section({
  title,
  description,
  aside,
  children,
}: {
  title: string;
  description?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="dashboard-card flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-prose">
          <Title order={3}>{title}</Title>
          {description ? (
            <Text size="sm" c="dimmed">
              {description}
            </Text>
          ) : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

function RetranscribePage() {
  const trpc = useTRPC();
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.retranscribe.getStatus.queryOptions(),
    refetchInterval: (query) =>
      query.state.data?.status === 'running' ? 5000 : false,
  });
  const running = data.status === 'running';

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Title order={1}>Retranscribe</Title>
        <Text c="dimmed" className="max-w-prose">
          Replace Whisper&apos;s transcripts with Transcribe 2&apos;s, most
          popular uploads first, or touch up the ones Whisper keeps. It runs at
          the lowest priority, so new uploads go ahead of it. Channels set to
          always use Whisper are skipped, except to touch up.
        </Text>
      </div>
      {data.failure ? (
        <Alert color="red" title="The last run failed">
          {data.failure}
        </Alert>
      ) : null}
      {running ? <CurrentRun runs={data.runs} /> : <StartForm />}
      <Results runs={data.runs} />
      <Speeds />
    </div>
  );
}

function CurrentRun({ runs }: { runs: Run[] }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const cancel = useMutation(
    trpc.dashboard.admin.retranscribe.cancel.mutationOptions({
      onSuccess: () => {
        showSuccess({
          message:
            'Stopping. Uploads whose transcripts are already being replaced are finished first, which can take hours unless you chose reconcile.',
        });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.retranscribe.pathKey(),
        });
      },
      onError: (err) => showFailure({ message: err.message }),
    }),
  );
  const { data: progress } = useQuery({
    ...trpc.dashboard.admin.retranscribe.getProgress.queryOptions(),
    refetchInterval: 5000,
  });
  // Progress is missing while the worker restarts.
  const run = runs.find((r) =>
    progress ? r.runId === progress.runId : r.counts.running > 0,
  );
  const finished = run
    ? run.counts.done +
      run.counts.checked +
      run.counts.held_back +
      run.counts.failed +
      run.counts.restored
    : 0;
  const total = progress?.total ?? null;

  return (
    <Section
      title={run ? `Running: ${modeLabel(run.mode)}` : 'Running'}
      description={
        total === null
          ? 'Waiting for the worker…'
          : `${finished.toLocaleString()} of ${total.toLocaleString()} uploads`
      }
      aside={
        <div className="flex items-center gap-2">
          {run?.dryRun ? <Badge color="gray">Dry run</Badge> : null}
          <Button
            size="xs"
            color="red"
            variant="light"
            loading={cancel.isPending}
            onClick={() => cancel.mutate()}
          >
            Cancel
          </Button>
        </div>
      }
    >
      <Progress value={total ? (100 * finished) / total : 0} />
      {progress?.paused ? (
        <Alert icon={<IconPlayerPause size={16} />} color="orange">
          Paused: the search cluster&apos;s disk is {progress.diskPercent}%
          full. It goes on by itself when there is room.
        </Alert>
      ) : null}
    </Section>
  );
}

function StartForm() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<RetranscribeMode>('reconcile');
  const [speakers, setSpeakers] = useState<KeepSpeakersChoice>('named');
  const [scopeKind, setScopeKind] = useState('all');
  const [channelSlug, setChannelSlug] = useState('');
  const [uploadIds, setUploadIds] = useState('');
  const [languages, setLanguages] = useState('en');
  const [limit, setLimit] = useState('50');
  // The safe choice: a mistake here should cost GPU time, not transcripts.
  const [dryRun, setDryRun] = useState(true);

  const start = useMutation(
    trpc.dashboard.admin.retranscribe.start.mutationOptions({
      onSuccess: () => {
        showSuccess({ message: 'Retranscription started' });
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.retranscribe.pathKey(),
        });
      },
      onError: (err) => showFailure({ message: err.message }),
    }),
  );

  const [checking, setChecking] = useState(false);

  const uploadRecordIds = uploadIds.split(/[\s,]+/).filter(Boolean);
  const scope =
    scopeKind === 'channel'
      ? { kind: 'channel' as const, channelSlug: channelSlug.trim() }
      : scopeKind === 'uploads'
        ? { kind: 'uploads' as const, uploadRecordIds }
        : { kind: 'all' as const };
  const incomplete =
    (scope.kind === 'channel' && !scope.channelSlug) ||
    (scope.kind === 'uploads' && uploadRecordIds.length === 0);

  const selection: Selection = {
    scope,
    // Named uploads are done whatever their language.
    languages:
      scope.kind === 'uploads' || mode === 'touch-up'
        ? undefined
        : languages
            .toLowerCase()
            .split(/[\s,]+/)
            .filter(Boolean),
    limit: limit ? Number(limit) : undefined,
  };

  const removesNames = mode === 'full' && speakers === 'none';

  async function submit() {
    const run = () =>
      start.mutate({
        mode,
        dryRun,
        keepSpeakers: mode === 'full' ? speakers : undefined,
        ...selection,
      });
    if (dryRun) {
      run();
      return;
    }
    let loss: SpeakerLoss['summary'] | null = null;
    if (removesNames) {
      // Not the warning's numbers, which may be for what was typed before.
      setChecking(true);
      try {
        ({ summary: loss } = await fetchSpeakerLoss(selection, 1));
      } catch (err) {
        showFailure({
          message: `Not started: couldn't check which speaker names would be removed. ${err instanceof Error ? err.message : ''}`,
        });
        return;
      } finally {
        setChecking(false);
      }
    }
    modals.openConfirmModal({
      title: 'Replace transcripts?',
      children: (
        <div className="flex flex-col gap-3">
          <Text size="sm">
            This replaces the transcripts of{' '}
            {limit ? `up to ${Number(limit).toLocaleString()}` : 'all matching'}{' '}
            uploads ({modeLabel(mode)}). Whisper&apos;s transcripts are kept and
            can be restored.
          </Text>
          {loss && affectedUploads(loss) > 0 ? (
            <Alert color="orange" title="Speaker names will be removed">
              <SpeakerLossText loss={loss} />
            </Alert>
          ) : null}
        </div>
      ),
      labels: {
        confirm:
          loss && affectedUploads(loss) > 0
            ? 'Replace and remove names'
            : 'Replace',
        cancel: 'Go back',
      },
      onConfirm: run,
    });
  }

  return (
    <Section title="Start a run">
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <RadioGroup
          label="Method"
          value={mode}
          onChange={(v) => setMode(v as RetranscribeMode)}
        >
          {MODES.map((m) => (
            <Radio key={m.value} {...m} />
          ))}
        </RadioGroup>

        {mode === 'full' ? (
          <RadioGroup
            label="Speakers"
            value={speakers}
            onChange={(v) => setSpeakers(v as KeepSpeakersChoice)}
          >
            {SPEAKERS.map((s) => (
              <Radio key={s.value} {...s} />
            ))}
          </RadioGroup>
        ) : null}

        <div className="flex flex-col gap-3">
          <SegmentedControl
            label="Uploads"
            value={scopeKind}
            onChange={setScopeKind}
            data={[
              { value: 'all', label: 'All uploads' },
              { value: 'channel', label: 'One channel' },
              { value: 'uploads', label: 'Named uploads' },
            ]}
          />
          {scopeKind === 'channel' ? (
            <TextInput
              label="Channel slug"
              value={channelSlug}
              onChange={(e) => setChannelSlug(e.currentTarget.value)}
            />
          ) : null}
          {scopeKind === 'uploads' ? (
            <Textarea
              label="Upload IDs"
              description="Separated by spaces or new lines. The full mode transcribes these again even if Transcribe 2 has already done them."
              value={uploadIds}
              onChange={(e) => setUploadIds(e.currentTarget.value)}
            />
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <TextInput
            label="Languages"
            description="Two-letter codes. Uploads with no language on record are included."
            value={languages}
            onChange={(e) => setLanguages(e.currentTarget.value)}
            disabled={scopeKind === 'uploads' || mode === 'touch-up'}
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

        <Checkbox
          label="Dry run"
          description={
            mode === 'touch-up'
              ? 'List the uploads it would touch up, without changing anything or paying for it.'
              : "Transcribe and report what would happen, without changing anything. The new words are kept, so a real run afterwards doesn't transcribe again."
          }
          checked={dryRun}
          onChange={setDryRun}
        />

        {removesNames && !incomplete ? (
          <SpeakerLossWarning selection={selection} dryRun={dryRun} />
        ) : null}

        <Button
          type="submit"
          className="w-fit"
          disabled={incomplete}
          loading={start.isPending || checking}
        >
          {dryRun ? 'Start dry run' : 'Start replacing transcripts'}
        </Button>
      </form>
    </Section>
  );
}

const fetchSpeakerLoss = (selection: Selection, page: number) =>
  trpcClient.dashboard.admin.retranscribe.getSpeakerLoss.mutate({
    ...selection,
    page,
  });

const affectedUploads = (loss: SpeakerLoss['summary']) =>
  loss.losing + loss.atRisk;

const counted = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

function SpeakerLossText({ loss }: { loss: SpeakerLoss['summary'] }) {
  return (
    <>
      {loss.losing > 0
        ? `${counted(loss.losing, 'upload')} will lose speaker names or labels set by hand. `
        : null}
      {loss.atRisk > 0
        ? `${counted(loss.atRisk, 'upload')} with one speaker will lose the name only if the new transcript finds more than one. `
        : null}
      {`This affects ${counted(loss.speakers, 'speaker')}`}
      {loss.labels > 0
        ? ` and ${counted(loss.labels, 'paragraph label')}`
        : null}
      . Restoring an upload brings back the names it had with Whisper&apos;s
      transcript.
    </>
  );
}

/** Whose names a full run over the chosen uploads would remove. */
function SpeakerLossWarning({
  selection,
  dryRun,
}: {
  selection: Selection;
  dryRun: boolean;
}) {
  const [key] = useDebouncedValue(JSON.stringify(selection), 400);
  // Back to the first page for other uploads.
  return (
    <SpeakerLossList
      key={key}
      selection={JSON.parse(key) as Selection}
      dryRun={dryRun}
    />
  );
}

function SpeakerLossList({
  selection,
  dryRun,
}: {
  selection: Selection;
  dryRun: boolean;
}) {
  const trpc = useTRPC();
  const [page, setPage] = useState(1);
  const { data, error } = useQuery({
    queryKey: [
      ...trpc.dashboard.admin.retranscribe.getSpeakerLoss.mutationKey(),
      selection,
      page,
    ],
    queryFn: () => fetchSpeakerLoss(selection, page),
    placeholderData: keepPreviousData,
    // Mostly a half-typed channel or language.
    retry: false,
  });
  if (error) {
    return (
      <Alert
        icon={<IconAlertTriangle size={16} />}
        color="orange"
        title="Speaker names will be removed"
      >
        Couldn&apos;t list the speakers these uploads would lose. Check the
        channel, upload IDs, languages and limit.
      </Alert>
    );
  }
  if (!data) {
    return (
      <Text size="sm" c="dimmed">
        Checking which speaker names would be removed…
      </Text>
    );
  }
  if (affectedUploads(data.summary) === 0) {
    return (
      <Text size="sm" c="dimmed">
        None of these uploads has a speaker name or label to lose.
      </Text>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <Alert
        icon={<IconAlertTriangle size={16} />}
        color="orange"
        title="Speaker names will be removed"
      >
        <SpeakerLossText loss={data.summary} /> To keep the names, choose “Keep
        where people named them”.{dryRun ? ' A dry run removes nothing.' : null}
      </Alert>
      {data.speakers.length > 0 ? (
        <>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Speaker</Table.Th>
                <Table.Th>Channel</Table.Th>
                <Table.Th>Uploads losing the name</Table.Th>
                <Table.Th>At risk</Table.Th>
                <Table.Th>Named in</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody className="tabular-nums">
              {data.speakers.map((s) => (
                <Table.Tr key={s.id}>
                  <Table.Td>
                    <Link
                      to="/dashboard/channels/$channelId/speakers"
                      params={{ channelId: s.channelId }}
                      className="text-brand hover:underline"
                    >
                      {s.name}
                    </Link>
                  </Table.Td>
                  <Table.Td>{s.channelName}</Table.Td>
                  <Table.Td>{s.losing.toLocaleString()}</Table.Td>
                  <Table.Td>{s.atRisk.toLocaleString()}</Table.Td>
                  <Table.Td>{counted(s.total, 'upload')}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Pagination total={data.pages} value={page} onChange={setPage} />
        </>
      ) : null}
    </div>
  );
}

function Results({ runs }: { runs: Run[] }) {
  const [chosenRun, setChosenRun] = useState<string | null>(null);
  const [chosenStatus, setChosenStatus] = useState<Status | null>(null);
  const run = runs.find((r) => r.runId === chosenRun) ?? runs[0];
  if (!run) return null;

  const statuses = (Object.keys(STATUS_LABELS) as Status[]).filter(
    (s) => run.counts[s] > 0,
  );
  // What needs a person first.
  const status =
    statuses.find((s) => s === chosenStatus) ??
    (['held_back', 'failed'] as const).find((s) => run.counts[s] > 0) ??
    statuses[0];
  if (!status) return null;

  return (
    <Section
      title="Results"
      aside={
        <Select
          label="Run"
          wrapperClassName="min-w-0 max-w-full"
          className="max-w-full"
          value={run.runId}
          onChange={setChosenRun}
          data={runs.map((r) => ({
            value: r.runId,
            label: `${r.startedAt ? new Date(r.startedAt).toLocaleString() : ''} · ${modeLabel(r.mode)}${r.dryRun ? ' (dry run)' : ''}`,
          }))}
        />
      }
    >
      <SegmentedControl
        label="Outcome"
        value={status}
        onChange={(v) => setChosenStatus(v as Status)}
        data={statuses.map((s) => ({
          value: s,
          label: `${STATUS_LABELS[s]} (${run.counts[s].toLocaleString()})`,
        }))}
      />
      <ResultsTable
        key={`${run.runId}:${status}`}
        runId={run.runId}
        status={status}
      />
    </Section>
  );
}

function ResultsTable({ runId, status }: { runId: string; status: Status }) {
  const trpc = useTRPC();
  const [page, setPage] = useState(1);
  const { data } = useQuery({
    ...trpc.dashboard.admin.retranscribe.getUploads.queryOptions({
      runId,
      status,
      page,
    }),
    placeholderData: keepPreviousData,
  });
  const restore = useMutation(
    trpc.dashboard.admin.retranscribe.restore.mutationOptions({
      onSuccess: () =>
        showSuccess({
          message:
            'Restoring the Whisper transcript. Later runs will leave this upload alone unless you name it.',
        }),
      onError: (err) => showFailure({ message: err.message }),
    }),
  );
  if (!data) return null;
  const restorable = data.uploads.some((u) => u.restorable);

  return (
    <>
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Upload</Table.Th>
            <Table.Th>Channel</Table.Th>
            <Table.Th>Details</Table.Th>
            {restorable ? (
              <Table.Th>
                <span className="sr-only">Actions</span>
              </Table.Th>
            ) : null}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {data.uploads.map((upload) => (
            <Table.Tr key={upload.id}>
              <Table.Td>
                <UploadLink {...upload} />
              </Table.Td>
              <Table.Td>{upload.channelName}</Table.Td>
              <Table.Td>
                {upload.reason ?? <Stats stats={upload.stats} />}
              </Table.Td>
              {upload.restorable ? (
                <Table.Td>
                  <Button
                    size="xs"
                    variant="light"
                    loading={
                      restore.isPending &&
                      restore.variables?.uploadRecordId === upload.id
                    }
                    onClick={() =>
                      restore.mutate({ uploadRecordId: upload.id })
                    }
                  >
                    Restore Whisper&apos;s
                  </Button>
                </Table.Td>
              ) : null}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Pagination total={data.pages} value={page} onChange={setPage} />
    </>
  );
}

function UploadLink(upload: {
  id: string;
  title: string | null;
  channelId: string;
}) {
  return (
    <Link
      to="/dashboard/channels/$channelId/uploads/$uploadId"
      params={{ channelId: upload.channelId, uploadId: upload.id }}
      className="text-brand hover:underline"
    >
      {upload.title || 'Untitled'}
    </Link>
  );
}

function Stats({ stats }: { stats: Record<string, unknown> | null }) {
  // A full reprocess makes a new transcript, so only the lengths compare.
  if (typeof stats?.matched !== 'number') {
    return typeof stats?.newWords === 'number'
      ? `${Number(stats.newWords).toLocaleString()} words; the old transcript had ${Number(stats.oldWords).toLocaleString()}`
      : '–';
  }
  const annotations = Number(stats.annotations ?? 0);
  const lost = Number(stats.lost ?? 0);
  return `${Math.round(stats.matched * 100)}% of the old words match · ${annotations - lost} of ${annotations} annotations kept`;
}

function Speeds() {
  const trpc = useTRPC();
  const [page, setPage] = useState(1);
  const { data } = useQuery({
    ...trpc.dashboard.admin.retranscribe.getSpeeds.queryOptions({ page }),
    placeholderData: keepPreviousData,
  });
  if (!data) return null;
  const { engines, uploads, summary } = data;

  return (
    <Section
      title="Speed"
      description="How much faster than real time each model works: 60× does an hour of audio in a minute. Recognition is getting the words and their timings. The whole job also covers downloading and, except for “new words only”, finding the speakers."
    >
      {engines.length === 0 ? (
        <Text size="sm" c="dimmed">
          No transcriptions have been timed yet.
        </Text>
      ) : (
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Model</Table.Th>
              <Table.Th>Work</Table.Th>
              <Table.Th>GPU</Table.Th>
              <Table.Th>Runs</Table.Th>
              <Table.Th>Audio</Table.Th>
              <Table.Th>Recognition</Table.Th>
              <Table.Th>Whole job</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody className="tabular-nums">
            {engines.map((e) => (
              <Table.Tr key={[e.engine, e.model, e.kind, e.gpu].join('|')}>
                <Table.Td>
                  {ENGINES[e.engine] ?? e.engine}
                  {e.model && e.model !== e.engine ? ` ${e.model}` : ''}
                </Table.Td>
                <Table.Td>{KINDS[e.kind]}</Table.Td>
                <Table.Td>{e.gpu ?? 'Unknown'}</Table.Td>
                <Table.Td>{e.runs.toLocaleString()}</Table.Td>
                <Table.Td>{duration(e.audioSeconds)}</Table.Td>
                <Table.Td>{times(e.wordsSpeed)}</Table.Td>
                <Table.Td>{times(e.jobSpeed)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}

      {summary.uploads > 0 ? (
        <>
          <Text size="sm">
            On {summary.uploads.toLocaleString()}{' '}
            {summary.uploads === 1 ? 'upload' : 'uploads'} that both models have
            done, Transcribe 2 was{' '}
            {summary.wordsSpeedup ? (
              <>
                <strong>{times(summary.wordsSpeedup)}</strong> as fast at
                recognition
              </>
            ) : null}
            {summary.wordsSpeedup && summary.jobSpeedup ? ' and ' : null}
            {summary.jobSpeedup ? (
              <>
                <strong>{times(summary.jobSpeedup)}</strong> as fast at the
                whole job
              </>
            ) : null}
            .
          </Text>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Upload</Table.Th>
                <Table.Th>Length</Table.Th>
                <Table.Th>Whisper recognition</Table.Th>
                <Table.Th>Transcribe 2 recognition</Table.Th>
                <Table.Th>Whisper job</Table.Th>
                <Table.Th>Transcribe 2 job</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody className="tabular-nums">
              {uploads.map((u) => (
                <Table.Tr key={u.id}>
                  <Table.Td>
                    <UploadLink {...u} />
                  </Table.Td>
                  <Table.Td>{duration(u.audioSeconds)}</Table.Td>
                  <Table.Td>{duration(u.whisperWordsSeconds)}</Table.Td>
                  <Table.Td>
                    {duration(u.cohereTranscribe2WordsSeconds)}
                  </Table.Td>
                  <Table.Td>{duration(u.whisperJobSeconds)}</Table.Td>
                  <Table.Td>
                    {duration(u.cohereTranscribe2JobSeconds)}
                    {u.afterKind === 'reword' ? ' (words only)' : ''}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Pagination total={data.pages} value={page} onChange={setPage} />
        </>
      ) : null}
    </Section>
  );
}

import { Combobox } from '@base-ui/react/combobox';
import { IconCheck, IconCopy, IconRefresh, IconX } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { TRPCClientError } from '@trpc/client';
import type { CSSProperties, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDebounce } from 'use-debounce';
import { z } from 'zod';

import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  InputWrapper,
  Loader,
  Radio,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@/components/ui';
import { controlClasses } from '@/components/ui/input';
import { showFailure } from '@/components/ui/notifications';
import { useCopied } from '@/hooks/use-copied';
import { idTranslator } from '@/schemas/common';
import { trpcClient, useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';

// Inline replacement for Mantine's <Code> — a styled inline code element.
function Code({
  children,
  style,
}: {
  children: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <code
      className="text-primary rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[0.85em] dark:bg-zinc-800"
      style={style}
    >
      {children}
    </code>
  );
}

// Async single-select upload picker (replaces Mantine's searchable Select).
// Built on Base UI's Combobox: server-side search (filter disabled), the parent
// owns the query text via `onSearchChange` and the option list via `data`.
function UploadSelect({
  label,
  placeholder,
  data,
  value,
  onChange,
  onSearchChange,
  nothingFoundMessage,
}: {
  label: string;
  placeholder: string;
  data: Array<{ value: string; label: string }>;
  value: string | null;
  onChange: (value: string | null) => void;
  onSearchChange: (value: string) => void;
  nothingFoundMessage: ReactNode;
}) {
  const selected = data.find((o) => o.value === value) ?? null;
  return (
    <InputWrapper label={label}>
      <Combobox.Root
        items={data}
        value={selected}
        // We feed already server-filtered items, so disable client filtering.
        filter={null}
        itemToStringValue={(item: { value: string; label: string }) =>
          item.label
        }
        onValueChange={(item: { value: string; label: string } | null) =>
          onChange(item?.value ?? null)
        }
        onInputValueChange={(next: string) => onSearchChange(next)}
      >
        <div className="relative">
          <Combobox.Input
            placeholder={placeholder}
            className={cn(controlClasses(), 'pr-8')}
          />
          {value ? (
            <Combobox.Clear
              aria-label="Clear"
              onClick={() => {
                onChange(null);
                onSearchChange('');
              }}
              className="text-muted hover:text-primary absolute inset-y-0 right-0 flex items-center pr-3 transition-colors"
            >
              <IconX size={16} />
            </Combobox.Clear>
          ) : null}
        </div>
        <Combobox.Portal>
          <Combobox.Positioner sideOffset={4} className="z-50">
            <Combobox.Popup className="border-fancy-pants max-h-64 w-[var(--anchor-width)] overflow-y-auto rounded-lg bg-white p-1 shadow-lg dark:bg-zinc-900">
              <Combobox.Empty className="text-secondary px-3 py-2 text-sm empty:hidden">
                {nothingFoundMessage}
              </Combobox.Empty>
              <Combobox.List>
                {(item: { value: string; label: string }) => (
                  <Combobox.Item
                    key={item.value}
                    value={item}
                    className="text-primary data-[highlighted]:bg-brand/10 flex cursor-default items-center rounded px-3 py-1.5 text-sm"
                  >
                    {item.label}
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </InputWrapper>
  );
}

// Free-form tag input (replaces Mantine's TagsInput). Type a model id and press
// Enter to add; deduped and capped at `maxTags`.
function ModelsInput({
  label,
  description,
  placeholder,
  value,
  onChange,
  maxTags,
}: {
  label: string;
  description?: string;
  placeholder?: string;
  value: string[];
  onChange: (value: string[]) => void;
  maxTags?: number;
}) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const v = draft.trim();
    if (
      v &&
      !value.includes(v) &&
      (maxTags === undefined || value.length < maxTags)
    ) {
      onChange([...value, v]);
    }
    setDraft('');
  };
  return (
    <InputWrapper label={label} description={description}>
      <div
        className={cn(
          controlClasses(),
          'flex min-h-10 flex-wrap items-center gap-1',
        )}
      >
        {value.map((tag) => (
          <span
            key={tag}
            className="bg-brand/10 text-brand flex items-center gap-1 rounded py-0.5 pr-1 pl-2 text-xs dark:text-indigo-300"
          >
            {tag}
            <button
              type="button"
              aria-label={`Remove ${tag}`}
              onClick={() => onChange(value.filter((t) => t !== tag))}
              className="hover:bg-brand/20 rounded p-0.5"
            >
              <IconX size={12} />
            </button>
          </span>
        ))}
        <input
          value={draft}
          placeholder={value.length === 0 ? placeholder : undefined}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            } else if (
              e.key === 'Backspace' &&
              draft === '' &&
              value.length > 0
            ) {
              onChange(value.slice(0, -1));
            }
          }}
          onBlur={add}
          className="text-primary placeholder:text-muted min-w-16 flex-1 bg-transparent text-sm outline-none"
        />
      </div>
    </InputWrapper>
  );
}

// URL is the source of truth — task + uploadId + a comma-separated model
// list are all queryable, so the eval state survives refresh and is
// shareable. `models` stays as the raw CSV string (no zod transform) so
// TanStack Router's typed Link/navigate accept the same shape they emit.
// We split on commas inside the component where it's used as an array.
const searchSchema = z.object({
  uploadId: z.string().optional(),
  task: z.enum(['annotate', 'summarize']).catch('annotate'),
  annotationStrategy: z.enum(['markdown', 'span-edits']).catch('markdown'),
  models: z.string().optional(),
  // Per-call override of the activity's default output cap. Use when
  // routing to providers with tighter limits (DeepSeek v3.x = 8K-16K) —
  // OpenRouter rejects requests whose `max_tokens` exceeds the model's
  // cap before they ever run.
  maxTokens: z.coerce.number().int().positive().max(131072).optional(),
});

function parseModels(csv: string | undefined): string[] {
  return (csv ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
}

export const Route = createFileRoute('/_main/dashboard/admin_/llm-eval')({
  component: LlmEvalPage,
  validateSearch: searchSchema,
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
  loader: () => ({
    backNavigation: { label: 'Admin', to: '/dashboard/admin' },
  }),
});

// Tasks the eval supports today. Both feed the same chosen models — admins
// pick which one they're benchmarking via the radio above the chip input.
const TASK_LABELS: Record<'annotate' | 'summarize', string> = {
  annotate: 'Annotate (outline + scripture + keyword)',
  summarize: 'Summarize (display + search summaries)',
};

type AnnotationItem = {
  paragraphId: string;
  kind: 'OUTLINE' | 'BIBLE' | 'KEYWORD';
  startWord: number | null;
  endWord: number | null;
  rawSpan: string | null;
  metadata: Record<string, unknown>;
};

type SentPrompt = { system: string; user: string };

type AnnotationStrategy = 'markdown' | 'span-edits';
const STRATEGY_LABELS: Record<AnnotationStrategy, string> = {
  markdown: 'Full transcript (production)',
  'span-edits': 'Source-span edits + targeted repair (experimental)',
};
type EditError = { reason: string; slot?: string; at?: string; text?: string };
type EditDiagnostics = {
  valid: boolean;
  initialErrors: EditError[];
  errors: EditError[];
  repairAttempted: boolean;
  repairPrompt?: SentPrompt;
  repairResponseText?: string;
};

type SkippedItem = {
  paragraphId: string;
  paragraphOrder: number;
  kind: 'BIBLE' | 'KEYWORD';
  span: string;
  metadata: Record<string, unknown>;
  reason: 'not_found' | 'invalid_metadata';
};

type AnnotateOk = {
  status: 'ok';
  task: 'annotate';
  annotationStrategy: AnnotationStrategy;
  editDiagnostics: EditDiagnostics | null;
  annotations: AnnotationItem[];
  stats: {
    paragraphs: number;
    outline: number;
    bible: number;
    keyword: number;
    skipped: number;
    durationMs: number;
    promptTokens: number | null;
    completionTokens: number | null;
    costUsd: number | null;
  };
  prompt: SentPrompt;
  responseText?: string;
  skippedItems?: SkippedItem[];
};

type SummarizeOk = {
  status: 'ok';
  task: 'summarize';
  summary: string;
  searchSummary: string;
  stats: {
    durationMs: number;
    promptTokens: number | null;
    completionTokens: number | null;
    summaryLength: number;
    searchSummaryLength: number;
    costUsd: number | null;
  };
  prompt: SentPrompt;
  responseText?: string;
};

type ResultState =
  | { status: 'pending' }
  | AnnotateOk
  | SummarizeOk
  | { status: 'error'; error: string }
  | { status: 'cancelled' };

function LlmEvalPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();

  // Local mutable copy of the URL state. Writing to the URL on every
  // keystroke would re-mount the upload selector; instead we sync up the
  // URL when the user actually triggers a run.
  const [task, setTask] = useState<'annotate' | 'summarize'>(search.task);
  const [annotationStrategy, setAnnotationStrategy] =
    useState<AnnotationStrategy>(search.annotationStrategy);
  // Default to the production annotate model when no URL state — admins land
  // on the page already able to run a baseline comparison with one click.
  const [models, setModels] = useState<string[]>(() => {
    const fromUrl = parseModels(search.models);
    return fromUrl.length > 0 ? fromUrl : ['openai/gpt-6-luna'];
  });
  const [uploadId, setUploadId] = useState<string | undefined>(search.uploadId);
  const [maxTokens, setMaxTokens] = useState<number | undefined>(
    search.maxTokens,
  );
  const [uploadSearch, setUploadSearch] = useState('');
  const [debouncedUploadSearch] = useDebounce(uploadSearch, 200);

  // Upload picker — reuse the `search.hybridSearch` (lc_media_v1) procedure the
  // main search page uses. The hits come back with base58-encoded upload ids; we
  // decode them to UUIDs before storing so the page's URL search param stays
  // UUID-shaped (the dashboard convention).
  // User-driven query: fires only when the admin types in the picker.
  // Disable automatic refresh — once results land, refocusing the
  // window or reconnecting shouldn't re-issue the same search.
  const uploadSearchQuery = useQuery({
    ...trpc.search.hybridSearch.queryOptions({
      q: debouncedUploadSearch,
      limit: 20,
    }),
    enabled: debouncedUploadSearch.length >= 2,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
  });

  // Pre-populate the upload picker label when a uploadId is supplied
  // in the URL (the search procedure is keyword-only, so it can't
  // resolve an id directly). Also feeds the result cards their
  // paragraph source-of-record. User-driven (upload selection) — no
  // auto-refresh.
  const uploadQuery = useQuery({
    ...trpc.dashboard.admin.getUploadForEval.queryOptions({
      uploadRecordId: uploadId ?? '',
    }),
    enabled: !!uploadId,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
  });

  const uploadOptions = useMemo(() => {
    const items = (uploadSearchQuery.data?.items ?? []) as Array<{
      id: string;
      title?: string | null;
      channel?: { name?: string | null } | null;
    }>;
    const fromSearch = items.map((u) => ({
      // search.hybridSearch ids are base58-encoded; decode so the
      // Select's value (and the URL search param it backs) is UUID.
      value: idTranslator.validate(u.id) ? idTranslator.toUUID(u.id) : u.id,
      label: u.title
        ? `${u.title}${u.channel?.name ? ` — ${u.channel.name}` : ''}`
        : `Untitled${u.channel?.name ? ` — ${u.channel.name}` : ''}`,
    }));
    // Make sure the currently-selected upload always has a label,
    // even when it's outside the current search results.
    if (uploadId && uploadQuery.data) {
      const already = fromSearch.find((o) => o.value === uploadId);
      if (!already) {
        fromSearch.unshift({
          value: uploadId,
          label: `${uploadQuery.data.title ?? 'Untitled'} — ${uploadQuery.data.channelName}`,
        });
      }
    }
    return fromSearch;
  }, [uploadSearchQuery.data, uploadQuery.data, uploadId]);

  // Per-model state map. Each model has its own pending/ok/error entry
  // so fast models render as soon as they resolve; slow models keep
  // their card in the loading state without blocking the rest.
  const [resultsByModel, setResultsByModel] = useState<
    Map<string, ResultState>
  >(new Map());

  // One AbortController per in-flight model run. Aborting closes that run's
  // request, and the server aborts its LLM call with it (so a cancelled run
  // stops billing). A newer run of the same model replaces (and aborts) the
  // older one, whose late result is then ignored.
  const controllersRef = useRef(new Map<string, AbortController>());

  const setModelState = useCallback((model: string, state: ResultState) => {
    setResultsByModel((prev) => {
      const next = new Map(prev);
      next.set(model, state);
      return next;
    });
  }, []);

  const cancelOne = useCallback((model: string) => {
    controllersRef.current.get(model)?.abort();
  }, []);

  const cancelAll = useCallback(() => {
    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
  }, []);

  // Leaving the page cancels whatever is still running.
  useEffect(() => cancelAll, [cancelAll]);

  const isAnyPending = useMemo(
    () =>
      Array.from(resultsByModel.values()).some((r) => r.status === 'pending'),
    [resultsByModel],
  );

  const canRun =
    !!uploadId && models.length > 0 && !isAnyPending && !!uploadQuery.data;

  // Run a single model: flip its card to pending, fire the mutation,
  // settle the card on completion. Extracted so per-card retry buttons
  // can re-trigger one model independently of the rest.
  const runOne = useCallback(
    async (model: string) => {
      if (!uploadId) return;
      controllersRef.current.get(model)?.abort();
      const controller = new AbortController();
      controllersRef.current.set(model, controller);
      const isCurrent = () => controllersRef.current.get(model) === controller;
      setModelState(model, { status: 'pending' });
      try {
        // The vanilla client, not useMutation: mutateAsync takes no signal.
        const res = await trpcClient.dashboard.admin.evaluateLlmModel.mutate(
          {
            uploadRecordId: uploadId,
            task,
            annotationStrategy,
            model,
            maxTokens,
          },
          { signal: controller.signal },
        );
        if (isCurrent()) setModelState(model, { status: 'ok', ...res });
      } catch (err) {
        if (!isCurrent()) return;
        if (controller.signal.aborted) {
          setModelState(model, { status: 'cancelled' });
          return;
        }
        const raw = err instanceof Error ? err.message : String(err);
        // A tRPC error from the procedure carries `data`. A body that isn't
        // JSON at all (e.g. a proxy's HTML error page) fails to parse instead;
        // other data-less errors (dropped connection, abort) keep their message.
        const message =
          err instanceof TRPCClientError &&
          !err.data &&
          err.cause instanceof SyntaxError
            ? `The server sent back a non-JSON response, likely a proxy error page (${raw})`
            : raw;
        setModelState(model, { status: 'error', error: message });
        showFailure({ message: `${model}: ${message}` });
      } finally {
        if (isCurrent()) controllersRef.current.delete(model);
      }
    },
    [uploadId, task, annotationStrategy, maxTokens, setModelState],
  );

  async function run() {
    if (!uploadId || models.length === 0) return;
    // Sync URL so the eval is shareable / refresh-safe.
    navigate({
      to: '.',
      search: {
        uploadId,
        task,
        annotationStrategy,
        models: models.join(','),
        maxTokens,
      },
      replace: true,
    });
    // Seed pending state for every selected model so each card renders
    // immediately with a loader, then fires its own async fetch.
    const initial = new Map<string, ResultState>();
    for (const m of models) initial.set(m, { status: 'pending' });
    setResultsByModel(initial);
    await Promise.all(models.map((model) => runOne(model)));
  }

  const paragraphs = uploadQuery.data?.paragraphs ?? [];
  const paragraphsById = useMemo(() => {
    const map = new Map<string, { id: string; order: number; text: string }>();
    for (const p of paragraphs) map.set(p.id, p);
    return map;
  }, [paragraphs]);

  // Stable ordering for the result grid — follow the models list the
  // admin typed, so reruns with the same models don't reshuffle cards.
  const orderedResults = useMemo(
    () =>
      Array.from(resultsByModel.entries()).sort(([a], [b]) => {
        const ai = models.indexOf(a);
        const bi = models.indexOf(b);
        if (ai === -1 && bi === -1) return a.localeCompare(b);
        if (ai === -1) return 1;
        if (bi === -1) return -1;
        return ai - bi;
      }),
    [resultsByModel, models],
  );

  // Every model in a run gets the same system + user content (task
  // scoped, not model scoped), so use the first successful result's
  // prompt for the global Copy button.
  const sharedPrompt = useMemo<SentPrompt | null>(() => {
    for (const [, state] of orderedResults) {
      if (state.status === 'ok') return state.prompt;
    }
    return null;
  }, [orderedResults]);

  return (
    <div className="w-full">
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2.5">
          <Title order={1}>LLM model evaluation</Title>
          <Text c="dimmed" size="sm">
            Runs annotation or summary evaluation against the chosen upload and
            models in parallel and shows parsed outputs side by side. Annotation
            defaults to the production pipeline; source-span edits are
            experimental. Read-only — does not persist results to the upload's
            stored summary / annotations.
          </Text>
        </div>

        <div className="border-fancy-pants overflow-hidden rounded-xl bg-white p-4 dark:bg-zinc-900">
          <div className="flex flex-col gap-4">
            <UploadSelect
              label="Upload"
              placeholder="Search by title (min 2 chars)…"
              data={uploadOptions}
              value={uploadId ?? null}
              onChange={(v) => setUploadId(v ?? undefined)}
              onSearchChange={setUploadSearch}
              nothingFoundMessage={
                debouncedUploadSearch.length < 2
                  ? 'Type at least 2 characters…'
                  : uploadSearchQuery.isFetching
                    ? 'Searching…'
                    : 'No uploads matched'
              }
            />

            <Radio.Group
              label="Task"
              value={task}
              onChange={(v) =>
                setTask((v as 'annotate' | 'summarize') ?? 'annotate')
              }
            >
              <div className="mt-2.5 flex flex-col gap-2.5">
                <Radio value="annotate" label={TASK_LABELS.annotate} />
                <Radio value="summarize" label={TASK_LABELS.summarize} />
              </div>
            </Radio.Group>

            {task === 'annotate' ? (
              <Radio.Group
                label="Annotation strategy"
                value={annotationStrategy}
                onChange={(v) => setAnnotationStrategy(v as AnnotationStrategy)}
              >
                <div className="mt-2.5 flex flex-col gap-2.5">
                  <Radio value="markdown" label={STRATEGY_LABELS.markdown} />
                  <Radio
                    value="span-edits"
                    label={STRATEGY_LABELS['span-edits']}
                  />
                  <Text size="xs" c="dimmed">
                    Full transcript returns annotated markdown. Source-span
                    edits use exact source text and at most one targeted repair;
                    invalid results are rejected.
                  </Text>
                </div>
              </Radio.Group>
            ) : null}

            <ModelsInput
              label="OpenRouter models"
              description="Free-form OpenRouter model ids. Defaults to openai/gpt-6-luna (our production annotate model). Add others like openai/gpt-5.4, google/gemini-2.5-pro, etc. to A/B-compare. Press Enter to add."
              placeholder="Type a model id and press Enter…"
              value={models}
              onChange={setModels}
              maxTags={8}
            />

            <TextInput
              type="number"
              label="Max output tokens"
              description="Override the per-call output cap. Leave blank to use the activity default (annotate: 32768, summarize: 16384). Lower for providers with tighter caps — DeepSeek v3.x rejects calls asking for more than 8K-16K output."
              placeholder="Default"
              value={maxTokens?.toString() ?? ''}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                const n = raw === '' ? undefined : Number(raw);
                setMaxTokens(
                  typeof n === 'number' && Number.isFinite(n) ? n : undefined,
                );
              }}
              min={1}
              max={131072}
              step={1024}
            />

            <div className="flex flex-wrap items-center justify-end gap-4">
              {isAnyPending ? (
                <Button variant="outline" color="gray" onClick={cancelAll}>
                  Cancel all
                </Button>
              ) : null}
              <Button onClick={run} disabled={!canRun} loading={isAnyPending}>
                Run evaluation
              </Button>
            </div>
          </div>
        </div>

        {orderedResults.length > 0 ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-start gap-2.5">
              <Title order={3}>Results</Title>
              {uploadQuery.data ? (
                <Text c="dimmed" size="sm">
                  {uploadQuery.data.title ?? '(no title)'} —{' '}
                  {uploadQuery.data.channelName}
                </Text>
              ) : null}
              {sharedPrompt ? <CopyPromptButton prompt={sharedPrompt} /> : null}
            </div>
            <div
              className={cn(
                'grid gap-4',
                orderedResults.length === 1
                  ? 'grid-cols-1'
                  : orderedResults.length >= 3
                    ? 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
                    : 'grid-cols-1 md:grid-cols-2',
              )}
            >
              {orderedResults.map(([model, state]) => (
                <div key={model}>
                  <ResultCard
                    model={model}
                    state={state}
                    paragraphs={paragraphs}
                    paragraphsById={paragraphsById}
                    onRetry={() => void runOne(model)}
                    onCancel={() => cancelOne(model)}
                  />
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ResultCard({
  model,
  state,
  paragraphs,
  paragraphsById,
  onRetry,
  onCancel,
}: {
  model: string;
  state: ResultState;
  paragraphs: Array<{ id: string; order: number; text: string }>;
  paragraphsById: Map<string, { id: string; order: number; text: string }>;
  onRetry: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      style={{ height: '100%' }}
      className="border-fancy-pants overflow-hidden rounded-xl bg-white p-4 dark:bg-zinc-900"
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-nowrap items-start justify-between gap-4">
          <div
            style={{ flex: 1, minWidth: 0 }}
            className="flex flex-col gap-[0px]"
          >
            <Code>{model}</Code>
            {state.status === 'ok' ? (
              <div className="mt-2.5 flex flex-wrap items-center justify-start gap-2.5">
                <Badge variant="light">
                  {Math.round(state.stats.durationMs / 100) / 10}s
                </Badge>
                {state.stats.promptTokens != null ? (
                  <Tooltip label="Total prompt tokens across initial and any repair calls">
                    <Badge variant="light" color="gray">
                      in {state.stats.promptTokens.toLocaleString()}
                    </Badge>
                  </Tooltip>
                ) : null}
                {state.stats.completionTokens != null ? (
                  <Tooltip label="Total completion tokens across initial and any repair calls">
                    <Badge variant="light" color="gray">
                      out {state.stats.completionTokens.toLocaleString()}
                    </Badge>
                  </Tooltip>
                ) : null}
                {state.stats.costUsd != null ? (
                  <Tooltip label="OpenRouter-reported total USD cost across initial and any repair calls">
                    <Badge variant="light" color="green">
                      {formatUsd(state.stats.costUsd)}
                    </Badge>
                  </Tooltip>
                ) : null}
              </div>
            ) : state.status === 'error' ? (
              <Badge variant="light" color="red" className="mt-2.5">
                Failed
              </Badge>
            ) : state.status === 'cancelled' ? (
              <Badge variant="light" color="gray" className="mt-2.5">
                Cancelled
              </Badge>
            ) : (
              <Badge variant="light" color="blue" className="mt-2.5">
                Running…
              </Badge>
            )}
          </div>
          <div className="flex flex-nowrap items-center justify-start gap-[6px]">
            {state.status === 'ok' && state.responseText ? (
              <CopyOutputButton responseText={state.responseText} />
            ) : null}
            {state.status === 'pending' ? (
              <Tooltip label="Cancel this model">
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  onClick={onCancel}
                  aria-label="Cancel"
                >
                  <IconX size={16} />
                </ActionIcon>
              </Tooltip>
            ) : (
              <Tooltip label="Re-run this model">
                <ActionIcon
                  variant={state.status === 'error' ? 'filled' : 'subtle'}
                  color={state.status === 'error' ? 'red' : 'gray'}
                  onClick={onRetry}
                  aria-label="Retry"
                >
                  <IconRefresh size={16} />
                </ActionIcon>
              </Tooltip>
            )}
          </div>
        </div>

        {state.status === 'pending' ? (
          <div className="flex flex-wrap items-center justify-center gap-4 py-4">
            <Loader size="sm" />
          </div>
        ) : state.status === 'error' ? (
          <Alert color="red" variant="light">
            <Code style={{ whiteSpace: 'pre-wrap' }}>{state.error}</Code>
          </Alert>
        ) : state.status === 'cancelled' ? (
          <Text size="sm" c="dimmed">
            Cancelled. Re-run to try again.
          </Text>
        ) : state.task === 'summarize' ? (
          <div className="flex flex-col gap-3">
            <SectionLabel label="Summary" />
            <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
              {state.summary}
            </Text>
            <SectionLabel label="Search summary" muted />
            <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
              {state.searchSummary}
            </Text>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <Badge variant="light" color="gray">
                {STRATEGY_LABELS[state.annotationStrategy]}
              </Badge>
              {state.editDiagnostics ? (
                <>
                  <Badge
                    variant="light"
                    color={state.editDiagnostics.valid ? 'green' : 'red'}
                  >
                    {state.editDiagnostics.valid ? 'Valid' : 'Rejected'}
                  </Badge>
                  <Badge
                    variant="light"
                    color={
                      state.editDiagnostics.repairAttempted ? 'orange' : 'gray'
                    }
                  >
                    {state.editDiagnostics.repairAttempted
                      ? 'Targeted repair attempted'
                      : 'No repair attempted'}
                  </Badge>
                </>
              ) : null}
            </div>
            {state.editDiagnostics ? (
              <div className="flex flex-col gap-2.5">
                {state.editDiagnostics.repairPrompt ||
                state.editDiagnostics.repairResponseText != null ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    {state.editDiagnostics.repairPrompt ? (
                      <CopyPromptButton
                        prompt={state.editDiagnostics.repairPrompt}
                        label="Repair prompt"
                      />
                    ) : null}
                    {state.editDiagnostics.repairResponseText != null ? (
                      <CopyOutputButton
                        responseText={state.editDiagnostics.repairResponseText}
                        label="Copy repair output"
                      />
                    ) : null}
                  </div>
                ) : null}
                <EditErrors
                  label="Initial diagnostics"
                  errors={state.editDiagnostics.initialErrors}
                />
                <EditErrors
                  label="Remaining diagnostics"
                  errors={state.editDiagnostics.errors}
                />
                {!state.editDiagnostics.valid ? (
                  <Alert color="red" variant="light">
                    Edit result rejected. No annotations were accepted.
                  </Alert>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-start gap-2.5">
              <Badge variant="light">{state.stats.outline} outline</Badge>
              <Badge variant="light" color="indigo">
                {state.stats.bible} bible
              </Badge>
              <Badge variant="light" color="teal">
                {state.stats.keyword} keyword
              </Badge>
              {state.stats.skipped > 0 ? (
                <Tooltip
                  label={
                    state.editDiagnostics
                      ? 'Remaining structural diagnostics for the rejected edit batch'
                      : "Spans the LLM wrapped that we couldn't locate verbatim in the paragraph's word array"
                  }
                >
                  <Badge variant="light" color="orange">
                    {state.stats.skipped}{' '}
                    {state.editDiagnostics ? 'diagnostics' : 'skipped'}
                  </Badge>
                </Tooltip>
              ) : null}
            </div>
            {state.editDiagnostics?.valid !== false ? (
              <AnnotationsList
                annotations={state.annotations}
                paragraphs={paragraphs}
                paragraphsById={paragraphsById}
                skippedItems={state.skippedItems ?? []}
              />
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

// Format OpenRouter-reported call cost. Single-call spend is typically
// fractions of a cent, so dollar-level precision (`$0.01`) would render
// every cell as `$0.00`. Use four decimals once we're below a cent,
// two decimals otherwise.
function formatUsd(usd: number): string {
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

// Copy the exact system+user messages sent to the model to the clipboard.
// Format mirrors the chat-completions message list so the result can be
// pasted into an OpenAI / OpenRouter playground or another debugging
// tool. The 2-second "copied" feedback uses an icon swap, not a toast,
// since multiple cards' buttons can be clicked in close succession.
function CopyPromptButton({
  prompt,
  label = 'Prompt',
}: {
  prompt: SentPrompt;
  label?: string;
}) {
  const { copied, copy } = useCopied(2000);
  return (
    <Tooltip
      label={copied ? 'Copied!' : `Copy ${label.toLowerCase()} (system + user)`}
    >
      <Button
        size="xs"
        variant="light"
        color={copied ? 'green' : 'gray'}
        leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
        onClick={() =>
          copy(`[system]\n${prompt.system}\n\n[user]\n${prompt.user}\n`)
        }
      >
        {label}
      </Button>
    </Tooltip>
  );
}

// Copy the raw model response (the structured JSON it produced) to the
// clipboard. Pretty-printed when parseable so the JSON is readable;
// otherwise the raw text. Per-card because each model's output is
// distinct (the whole point of comparing models is to see their
// outputs side by side).
function CopyOutputButton({
  responseText,
  label = 'Copy output',
}: {
  responseText: string;
  label?: string;
}) {
  const { copied, copy } = useCopied(2000);
  return (
    <Tooltip label={copied ? 'Copied!' : label}>
      <ActionIcon
        variant="subtle"
        color={copied ? 'green' : 'gray'}
        onClick={() => {
          // Annotate output is markdown — copy verbatim. Summary output
          // is json_object; try a pretty-print pass and fall back to
          // raw text if the parse fails.
          let text = responseText;
          try {
            text = JSON.stringify(JSON.parse(responseText), null, 2);
          } catch {
            // Keep raw text — markdown / other non-JSON shape.
          }
          copy(text);
        }}
        aria-label={label}
      >
        {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
      </ActionIcon>
    </Tooltip>
  );
}

function EditErrors({ label, errors }: { label: string; errors: EditError[] }) {
  if (errors.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <SectionLabel label={label} muted />
      <ul className="text-secondary max-h-48 list-disc overflow-y-auto pl-5 text-xs">
        {errors.map((error, index) => (
          <li key={index} className="whitespace-pre-wrap">
            {error.reason}
            {error.slot ? ` · slot ${error.slot}` : ''}
            {error.at ? ` · ${error.at}` : ''}
            {error.text ? ` · ${error.text}` : ''}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SectionLabel({ label, muted }: { label: string; muted?: boolean }) {
  return (
    <Text
      size="xs"
      fw={600}
      c={muted ? 'dimmed' : undefined}
      className="uppercase"
    >
      {label}
    </Text>
  );
}

function AnnotationsList({
  annotations,
  paragraphs,
  paragraphsById,
  skippedItems,
}: {
  annotations: AnnotationItem[];
  paragraphs: Array<{ id: string; order: number; text: string }>;
  paragraphsById: Map<string, { id: string; order: number; text: string }>;
  skippedItems: SkippedItem[];
}) {
  // Group annotations by paragraph for in-context display.
  const byParagraph = useMemo(() => {
    const map = new Map<string, typeof annotations>();
    for (const a of annotations) {
      const list = map.get(a.paragraphId) ?? [];
      list.push(a);
      map.set(a.paragraphId, list);
    }
    return map;
  }, [annotations]);

  // Render only paragraphs that have at least one annotation — that's the
  // signal-to-noise ratio admins care about during eval. Keeps the card
  // scrollable instead of dumping the full transcript per model column.
  const annotated = paragraphs.filter((p) => byParagraph.has(p.id));

  if (annotated.length === 0 && skippedItems.length === 0) {
    return (
      <Text size="sm" c="dimmed" className="italic">
        Model returned no annotations.
      </Text>
    );
  }

  return (
    <div
      style={{ maxHeight: 500, overflowY: 'auto' }}
      className="flex flex-col gap-4"
    >
      {annotated.map((p) => {
        const items = byParagraph.get(p.id) ?? [];
        const outlines = items.filter((a) => a.kind === 'OUTLINE');
        const inlines = items.filter(
          (a) => a.kind === 'BIBLE' || a.kind === 'KEYWORD',
        );
        const paragraph = paragraphsById.get(p.id);
        const preview = paragraph
          ? paragraph.text.slice(0, 140) +
            (paragraph.text.length > 140 ? '…' : '')
          : `[paragraph ${p.order}]`;
        return (
          <div key={p.id} className="flex flex-col gap-[4px]">
            {outlines.map((o) => {
              const meta = o.metadata as { level?: number; title?: string };
              // Stable key from the heading's content + level. Same paragraph
              // can in principle have multiple headings; the (paragraphId,
              // level, title) tuple is unique in practice.
              const key = `o-${p.id}-${meta.level ?? '?'}-${meta.title ?? ''}`;
              return (
                <div
                  key={key}
                  className="flex flex-nowrap items-center justify-start gap-[6px]"
                >
                  <Badge size="xs" variant="filled" color="gray">
                    H{meta.level ?? '?'}
                  </Badge>
                  <Text size="sm" fw={600}>
                    {meta.title ?? '(no title)'}
                  </Text>
                </div>
              );
            })}
            <Text size="xs" c="dimmed">
              ¶{p.order}: {preview}
            </Text>
            {inlines.map((a) => {
              const isBible = a.kind === 'BIBLE';
              const meta = a.metadata as {
                book?: string;
                chapter?: number;
                verse?: number;
                endChapter?: number;
                endVerse?: number;
              };
              const refLabel = isBible
                ? `${meta.book ?? '?'} ${meta.chapter ?? '?'}${
                    meta.verse != null ? `:${meta.verse}` : ''
                  }${meta.endVerse != null ? `-${meta.endVerse}` : ''}${
                    meta.endChapter != null ? `–${meta.endChapter}` : ''
                  }`
                : 'keyword';
              // Word offsets are guaranteed to be set for inline kinds and
              // unique within a paragraph (we never insert overlapping
              // spans), so (paragraphId, kind, startWord) is a stable key.
              const key = `i-${a.paragraphId}-${a.kind}-${a.startWord}`;
              return (
                <div
                  key={key}
                  className="flex flex-nowrap items-baseline justify-start gap-[6px]"
                >
                  <Badge
                    size="xs"
                    variant="light"
                    color={isBible ? 'indigo' : 'teal'}
                  >
                    {refLabel}
                  </Badge>
                  <Text size="sm">
                    <em>"{a.rawSpan}"</em>
                  </Text>
                </div>
              );
            })}
          </div>
        );
      })}
      {skippedItems.length > 0 ? (
        // Skipped inline annotations — model emitted them but we
        // couldn't materialize them (span not found in paragraph after
        // exact + fuzzy match, or bible metadata failed validation).
        // Rendered in the same scrolling container, after the matched
        // annotations, so the admin can scroll one list to see both.
        <div className="flex flex-col gap-2.5">
          <SectionLabel label="Skipped" muted />
          {skippedItems.map((item, idx) => {
            const paragraph = paragraphsById.get(item.paragraphId);
            const preview = paragraph
              ? paragraph.text.slice(0, 120) +
                (paragraph.text.length > 120 ? '…' : '')
              : `[paragraph ${item.paragraphOrder}]`;
            const isBible = item.kind === 'BIBLE';
            const meta = item.metadata as {
              book?: string | null;
              chapter?: number | null;
              verse?: number | null;
              endChapter?: number | null;
              endVerse?: number | null;
            };
            const refLabel = isBible
              ? `${meta.book ?? '?'} ${meta.chapter ?? '?'}${
                  meta.verse != null ? `:${meta.verse}` : ''
                }${meta.endVerse != null ? `-${meta.endVerse}` : ''}${
                  meta.endChapter != null ? `–${meta.endChapter}` : ''
                }`
              : 'keyword';
            const key = `s-${item.paragraphId}-${item.kind}-${idx}-${item.span.slice(0, 24)}`;
            return (
              <div key={key} className="flex flex-col gap-[2px]">
                <div className="flex flex-nowrap items-baseline justify-start gap-[6px]">
                  <Badge size="xs" variant="light" color="orange">
                    {refLabel}
                  </Badge>
                  <Text size="sm">
                    <em>"{item.span}"</em>
                  </Text>
                  <Tooltip
                    label={
                      item.reason === 'not_found'
                        ? "Couldn't locate this span in the paragraph (exact + fuzzy both missed)"
                        : 'Bible metadata failed validation (missing book or chapter, or unparseable values)'
                    }
                  >
                    <Badge size="xs" variant="outline" color="orange">
                      {item.reason === 'not_found' ? 'not found' : 'bad meta'}
                    </Badge>
                  </Tooltip>
                </div>
                <Text size="xs" c="dimmed">
                  ¶{item.paragraphOrder}: {preview}
                </Text>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

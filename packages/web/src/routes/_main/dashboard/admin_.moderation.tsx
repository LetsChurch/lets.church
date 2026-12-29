import { Combobox } from '@base-ui/react/combobox';
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconEyeOff,
  IconFlag,
  IconRefresh,
  IconRotate,
  IconSearch,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';
import {
  createFileRoute,
  Link,
  redirect,
  useLocation,
  useRouter,
} from '@tanstack/react-router';
import {
  type ColumnDef,
  type ColumnFiltersState,
  type ExpandedState,
  functionalUpdate,
  getCoreRowModel,
  type SortingState,
  type Table as TanStackTable,
  useReactTable,
} from '@tanstack/react-table';
import type { inferRouterOutputs } from '@trpc/server';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { DataTableView } from '@/components/dashboard/data-table';
import {
  ActionIcon,
  Badge,
  Button,
  type LcColor,
  Pagination,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
  Tooltip,
} from '@/components/ui';
import { modals } from '@/components/ui/confirm-modal';
import { controlClasses } from '@/components/ui/input';
import { showFailure, showSuccess } from '@/components/ui/notifications';
import {
  AREA_PROBABILITY_THRESHOLD,
  type ModerationKind,
  type ModerationSearch,
  moderationSearchSchema,
  type ModerationStatus,
  moderationStatusSchema,
} from '@/schemas/dashboard/moderation';
import { useTRPC } from '@/trpc/react';
import type { AppRouter } from '@/trpc/types';
import { cn } from '@/util/cn';
import { formatDate } from '@/util/format';

const STATUSES: ReadonlyArray<{ value: ModerationStatus; label: string }> = [
  { value: 'PENDING', label: 'Needs review' },
  { value: 'ACTIONED', label: 'Confirmed' },
  { value: 'DISMISSED', label: 'Dismissed' },
  { value: 'CLEAR', label: 'Clear' },
];

/** What the list procedures take, from the page's URL. */
function listInput(search: ModerationSearch) {
  const { kind: _kind, visibility: _visibility, ...filters } = search;
  return {
    ...filters,
    status: search.status ?? ('PENDING' as const),
    page: search.page ?? 1,
  };
}

function channelsInput({
  kind = 'uploads',
  status = 'PENDING',
}: ModerationSearch) {
  return { kind, status };
}

function uploadListInput(search: ModerationSearch) {
  return { ...listInput(search), visibility: search.visibility };
}

export const Route = createFileRoute('/_main/dashboard/admin_/moderation')({
  component: ModerationPage,
  validateSearch: (search: Record<string, unknown>): ModerationSearch =>
    moderationSearchSchema.parse(search),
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
  loaderDeps: ({ search }) => search,
  loader: async ({ context: { queryClient, trpc }, deps }) => {
    const { moderation } = trpc.dashboard.admin;
    await Promise.all([
      queryClient.ensureQueryData(
        moderation.areas.queryOptions({ kind: deps.kind ?? 'uploads' }),
      ),
      queryClient.ensureQueryData(
        moderation.channels.queryOptions(channelsInput(deps)),
      ),
      deps.kind === 'comments'
        ? queryClient.ensureQueryData(
            moderation.commentList.queryOptions(listInput(deps)),
          )
        : deps.kind === 'images'
          ? queryClient.ensureQueryData(
              moderation.imageList.queryOptions(listInput(deps)),
            )
          : queryClient.ensureQueryData(
              moderation.list.queryOptions(uploadListInput(deps)),
            ),
    ]);
    return {
      backNavigation: { label: 'Admin', to: '/dashboard/admin' },
    };
  },
});

type ModerationOutputs =
  inferRouterOutputs<AppRouter>['dashboard']['admin']['moderation'];
type Item = ModerationOutputs['list']['items'][number];
type CommentItem = ModerationOutputs['commentList']['items'][number];
type ImageItem = ModerationOutputs['imageList']['items'][number];
type ListData<TItem> = {
  items: TItem[];
  counts: Record<ModerationStatus, number>;
  pageSize: number;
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
  // Waiting counts for every queue, so the others' backlogs show too.
  const pendingUploads = useQuery(
    trpc.dashboard.admin.moderation.pendingCount.queryOptions(),
  );
  const pendingComments = useQuery(
    trpc.dashboard.admin.moderation.pendingCommentCount.queryOptions(),
  );
  const pendingImages = useQuery(
    trpc.dashboard.admin.moderation.pendingImageCount.queryOptions(),
  );
  const kinds: ReadonlyArray<{
    value: ModerationKind;
    label: string;
    pending?: number;
  }> = [
    { value: 'uploads', label: 'Uploads', pending: pendingUploads.data },
    { value: 'comments', label: 'Comments', pending: pendingComments.data },
    { value: 'images', label: 'Images', pending: pendingImages.data },
  ];

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Title order={1}>Moderation</Title>
        <Text c="dimmed">
          Uploads, comments and images are screened against the Terms and the
          Statement of Theology. Flagged ones wait here, uploads and comments
          with a second opinion from an LLM. Nothing is hidden until an admin
          acts.
        </Text>
      </div>

      <Tabs
        value={kind}
        onChange={(value) =>
          navigate({
            search: {
              kind:
                value === 'comments' || value === 'images' ? value : undefined,
            },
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

      {kind === 'comments' ? (
        <CommentQueue />
      ) : kind === 'images' ? (
        <ImageQueue />
      ) : (
        <UploadQueue />
      )}
    </div>
  );
}

/**
 * The search params being navigated to. `Route.useSearch()` lags until the
 * new list has loaded, so a second change made from it would undo the first.
 */
function useLatestSearch(): ModerationSearch {
  const rendered = Route.useSearch();
  const location = useLocation();
  return location.pathname === Route.fullPath
    ? moderationSearchSchema.parse(location.search)
    : rendered;
}

/** Change some of the filters, going back to the first page. */
function useSetFilters() {
  const navigate = Route.useNavigate();
  return (patch: ModerationSearch) =>
    navigate({
      search: (prev) => ({ ...prev, ...patch, page: undefined }),
      replace: true,
      resetScroll: false,
    });
}

/**
 * The search box's text, which reaches the URL shortly after typing stops.
 *
 * The rendered URL lags a navigation until its data has loaded, so this
 * follows navigations as they start. Otherwise a search still waiting could
 * undo one, or the box could keep text that no longer applies.
 */
function useSearchDraft() {
  const router = useRouter();
  const setFilters = useSetFilters();
  const { q = '', kind = 'uploads' } = Route.useSearch();
  const [draft, setDraft] = useState(q);
  const committed = useRef(q);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reset = (value: string) => {
    clearTimeout(timer.current);
    committed.current = value;
    setDraft(value);
  };

  useEffect(
    () =>
      router.subscribe('onBeforeNavigate', ({ toLocation }) => {
        const to = moderationSearchSchema.parse(toLocation.search);
        if (
          toLocation.pathname !== Route.fullPath ||
          (to.kind ?? 'uploads') !== kind
        ) {
          // Leaving this queue: don't pull the admin back to it.
          clearTimeout(timer.current);
        } else if ((to.q ?? '') !== committed.current) {
          // Not from typing here: the back button or a link.
          reset(to.q ?? '');
        }
      }),
    [router, kind],
  );
  useEffect(() => () => clearTimeout(timer.current), []);

  const type = (next: string) => {
    setDraft(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const query = next.trim();
      if (query === committed.current) return;
      committed.current = query;
      void setFilters({ q: query || undefined });
    }, 300);
  };

  return { draft, type, clear: () => reset('') };
}

const DECISION_OPTIONS = [
  { value: 'reject', label: 'Reject' },
  { value: 'review', label: 'Review' },
  { value: 'allow', label: 'Allow' },
] as const;

const LLM_OPTIONS = [
  ...DECISION_OPTIONS,
  { value: 'none', label: 'None yet' },
] as const;

const VISIBILITY_OPTIONS = [
  { value: 'PUBLIC', label: 'Public' },
  { value: 'UNLISTED', label: 'Unlisted' },
  { value: 'PRIVATE', label: 'Private or scheduled' },
] as const;

/** A queue's columns, with every policy area to filter by. */
function useQueueColumns<TItem>(
  kind: ModerationKind,
  build: (areas: PolicyAreas) => ColumnDef<TItem>[],
) {
  const trpc = useTRPC();
  const { data: areas } = useSuspenseQuery(
    trpc.dashboard.admin.moderation.areas.queryOptions({ kind }),
  );
  return useMemo(() => build(areas), [build, areas]);
}

/** The URL params filtered from a column's header; also those columns' ids. */
const COLUMN_FILTERS = ['screen', 'llm', 'area', 'visibility'] as const;

type ChannelOption = ModerationOutputs['channels'][number];

/** Holds the queue to one channel, found by its name or slug. */
function ChannelFilter() {
  const trpc = useTRPC();
  const setFilters = useSetFilters();
  const { channel } = useLatestSearch();
  const { contains } = Combobox.useFilter();
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.channels.queryOptions(
      channelsInput(Route.useSearch()),
    ),
    refetchInterval: 30_000,
  });
  // The list as it was when the popup opened. A refetch meanwhile would move
  // options under the highlight, or reset what's being typed.
  const [openedWith, setOpenedWith] = useState<ChannelOption[] | null>(null);
  const channels = openedWith ?? data;
  const selected = useMemo<ChannelOption | null>(
    () =>
      channel
        ? // A hand-edited URL can name a channel with nothing screened.
          (channels.find((c) => c.id === channel) ?? {
            id: channel,
            name: 'Unknown channel',
            slug: '',
            count: 0,
          })
        : null,
    [channels, channel],
  );
  return (
    <Combobox.Root
      items={channels}
      value={selected}
      onOpenChange={(open) => setOpenedWith(open ? data : null)}
      onValueChange={(next) => {
        // Also called when nothing changed, which shouldn't reset the page.
        if (next?.id !== channel) void setFilters({ channel: next?.id });
      }}
      isItemEqualToValue={(a, b) => a.id === b.id}
      itemToStringLabel={(item) => item.name}
      filter={(item, query) =>
        contains(item.name, query) ||
        contains(item.slug, query.replace(/^@/, ''))
      }
      autoHighlight
    >
      <div className="relative w-full sm:w-64">
        <Combobox.Input
          aria-label="Filter by channel"
          placeholder="All channels"
          className={cn(controlClasses(), 'bg-dashboard-surface pr-8')}
        />
        {selected ? (
          <Combobox.Clear
            aria-label="Clear channel filter"
            className="text-muted hover:text-primary absolute inset-y-0 right-0 flex items-center pr-2"
          >
            <IconX size={16} />
          </Combobox.Clear>
        ) : (
          <Combobox.Trigger
            aria-label="Show channels"
            className="text-muted hover:text-primary absolute inset-y-0 right-0 flex items-center pr-2"
          >
            <IconChevronDown size={16} />
          </Combobox.Trigger>
        )}
      </div>
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={4} className="z-[60]">
          <Combobox.Popup className="border-fancy-pants max-h-72 w-[var(--anchor-width)] overflow-y-auto rounded-lg bg-white p-1 shadow-lg dark:bg-zinc-900">
            <Combobox.Empty className="text-secondary px-3 py-2 text-xs empty:hidden">
              No channels found.
            </Combobox.Empty>
            <Combobox.List>
              {(item: ChannelOption) => (
                <Combobox.Item
                  key={item.id}
                  value={item}
                  className="data-[highlighted]:bg-brand/10 flex cursor-default items-center justify-between gap-3 rounded-md px-2 py-1.5"
                >
                  <div className="min-w-0">
                    <Text size="sm" truncate>
                      {item.name}
                    </Text>
                    <Text size="xs" c="dimmed" truncate>
                      @{item.slug}
                    </Text>
                  </div>
                  <Text size="xs" c="dimmed" className="tabular-nums">
                    {item.count.toLocaleString()}
                  </Text>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

function QueueToolbar<TItem>({
  table,
  searchPlaceholder,
}: {
  table: TanStackTable<TItem>;
  searchPlaceholder: string;
}) {
  const { q, channel } = Route.useSearch();
  const setFilters = useSetFilters();
  const search = useSearchDraft();
  // Listed here too: a header can be scrolled out of sight.
  const active = table.getState().columnFilters.flatMap(({ id, value }) => {
    const column = table.getColumn(id);
    const filter = column?.columnDef.meta?.filter;
    if (!column || !filter) return [];
    const option = filter.options.find((o) => o.value === value);
    return [{ column, label: `${filter.label}: ${option?.label ?? value}` }];
  });
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <TextInput
        aria-label={`Search by ${searchPlaceholder.toLowerCase()}`}
        type="search"
        value={search.draft}
        onChange={(event) => search.type(event.currentTarget.value)}
        maxLength={200}
        placeholder={searchPlaceholder}
        leftSection={<IconSearch aria-hidden="true" size={16} />}
        className="bg-dashboard-surface"
        wrapperClassName="w-full sm:w-80"
      />
      <ChannelFilter />
      {active.map(({ column, label }) => (
        <Button
          key={column.id}
          variant="light"
          size="xs"
          aria-label={`Remove filter ${label}`}
          rightSection={<IconX size={12} />}
          onClick={() => column.setFilterValue(undefined)}
        >
          {label}
        </Button>
      ))}
      {q || channel || active.length > 0 ? (
        <Button
          variant="subtle"
          size="xs"
          onClick={() => {
            search.clear();
            void setFilters({
              q: undefined,
              screen: undefined,
              llm: undefined,
              area: undefined,
              channel: undefined,
              visibility: undefined,
            });
          }}
        >
          Clear filters
        </Button>
      ) : null}
    </div>
  );
}

type NoteDraft = { note: string; setNote: (note: string) => void };

/**
 * The status tabs, filters, table and pagination of one queue. The server
 * filters, sorts and paginates, all from the URL; a row expands to its review.
 */
function ModerationTable<TItem>({
  data,
  columns,
  noun,
  searchPlaceholder,
  getRowId,
  renderDetail,
}: {
  data: ListData<TItem>;
  columns: ColumnDef<TItem>[];
  noun: 'upload' | 'comment' | 'image';
  searchPlaceholder: string;
  getRowId: (item: TItem) => string;
  renderDetail: (item: TItem, note: NoteDraft) => ReactNode;
}) {
  const navigate = Route.useNavigate();
  const setFilters = useSetFilters();
  const search = Route.useSearch();
  const { status = 'PENDING', page = 1 } = search;
  const latest = useLatestSearch();
  const [expanded, setExpanded] = useState<ExpandedState>({});
  // Kept here so closing a review doesn't lose what was typed in it.
  const [notes, setNotes] = useState<Record<string, string>>({});

  // Resolving the last item on the last page shrinks the list under the
  // current page, so move back to the last page that has items.
  useEffect(() => {
    if (page > data.totalPages) {
      void navigate({
        search: (prev) => ({ ...prev, page: data.totalPages }),
        replace: true,
      });
    }
  }, [page, data.totalPages, navigate]);

  // Unsorted, the server lists what's waiting oldest first, and the rest by
  // when they last changed, which has no column.
  const sorting: SortingState = latest.sort
    ? [{ id: latest.sort, desc: latest.dir === 'desc' }]
    : status === 'PENDING'
      ? [{ id: 'screenedAt', desc: false }]
      : [];
  const columnFilters: ColumnFiltersState = COLUMN_FILTERS.flatMap((id) =>
    latest[id] ? [{ id, value: latest[id] }] : [],
  );
  const total = data.counts[status];

  const table = useReactTable({
    data: data.items,
    columns,
    getRowId,
    getCoreRowModel: getCoreRowModel(),
    getRowCanExpand: () => true,
    // Keep reviews open when the list refreshes in the background.
    autoResetExpanded: false,
    manualFiltering: true,
    manualPagination: true,
    manualSorting: true,
    enableMultiSort: false,
    rowCount: total,
    state: {
      columnFilters,
      expanded,
      sorting,
      pagination: { pageIndex: page - 1, pageSize: data.pageSize },
    },
    onColumnFiltersChange: (updater) => {
      const next = new Map(
        functionalUpdate(updater, columnFilters).map((f) => [f.id, f.value]),
      );
      const { screen, llm, area, visibility } = moderationSearchSchema.parse(
        Object.fromEntries(next),
      );
      void setFilters({ screen, llm, area, visibility });
    },
    onExpandedChange: setExpanded,
    onSortingChange: (updater) => {
      const next = functionalUpdate(updater, sorting)[0];
      const params = moderationSearchSchema.parse({
        sort: next?.id,
        dir: next ? (next.desc ? 'desc' : 'asc') : undefined,
      });
      void setFilters({ sort: params.sort, dir: params.dir });
    },
  });

  return (
    <>
      <Tabs
        value={status}
        onChange={(value) =>
          navigate({
            search: (prev) => ({
              ...prev,
              status: moderationStatusSchema.catch('PENDING').parse(value),
              page: undefined,
            }),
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

      <DataTableView
        table={table}
        tableClassName="min-w-[60rem]"
        toolbar={
          <QueueToolbar table={table} searchPlaceholder={searchPlaceholder} />
        }
        emptyState={
          search.q || search.channel || columnFilters.length > 0
            ? `No ${noun}s in this list match these filters`
            : status === 'PENDING'
              ? 'Nothing waiting for review'
              : `No ${noun}s in this list`
        }
        renderExpanded={(row) =>
          renderDetail(row.original, {
            note: notes[row.id] ?? '',
            setNote: (note) =>
              setNotes((prev) => ({ ...prev, [row.id]: note })),
          })
        }
        footer={
          <>
            <span aria-live="polite">
              {total.toLocaleString()} {total === 1 ? noun : `${noun}s`}
            </span>
            <Pagination
              total={data.totalPages}
              value={page}
              size="sm"
              onChange={(next) =>
                navigate({ search: (prev) => ({ ...prev, page: next }) })
              }
            />
          </>
        }
      />
    </>
  );
}

/** The first column: opens a row's review, or every row's from the header. */
function expandColumn<TItem>(
  describe: (item: TItem) => string,
): ColumnDef<TItem> {
  return {
    id: 'expand',
    enableSorting: false,
    header: ({ table }) => {
      const open = table.getIsAllRowsExpanded();
      return (
        <ActionIcon
          variant="subtle"
          size="sm"
          aria-label={open ? 'Close all reviews' : 'Open all reviews'}
          aria-expanded={open}
          onClick={() => table.toggleAllRowsExpanded(!open)}
        >
          {open ? (
            <IconChevronDown size={16} />
          ) : (
            <IconChevronRight size={16} />
          )}
        </ActionIcon>
      );
    },
    cell: ({ row }) => {
      const open = row.getIsExpanded();
      return (
        <ActionIcon
          variant="subtle"
          size="sm"
          aria-label={`Review ${describe(row.original)}`}
          aria-expanded={open}
          onClick={() => row.toggleExpanded()}
        >
          {open ? (
            <IconChevronDown size={16} />
          ) : (
            <IconChevronRight size={16} />
          )}
        </ActionIcon>
      );
    },
  };
}

type PolicyAreas = ModerationOutputs['areas'];

type ScreenedItem = Pick<Item, 'screenDecision' | 'screenAreas' | 'screenedAt'>;

/** The columns on the screen and second opinion of uploads and comments. */
function verdictColumns<TItem extends Item | CommentItem>(
  areas: PolicyAreas,
): ColumnDef<TItem>[] {
  return [
    screenColumn(),
    {
      id: 'llm',
      header: 'Second opinion',
      accessorFn: (item) => item.llmDecision,
      enableSorting: false,
      meta: { filter: { label: 'Second opinion', options: LLM_OPTIONS } },
      cell: ({ row: { original: item } }) =>
        item.llmJudgedAt ? (
          <div className="flex items-center gap-2 whitespace-nowrap">
            <DecisionBadge decision={item.llmDecision} />
            {item.llmConfidence !== null ? (
              <Text size="xs" c="dimmed">
                {percent(item.llmConfidence)}
              </Text>
            ) : null}
          </div>
        ) : (
          <Text size="xs" c="dimmed">
            {item.status === 'CLEAR' ? 'Not needed' : 'Waiting'}
          </Text>
        ),
    },
    areaColumn(areas, (item) => item.llmAreas),
    screenedAtColumn(),
  ];
}

function screenColumn<TItem extends ScreenedItem>(): ColumnDef<TItem> {
  return {
    id: 'screen',
    header: 'Screen',
    // Most likely violations first.
    sortDescFirst: true,
    accessorFn: (item) => item.screenDecision,
    meta: { filter: { label: 'Screen', options: DECISION_OPTIONS } },
    cell: ({ row }) => <DecisionBadge decision={row.original.screenDecision} />,
  };
}

/** The flagged areas, with any `others` flagged besides the screen's. */
function areaColumn<TItem extends ScreenedItem>(
  areas: PolicyAreas,
  others: (item: TItem) => PolicyAreas = () => [],
): ColumnDef<TItem> {
  return {
    id: 'area',
    header: 'Policy areas',
    accessorFn: (item) => item.screenAreas,
    enableSorting: false,
    meta: {
      filter: {
        label: 'Policy area',
        options: areas.map((area) => ({ value: area.id, label: area.label })),
      },
    },
    cell: ({ row: { original: item } }) => {
      const labels = new Map(
        [...others(item), ...shownAreas(item.screenAreas)].map((area) => [
          area.id,
          area.label,
        ]),
      );
      if (labels.size === 0) {
        return (
          <Text size="xs" c="dimmed">
            None
          </Text>
        );
      }
      return (
        <ul className="flex max-w-64 flex-col gap-0.5 text-xs">
          {[...labels].map(([id, label]) => (
            <li key={id}>{label}</li>
          ))}
        </ul>
      );
    },
  };
}

function screenedAtColumn<TItem extends ScreenedItem>(): ColumnDef<TItem> {
  return {
    id: 'screenedAt',
    header: 'Screened',
    accessorFn: (item) => item.screenedAt,
    sortDescFirst: false,
    cell: ({ row }) => (
      <Text size="sm" c="dimmed" className="whitespace-nowrap">
        {formatDate(row.original.screenedAt, 'short')}
      </Text>
    ),
  };
}

const uploadColumns = (areas: PolicyAreas): ColumnDef<Item>[] => [
  expandColumn((item) => item.title || 'Untitled'),
  {
    id: 'title',
    header: 'Upload',
    accessorFn: (item) => item.title ?? '',
    sortDescFirst: false,
    cell: ({ row: { original: item } }) => (
      <div className="max-w-96 min-w-48">
        <Link
          to="/dashboard/channels/$channelId/uploads/$uploadId"
          params={{ channelId: item.channelId, uploadId: item.uploadRecordId }}
          className="font-medium break-words hover:underline"
        >
          {item.title || 'Untitled'}
        </Link>
      </div>
    ),
  },
  {
    id: 'channel',
    header: 'Channel',
    accessorFn: (item) => item.channelName,
    sortDescFirst: false,
    cell: ({ row: { original: item } }) => (
      <div className="max-w-56">
        <Text size="sm">{item.channelName}</Text>
        <Text size="xs" c="dimmed">
          @{item.channelSlug}
        </Text>
      </div>
    ),
  },
  {
    id: 'visibility',
    header: 'Visibility',
    accessorFn: (item) => item.visibility,
    enableSorting: false,
    meta: { filter: { label: 'Visibility', options: VISIBILITY_OPTIONS } },
    cell: ({ row: { original: item } }) => (
      <Text size="sm" className="capitalize">
        {item.scheduledPublishAt
          ? `Scheduled ${formatDate(item.scheduledPublishAt, 'short')}`
          : item.visibility.toLowerCase()}
      </Text>
    ),
  },
  ...verdictColumns<Item>(areas),
];

const commentColumns = (areas: PolicyAreas): ColumnDef<CommentItem>[] => [
  expandColumn((item) => `the comment by @${item.authorUsername}`),
  {
    id: 'comment',
    header: 'Comment',
    enableSorting: false,
    cell: ({ row: { original: item } }) => (
      <div className="max-w-96 min-w-48">
        <div className="flex flex-wrap items-center gap-2">
          <Text size="sm" fw={500}>
            @{item.authorUsername}
          </Text>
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
        <p className="text-secondary line-clamp-2 text-sm break-words">
          {item.text}
        </p>
      </div>
    ),
  },
  {
    id: 'title',
    header: 'On upload',
    accessorFn: (item) => item.uploadTitle ?? '',
    sortDescFirst: false,
    cell: ({ row: { original: item } }) => (
      <div className="max-w-64">
        <Link
          to="/media/$mediaId"
          params={{ mediaId: item.uploadRecordId }}
          className="text-sm break-words hover:underline"
        >
          {item.uploadTitle || 'Untitled'}
        </Link>
        <Text size="xs" c="dimmed">
          {item.channelName}
        </Text>
      </div>
    ),
  },
  ...verdictColumns<CommentItem>(areas),
];

const IMAGE_TYPES: Record<ImageItem['imageType'], string> = {
  MEDIA: 'Media',
  THUMBNAIL: 'Upload thumbnail',
  PROFILE_AVATAR: 'Profile avatar',
  CHANNEL_AVATAR: 'Channel avatar',
  CHANNEL_COVER: 'Channel cover',
  CHANNEL_DEFAULT_THUMBNAIL: 'Channel default thumbnail',
  ORGANIZATION_AVATAR: 'Church avatar',
  ORGANIZATION_COVER: 'Church cover',
};

/** Whose image it is, linked to where it's managed. */
function ImageOwner({ item }: { item: ImageItem }) {
  const name = item.ownerName || 'Untitled';
  const className = 'font-medium break-words hover:underline';
  if (item.uploadRecordId && item.channelId) {
    return (
      <Link
        to="/dashboard/channels/$channelId/uploads/$uploadId"
        params={{ channelId: item.channelId, uploadId: item.uploadRecordId }}
        className={className}
      >
        {name}
      </Link>
    );
  }
  if (item.channelId) {
    return (
      <Link
        to="/dashboard/channels/$channelId"
        params={{ channelId: item.channelId }}
        className={className}
      >
        {name}
      </Link>
    );
  }
  if (item.organizationId) {
    return (
      <Link
        to="/dashboard/churches/$churchId"
        params={{ churchId: item.organizationId }}
        className={className}
      >
        {name}
      </Link>
    );
  }
  return <Text fw={500}>@{name}</Text>;
}

const imageColumns = (areas: PolicyAreas): ColumnDef<ImageItem>[] => [
  expandColumn(
    (item) =>
      `the ${IMAGE_TYPES[item.imageType].toLowerCase()} of ${item.ownerName || 'Untitled'}`,
  ),
  {
    id: 'title',
    header: 'Image of',
    accessorFn: (item) => item.ownerName ?? '',
    sortDescFirst: false,
    cell: ({ row: { original: item } }) => (
      <div className="max-w-96 min-w-48">
        <ImageOwner item={item} />
        <Text size="xs" c="dimmed">
          {IMAGE_TYPES[item.imageType]}
        </Text>
      </div>
    ),
  },
  {
    id: 'channel',
    header: 'Channel',
    accessorFn: (item) => item.channelName ?? '',
    sortDescFirst: false,
    cell: ({ row: { original: item } }) =>
      item.channelName ? (
        <div className="max-w-56">
          <Text size="sm">{item.channelName}</Text>
          <Text size="xs" c="dimmed">
            @{item.channelSlug}
          </Text>
        </div>
      ) : (
        <Text size="xs" c="dimmed">
          None
        </Text>
      ),
  },
  screenColumn(),
  areaColumn(areas),
  screenedAtColumn(),
];

function UploadQueue() {
  const trpc = useTRPC();
  const columns = useQueueColumns('uploads', uploadColumns);
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.list.queryOptions(
      uploadListInput(Route.useSearch()),
    ),
    // Luna's opinion lands minutes to hours after the screen (Flex).
    refetchInterval: 30_000,
  });
  return (
    <ModerationTable
      data={data}
      columns={columns}
      noun="upload"
      searchPlaceholder="Title or channel"
      getRowId={(item) => item.uploadRecordId}
      renderDetail={(item, note) => <UploadReview item={item} {...note} />}
    />
  );
}

function CommentQueue() {
  const trpc = useTRPC();
  const columns = useQueueColumns('comments', commentColumns);
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.commentList.queryOptions(
      listInput(Route.useSearch()),
    ),
    refetchInterval: 30_000,
  });
  return (
    <ModerationTable
      data={data}
      columns={columns}
      noun="comment"
      searchPlaceholder="Text, author, upload or channel"
      getRowId={(item) => item.commentId}
      renderDetail={(item, note) => <CommentReview item={item} {...note} />}
    />
  );
}

function ImageQueue() {
  const trpc = useTRPC();
  const columns = useQueueColumns('images', imageColumns);
  const { data } = useSuspenseQuery({
    ...trpc.dashboard.admin.moderation.imageList.queryOptions(
      listInput(Route.useSearch()),
    ),
    refetchInterval: 30_000,
  });
  return (
    <ModerationTable
      data={data}
      columns={columns}
      noun="image"
      searchPlaceholder="Upload, channel, church or user"
      getRowId={(item) => item.path}
      renderDetail={(item, note) => <ImageReview item={item} {...note} />}
    />
  );
}

/** The areas the screen scored high enough to be worth showing. */
function shownAreas(areas: Item['screenAreas']) {
  return areas.filter((a) => a.probability >= AREA_PROBABILITY_THRESHOLD);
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
  const topAreas = shownAreas(areas);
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
            No policy area above {percent(AREA_PROBABILITY_THRESHOLD)}
          </Text>
        ) : (
          topAreas.map((a) => (
            <Badge
              key={a.id}
              size="sm"
              variant="light"
              color={a.probability >= 0.5 ? 'red' : 'gray'}
              className="h-auto max-w-full whitespace-normal"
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
                <Badge
                  key={a.id}
                  size="sm"
                  variant="light"
                  color="red"
                  className="h-auto max-w-full whitespace-normal"
                >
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

function UploadReview({ item, note, setNote }: { item: Item } & NoteDraft) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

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
        setNote('');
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
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Text size="sm" c="dimmed">
          {item.channelName} · screened {formatDate(item.screenedAt, 'short')}
        </Text>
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
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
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
    </div>
  );
}

function CommentReview({
  item,
  note,
  setNote,
}: { item: CommentItem } & NoteDraft) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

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
        setNote('');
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
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Text size="sm" c="dimmed">
          @{item.authorUsername} · posted {formatDate(item.createdAt, 'short')}{' '}
          · screened {formatDate(item.screenedAt, 'short')}
        </Text>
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
      </div>

      <blockquote className="border-l-2 border-gray-300 pl-3 text-sm break-words whitespace-pre-wrap dark:border-zinc-600">
        {item.text}
      </blockquote>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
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
    </div>
  );
}

function ImageReview({ item, note, setNote }: { item: ImageItem } & NoteDraft) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const kind = IMAGE_TYPES[item.imageType];
  const name = item.ownerName || 'Untitled';

  const resolve = useMutation(
    trpc.dashboard.admin.moderation.resolveImage.mutationOptions({
      onSuccess: (data, vars) => {
        showSuccess({
          message:
            vars.status === 'PENDING'
              ? 'Moved back to review'
              : vars.status === 'DISMISSED'
                ? 'Dismissed'
                : data.removed
                  ? 'Confirmed and removed'
                  : vars.remove
                    ? 'Confirmed; the image was already replaced'
                    : 'Confirmed; the image stays up',
        });
        if (data.leftoverLocations.length > 0) {
          showFailure({
            title: 'A copy is left in storage',
            message: `The image is off the site, but a copy couldn’t be deleted from ${data.leftoverLocations.join(', ')}. Delete ${item.path} there by hand.`,
          });
        }
        setNote('');
      },
      onError: (error) => showFailure({ message: error.message }),
      // After a refusal too: another admin may have got there first.
      onSettled: () =>
        queryClient.invalidateQueries({
          queryKey: trpc.dashboard.admin.moderation.pathKey(),
        }),
    }),
  );

  const submit = (
    status: 'DISMISSED' | 'ACTIONED' | 'PENDING',
    remove = false,
  ) =>
    resolve.mutate({
      path: item.path,
      status,
      remove,
      note: note || undefined,
      reviewedAt: item.reviewedAt ?? undefined,
    });

  const confirmRemove = () =>
    modals.openConfirmModal({
      title: 'Remove this image?',
      children: (
        <Text size="sm">
          The {kind.toLowerCase()} of “{name}” will be taken off the site and
          its public file deleted. This can’t be undone, and the owner isn’t
          told.
        </Text>
      ),
      labels: { confirm: 'Remove image', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => submit('ACTIONED', true),
    });

  const busy = resolve.isPending;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {item.imageUrl && item.originalUrl ? (
          <div className="flex flex-col items-start gap-2">
            <img
              src={item.imageUrl}
              alt={`${kind} of ${name}, under review`}
              className="max-h-80 max-w-full rounded-lg bg-gray-200 object-contain dark:bg-zinc-800"
            />
            <Text size="xs" c="dimmed">
              <a
                href={item.originalUrl}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Open the original
              </a>{' '}
              for full size, and to play an animation: only its first frame
              shows here.
            </Text>
            {item.replaced ? (
              <Text size="xs" c="dimmed">
                The upload has another thumbnail now, but anyone with the link
                can still open this one.
              </Text>
            ) : null}
          </div>
        ) : (
          <Text size="sm" c="dimmed">
            This image was replaced or removed, so it’s no longer shown.
          </Text>
        )}
        <ScreenSection
          decision={item.screenDecision}
          model={item.screenModel}
          areas={item.screenAreas}
          probabilities={item.screenDecisionProbabilities}
        />
      </div>

      {item.status === 'PENDING' ? (
        <div className="flex flex-col gap-3 border-t border-gray-200 pt-3 dark:border-zinc-800">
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
              color="red"
              leftSection={<IconTrash size={16} />}
              onClick={confirmRemove}
              disabled={busy}
            >
              Confirm and remove
            </Button>
            <Button
              variant="subtle"
              color="orange"
              leftSection={<IconFlag size={16} />}
              onClick={() => submit('ACTIONED')}
              disabled={busy}
            >
              Confirm, keep it up
            </Button>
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
          {/* Nothing left to review once the image is gone. */}
          {item.imageUrl ? (
            <Button
              variant="subtle"
              size="xs"
              leftSection={<IconRotate size={14} />}
              onClick={() => submit('PENDING')}
              disabled={busy}
            >
              Reopen
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

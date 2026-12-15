import { Menu } from '@base-ui/react/menu';
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconFilter,
  IconFilterFilled,
  IconSelector,
  IconSearch,
} from '@tabler/icons-react';
import {
  type Column,
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type Row,
  type RowData,
  type SortingState,
  type Table as TanStackTable,
  type TableMeta,
  useReactTable,
} from '@tanstack/react-table';
import { Fragment, type ReactNode, useState } from 'react';

import { LcMenu } from '@/components/lc-menu';
import { ActionIcon, Table, TextInput } from '@/components/ui';
import { cn } from '@/util/cn';

export type ColumnFilterOptions = {
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
};

declare module '@tanstack/react-table' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- merges with the library's interface
  interface ColumnMeta<TData extends RowData, TValue> {
    /** Puts a menu in the column's header that filters it to one value. */
    filter?: ColumnFilterOptions;
  }
}

export type DataTableProps<TData> = {
  data: TData[];
  columns: ColumnDef<TData, unknown>[];
  emptyState?: ReactNode;
  getRowId?: (row: TData, index: number, parent?: Row<TData>) => string;
  initialSorting?: SortingState;
  pageSize?: number;
  searchPlaceholder?: string;
  toolbar?: ReactNode;
  className?: string;
  meta?: TableMeta<TData>;
};

function sortLabel(direction: false | 'asc' | 'desc') {
  if (direction === 'asc') return 'Sorted ascending';
  if (direction === 'desc') return 'Sorted descending';
  return 'Not sorted';
}

function ariaSort(direction: false | 'asc' | 'desc') {
  if (direction === 'asc') return 'ascending' as const;
  if (direction === 'desc') return 'descending' as const;
  return 'none' as const;
}

export function DataTableToolbar({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'border-dashboard-rule bg-dashboard-raised flex flex-col gap-3 border-b px-4 py-3 sm:flex-row sm:items-center sm:justify-between',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function DataTableSearch({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <TextInput
      aria-label={placeholder}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
      placeholder={placeholder}
      leftSection={<IconSearch aria-hidden="true" size={16} />}
      wrapperClassName="w-full sm:max-w-xs"
      className="bg-dashboard-surface"
    />
  );
}

const ANY = '';

function ColumnFilterMenu<TData>({
  column,
  filter,
}: {
  column: Column<TData>;
  filter: ColumnFilterOptions;
}) {
  const value = (column.getFilterValue() as string | undefined) ?? ANY;
  // A value with no option (a hand-edited URL) still shows as filtered.
  const selected =
    filter.options.find((option) => option.value === value)?.label ?? value;
  return (
    <LcMenu.Root>
      <LcMenu.Trigger
        render={
          <ActionIcon
            variant="subtle"
            color={selected ? undefined : 'gray'}
            size="sm"
            aria-label={
              selected
                ? `Filter by ${filter.label}, now ${selected}`
                : `Filter by ${filter.label}`
            }
          >
            {selected ? (
              <IconFilterFilled size={14} />
            ) : (
              <IconFilter size={14} />
            )}
          </ActionIcon>
        }
      />
      <LcMenu.Portal>
        <LcMenu.Positioner align="start" sideOffset={4}>
          <LcMenu.Popup className="max-h-[var(--available-height)] overflow-y-auto">
            <Menu.RadioGroup
              aria-label={filter.label}
              value={value}
              onValueChange={(next: string) =>
                column.setFilterValue(next === ANY ? undefined : next)
              }
            >
              {[{ value: ANY, label: 'Any' }, ...filter.options].map(
                (option) => (
                  <Menu.RadioItem
                    key={option.value}
                    value={option.value}
                    closeOnClick
                    className="text-primary data-[highlighted]:bg-brand/10 flex cursor-default items-center justify-between gap-3 rounded px-3 py-1.5 text-sm outline-none select-none"
                  >
                    {option.label}
                    <Menu.RadioItemIndicator>
                      <IconCheck size={14} className="text-brand" />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ),
              )}
            </Menu.RadioGroup>
          </LcMenu.Popup>
        </LcMenu.Positioner>
      </LcMenu.Portal>
    </LcMenu.Root>
  );
}

/**
 * The panel, header, rows and footer around a TanStack table. `DataTable`
 * drives it from rows it already has; a page that filters, sorts or paginates
 * on the server passes its own table (`manualSorting` and so on).
 */
export function DataTableView<TData>({
  table,
  emptyState = 'No records found.',
  toolbar,
  footer,
  renderExpanded,
  className,
  tableClassName = 'min-w-[42rem]',
}: {
  table: TanStackTable<TData>;
  emptyState?: ReactNode;
  toolbar?: ReactNode;
  footer?: ReactNode;
  /** Shown in a full-width row under each expanded row. */
  renderExpanded?: (row: Row<TData>) => ReactNode;
  className?: string;
  tableClassName?: string;
}) {
  return (
    <div
      className={cn(
        'dashboard-panel overflow-hidden',
        renderExpanded && '@container',
        className,
      )}
    >
      {toolbar ? <DataTableToolbar>{toolbar}</DataTableToolbar> : null}

      <Table
        highlightOnHover
        withRowBorders
        withTableBorder={false}
        className={tableClassName}
      >
        <Table.Thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <Table.Tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => {
                const sorted = header.column.getIsSorted();
                const canSort = header.column.getCanSort();
                const filter = header.column.columnDef.meta?.filter;
                return (
                  <Table.Th
                    key={header.id}
                    colSpan={header.colSpan}
                    aria-sort={canSort ? ariaSort(sorted) : undefined}
                  >
                    {header.isPlaceholder ? null : (
                      <div className="flex items-center gap-2">
                        {canSort ? (
                          <button
                            type="button"
                            onClick={header.column.getToggleSortingHandler()}
                            title={`${sortLabel(sorted)}. Activate to change sorting.`}
                            className="group/sort hover:bg-dashboard-accent-soft focus-visible:ring-brand/40 -mx-2 flex min-h-8 grow items-center gap-1.5 rounded-md px-2 text-left uppercase outline-none focus-visible:ring-2"
                          >
                            <span className="min-w-0">
                              {flexRender(
                                header.column.columnDef.header,
                                header.getContext(),
                              )}
                            </span>
                            {sorted === 'asc' ? (
                              <IconChevronUp
                                aria-hidden="true"
                                size={14}
                                className="text-brand"
                              />
                            ) : sorted === 'desc' ? (
                              <IconChevronDown
                                aria-hidden="true"
                                size={14}
                                className="text-brand"
                              />
                            ) : (
                              <IconSelector
                                aria-hidden="true"
                                size={14}
                                className="text-muted opacity-50 group-hover/sort:opacity-100"
                              />
                            )}
                          </button>
                        ) : (
                          flexRender(
                            header.column.columnDef.header,
                            header.getContext(),
                          )
                        )}
                        {filter ? (
                          <ColumnFilterMenu
                            column={header.column}
                            filter={filter}
                          />
                        ) : null}
                      </div>
                    )}
                  </Table.Th>
                );
              })}
            </Table.Tr>
          ))}
        </Table.Thead>
        <Table.Tbody>
          {table.getRowModel().rows.length ? (
            table.getRowModel().rows.map((row) => (
              <Fragment key={row.id}>
                <Table.Tr>
                  {row.getVisibleCells().map((cell) => (
                    <Table.Td key={cell.id}>
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext(),
                      )}
                    </Table.Td>
                  ))}
                </Table.Tr>
                {renderExpanded && row.getIsExpanded() ? (
                  <tr className="bg-dashboard-canvas/70">
                    <Table.Td
                      colSpan={row.getVisibleCells().length}
                      className="p-0"
                    >
                      {/* As wide as the panel, not the table, so it stays
                          readable when the table scrolls sideways. */}
                      <div className="sticky left-0 w-[100cqw] p-4">
                        {renderExpanded(row)}
                      </div>
                    </Table.Td>
                  </tr>
                ) : null}
              </Fragment>
            ))
          ) : (
            <Table.Tr>
              <Table.Td colSpan={table.getVisibleLeafColumns().length}>
                <div className="text-secondary flex min-h-32 items-center justify-center px-4 text-center text-sm">
                  {emptyState}
                </div>
              </Table.Td>
            </Table.Tr>
          )}
        </Table.Tbody>
      </Table>

      {footer ? (
        <div className="border-dashboard-rule bg-dashboard-raised text-secondary flex flex-col gap-3 border-t px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between">
          {footer}
        </div>
      ) : null}
    </div>
  );
}

export function DataTable<TData>({
  data,
  columns,
  emptyState = 'No records found.',
  getRowId,
  initialSorting = [],
  pageSize = 20,
  searchPlaceholder,
  meta,
  toolbar,
  className,
}: DataTableProps<TData>) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [globalFilter, setGlobalFilter] = useState('');

  const table = useReactTable({
    data,
    columns,
    meta,
    getRowId,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    onGlobalFilterChange: setGlobalFilter,
    onSortingChange: setSorting,
    initialState: { pagination: { pageIndex: 0, pageSize } },
    state: { globalFilter, sorting },
  });

  const filteredCount = table.getFilteredRowModel().rows.length;
  const hasToolbar = Boolean(searchPlaceholder || toolbar);
  const pageCount = table.getPageCount();

  return (
    <DataTableView
      table={table}
      className={className}
      emptyState={emptyState}
      toolbar={
        hasToolbar ? (
          <>
            {searchPlaceholder ? (
              <DataTableSearch
                value={globalFilter}
                onChange={setGlobalFilter}
                placeholder={searchPlaceholder}
              />
            ) : (
              <div />
            )}
            {toolbar}
          </>
        ) : null
      }
      footer={
        <>
          <span aria-live="polite">
            {filteredCount.toLocaleString()}{' '}
            {filteredCount === 1 ? 'record' : 'records'}
            {globalFilter ? ` matching “${globalFilter}”` : ''}
          </span>
          {pageCount > 1 ? (
            <div className="flex items-center gap-2">
              <span>
                Page {table.getState().pagination.pageIndex + 1} of {pageCount}
              </span>
              <ActionIcon
                aria-label="Previous page"
                variant="default"
                size="sm"
                onClick={() => table.previousPage()}
                disabled={!table.getCanPreviousPage()}
              >
                <IconChevronLeft size={15} />
              </ActionIcon>
              <ActionIcon
                aria-label="Next page"
                variant="default"
                size="sm"
                onClick={() => table.nextPage()}
                disabled={!table.getCanNextPage()}
              >
                <IconChevronRight size={15} />
              </ActionIcon>
            </div>
          ) : null}
        </>
      }
    />
  );
}

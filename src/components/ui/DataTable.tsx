import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Search, X } from '../icons';
import { cn } from '@/lib/format';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { TableSkeleton } from './Skeleton';
import { EmptyState } from './State';

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  sort?: (row: T) => string | number;
  className?: string;
  hideBelow?: 'md' | 'lg' | 'xl' | '2xl';
  align?: 'left' | 'right';
}

export interface FilterDef<T> {
  key: string;
  label: string;
  options: { value: string; label: string }[];
  match: (row: T, value: string) => boolean;
}

export interface DataTableProps<T> {
  rows: T[] | undefined;
  columns: Column<T>[];
  rowKey: (row: T) => string;
  search?: (row: T) => string;
  searchPlaceholder?: string;
  filters?: FilterDef<T>[];
  initialSort?: { key: string; dir: 'asc' | 'desc' };
  onRowClick?: (row: T) => void;
  mobileCard: (row: T) => ReactNode;
  empty?: ReactNode;
  toolbar?: ReactNode;
  pageSize?: number;
  label: string;
  query?: string;
  onQueryChange?: (q: string) => void;
}

const HIDE_CLASS = {
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
  xl: 'hidden xl:table-cell',
  '2xl': 'hidden 2xl:table-cell',
};

const EMPTY_FILTERS: FilterDef<never>[] = [];
const tableCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function DataTable<T>({
  rows,
  columns,
  rowKey,
  search,
  searchPlaceholder = 'Search…',
  filters = EMPTY_FILTERS as FilterDef<T>[],
  initialSort,
  onRowClick,
  mobileCard,
  empty,
  toolbar,
  pageSize = 25,
  label,
  query,
  onQueryChange,
}: DataTableProps<T>) {
  const tableId = useId();
  const [localQ, setLocalQ] = useState('');
  const q = query ?? localQ;
  const setQ = onQueryChange ?? setLocalQ;
  const deferredQ = useDeferredValue(q);
  const [activeFilters, setActiveFilters] = useState<Record<string, string>>({});
  const [sort, setSort] = useState(initialSort);
  const [limit, setLimit] = useState(pageSize);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const isDesktop = useMediaQuery('(min-width: 768px)');
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const searchRef = useRef(search);
  searchRef.current = search;

  const counts = useMemo(() => {
    const out: Record<string, Record<string, number>> = {};
    for (const f of filters) {
      out[f.key] = {};
      for (const o of f.options) {
        out[f.key][o.value] = rows?.filter((r) => f.match(r, o.value)).length ?? 0;
      }
    }
    return out;
  }, [rows, filters]);

  const view = useMemo(() => {
    if (!rows) return [];
    const needle = deferredQ.trim().toLowerCase();
    const srch = searchRef.current;
    let out = rows.filter(
      (r) =>
        (!needle || !srch || srch(r).toLowerCase().includes(needle)) &&
        filters.every((f) => !activeFilters[f.key] || f.match(r, activeFilters[f.key])),
    );
    const col = sort ? columnsRef.current.find((c) => c.key === sort.key) : undefined;
    if (sort && col?.sort) {
      const dir = sort.dir === 'asc' ? 1 : -1;
      const sortBy = col.sort;
      out = out.toSorted((a, b) => {
        const va = sortBy(a);
        const vb = sortBy(b);
        return (
          (typeof va === 'number' && typeof vb === 'number'
            ? va - vb
            : tableCollator.compare(String(va), String(vb))) * dir
        );
      });
    }
    return out;
  }, [rows, deferredQ, activeFilters, sort, filters]);

  useEffect(() => {
    setLimit(pageSize);
  }, [deferredQ, activeFilters, sort, pageSize]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) setLimit((l) => l + pageSize);
      },
      { rootMargin: '400px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [pageSize, view.length]);

  const visible = view.slice(0, limit);
  const toggleSort = (key: string) =>
    setSort((s) =>
      s?.key === key ? (s.dir === 'asc' ? { key, dir: 'desc' } : undefined) : { key, dir: 'asc' },
    );

  const rowProps = (row: T) =>
    onRowClick
      ? {
          tabIndex: 0,
          onClick: () => onRowClick(row),
          onKeyDown: (e: React.KeyboardEvent) => {
            if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onRowClick(row);
            }
          },
          className: 'cursor-pointer',
        }
      : {};

  const showToolbar = Boolean(search || filters.length > 0 || toolbar);

  return (
    <div className="glass overflow-hidden">
      {showToolbar && (
        <search
          aria-label={`Filter ${label}`}
          className="flex flex-col gap-3 border-b border-line p-4 lg:flex-row lg:flex-wrap lg:items-center"
        >
          {search && (
            <div className="input-group w-full lg:max-w-xs">
              <Search aria-hidden />
              <input
                id={`${tableId}-search`}
                name="search"
                className="input pr-9"
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label={`Search ${label}`}
              />
              {q && (
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-subtle hover:text-ink"
                  onClick={() => setQ('')}
                >
                  <X className="size-4" />
                  <span className="sr-only">Clear search</span>
                </button>
              )}
            </div>
          )}
          {filters.map((f) => (
            <div
              key={f.key}
              role="group"
              aria-label={`Filter by ${f.label}`}
              className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-0.5 lg:mx-0 lg:flex-none lg:px-0 [&>*]:flex-none"
            >
              <button
                type="button"
                className="chip"
                aria-pressed={!activeFilters[f.key]}
                onClick={() => setActiveFilters((a) => ({ ...a, [f.key]: '' }))}
              >
                All <span className="count tabular">{rows?.length ?? 0}</span>
              </button>
              {f.options.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className="chip"
                  aria-pressed={activeFilters[f.key] === o.value}
                  onClick={() =>
                    setActiveFilters((a) => ({
                      ...a,
                      [f.key]: a[f.key] === o.value ? '' : o.value,
                    }))
                  }
                >
                  {o.label} <span className="count tabular">{counts[f.key]?.[o.value] ?? 0}</span>
                </button>
              ))}
            </div>
          ))}
          {toolbar && <div className="flex flex-wrap items-center gap-2 lg:ml-auto">{toolbar}</div>}
        </search>
      )}

      <p className="sr-only" aria-live="polite">
        {rows ? `${view.length} ${label} shown` : ''}
      </p>

      {!rows ? (
        <TableSkeleton />
      ) : view.length === 0 ? (
        empty ?? (
          <EmptyState
            icon={<Search />}
            title="Nothing matches"
            body="Try a different search or clear the filters."
            action={
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setQ('');
                  setActiveFilters({});
                }}
              >
                Clear filters
              </button>
            }
          />
        )
      ) : (
        <>
          {isDesktop ? (
            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={label}>
              <table className="table">
                <caption className="sr-only">{label}</caption>
                <thead>
                  <tr>
                    {columns.map((c) => {
                      const isSorted = sort?.key === c.key;
                      return (
                        <th
                          key={c.key}
                          scope="col"
                          className={cn(
                            c.hideBelow && HIDE_CLASS[c.hideBelow],
                            c.align === 'right' && 'text-right',
                            c.className,
                          )}
                          aria-sort={
                            isSorted ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined
                          }
                        >
                          {c.sort ? (
                            <button
                              type="button"
                              className="sort-btn"
                              aria-description="Sortable"
                              onClick={() => toggleSort(c.key)}
                            >
                              {c.header}
                              {isSorted ? (
                                sort.dir === 'asc' ? (
                                  <ArrowUp aria-hidden />
                                ) : (
                                  <ArrowDown aria-hidden />
                                )
                              ) : (
                                <ArrowUpDown className="opacity-40" aria-hidden />
                              )}
                            </button>
                          ) : c.header ? (
                            c.header
                          ) : (
                            <span className="sr-only">Actions</span>
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => (
                    <tr key={rowKey(r)} {...rowProps(r)}>
                      {columns.map((c) => (
                        <td
                          key={c.key}
                          className={cn(
                            c.hideBelow && HIDE_CLASS[c.hideBelow],
                            c.align === 'right' && 'text-right',
                            c.className,
                          )}
                        >
                          {c.cell(r)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <ul className="divide-y divide-line" aria-label={label}>
              {visible.map((r) => (
                <li
                  key={rowKey(r)}
                  {...rowProps(r)}
                  className={cn('px-4 py-3.5', onRowClick && 'cursor-pointer active:bg-surface-2')}
                >
                  {mobileCard(r)}
                </li>
              ))}
            </ul>
          )}
          <div ref={sentinelRef} aria-hidden className="h-px" />
          <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs text-subtle">
            <span className="tabular">
              Showing {visible.length} of {view.length}
            </span>
            {visible.length < view.length && (
              <button
                type="button"
                className="font-medium text-accent hover:underline"
                onClick={() => setLimit((l) => l + pageSize)}
              >
                Load more
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AppStoreCard,
  type AppStoreResponse,
  type AppStoreTemplate,
  type Container,
  type Stack,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { copyText } from '@/lib/clipboard';
import { ago, cn } from '@/lib/format';
import { prefersReducedMotion } from '@/lib/theme';
import { safeImageUrl } from '@/lib/webui';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import {
  BadgeCheck,
  BookOpen,
  Boxes,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode,
  Flame,
  Info,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Star,
  Store,
  Tag,
  TriangleAlert,
  X,
} from '@/components/icons';

type SortOption = 'popular' | 'trending' | 'newest' | 'updated' | 'name';

function safeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function fmtCount(n: number): string {
  if (!n || n <= 0) return '';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(n);
}

function normRepo(img: string | undefined | null): string {
  const s = String(img ?? '')
    .trim()
    .toLowerCase()
    .split('@')[0];
  const lastColon = s.lastIndexOf(':');
  const lastSlash = s.lastIndexOf('/');
  const noTag = lastColon > lastSlash ? s.slice(0, lastColon) : s;
  const parts = noTag.split('/').filter(Boolean);
  if (parts.length >= 3 && (parts[0].includes('.') || parts[0].includes(':'))) {
    return parts.slice(1).join('/');
  }
  if (parts.length === 2 && parts[0] === 'library') return parts[1];
  return parts.join('/');
}

export function AppIcon({
  icon,
  name,
  size = 'md',
}: {
  icon?: string | null;
  name: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    setBroken(false);
    setLoaded(false);
  }, [icon]);

  const isUrl = Boolean(icon && /^https?:\/\//i.test(icon));
  const box =
    size === 'sm'
      ? 'size-9 rounded-xl'
      : size === 'lg'
        ? 'size-14 rounded-2xl'
        : 'size-12 rounded-xl';
  const textSz = size === 'sm' ? 'text-base' : size === 'lg' ? 'text-2xl' : 'text-xl';
  const fallback = !isUrl && icon ? icon : name.trim()[0]?.toUpperCase() || '?';

  if (isUrl && !broken && icon) {
    return (
      <span
        className={cn(
          'relative grid flex-none place-items-center overflow-hidden border border-line bg-surface-2 p-1.5 font-semibold text-accent',
          box,
          textSz,
        )}
        aria-hidden
      >
        {!loaded && <span>{fallback}</span>}
        <img
          src={safeImageUrl(icon) ?? ''}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={cn(
            'absolute inset-1.5 size-[calc(100%-0.75rem)] object-contain transition-opacity duration-200',
            loaded ? 'opacity-100' : 'opacity-0',
          )}
          onLoad={(e) => {
            if (e.currentTarget.naturalWidth > 0) setLoaded(true);
            else setBroken(true);
          }}
          onError={() => setBroken(true)}
        />
      </span>
    );
  }
  return (
    <span
      className={cn(
        'grid flex-none place-items-center border border-line bg-surface-2 font-semibold text-accent',
        box,
        textSz,
      )}
      aria-hidden
    >
      {fallback}
    </span>
  );
}

export function TemplatesTab({
  onUse,
}: {
  onUse: (templateId: string, detail?: AppStoreTemplate) => void;
}) {
  const { can } = useAuth();
  const admin = can('admin');
  const operator = can('operator');
  const toast = useToast();

  const stacks = useResource<Stack[]>('stacks', api.stacks, { interval: 15_000 });
  const containers = useResource<Container[]>('containers', api.containers, { interval: 30_000 });

  const [category, setCategory] = useState('All');
  const [sort, setSort] = useState<SortOption>('popular');
  const [official, setOfficial] = useState(false);
  const [deprecated, setDeprecated] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);

  const [data, setData] = useState<AppStoreResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(searchInput.trim());
      setPage(1);
    }, 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.appStore({
        category,
        sort,
        official,
        deprecated,
        q,
        page,
        limit: 36,
      });
      setData(res);
    } catch (e) {
      setError(e as Error);
    } finally {
      setLoading(false);
    }
  }, [category, sort, official, deprecated, q, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const syncFeed = async () => {
    setSyncing(true);
    try {
      const meta = await toast.promise(api.appStoreSync(), {
        loading: 'Syncing Unraid Community Applications…',
        success: (m) => `Synced ${m.caCount.toLocaleString()} Unraid templates`,
        error: 'Could not sync Unraid Appstore',
      });
      if (meta) await load();
    } catch {
      // Toast displayed
    } finally {
      setSyncing(false);
    }
  };

  const installedIds = useMemo(
    () => new Set((stacks.data ?? []).map((s) => s.templateId).filter(Boolean)),
    [stacks.data],
  );
  const installedRepos = useMemo(() => {
    const set = new Set<string>();
    for (const c of containers.data ?? []) {
      const n = normRepo(c.image);
      if (n) set.add(n);
    }
    return set;
  }, [containers.data]);

  const isInstalled = (item: AppStoreCard): 'stack' | 'docker' | null => {
    if (installedIds.has(item.id)) return 'stack';
    const r = normRepo(item.repository);
    if (r && installedRepos.has(r)) return 'docker';
    return null;
  };

  const meta = data?.meta;
  const caAvailable = (meta?.caCount ?? 0) > 0;

  if (error && !data) return <ErrorState error={error} onRetry={load} />;

  return (
    <div className="space-y-4">
      <div className="glass card-pad space-y-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className="grid size-9 place-items-center rounded-xl border border-line bg-surface-2 text-accent"
              aria-hidden
            >
              <Store className="size-4" />
            </span>
            <div>
              <p className="text-sm font-semibold">
                Unraid Community Applications
                {meta?.caCount ? (
                  <span className="ml-2 font-normal tabular text-subtle">
                    {meta.caCount.toLocaleString()} templates
                  </span>
                ) : null}
              </p>
              <p className="text-xs text-subtle">
                {meta?.syncedAt && caAvailable
                  ? `Synced ${ago(meta.syncedAt)}${meta.lastUpdated ? ` · catalog ${meta.lastUpdated}` : ''}`
                  : 'Official Unraid Appstore Docker templates'}
              </p>
            </div>
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2">
            {operator && (
              <Button
                size="sm"
                variant="default"
                icon={<RefreshCw />}
                loading={syncing}
                onClick={() => void syncFeed()}
              >
                Sync store
              </Button>
            )}
          </div>
        </div>

        <search aria-label="Filter appstore templates" className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-56 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle"
              aria-hidden
            />
            <input
              id="appstore-search"
              name="search"
              type="search"
              className="input w-full pl-9 pr-9"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={
                caAvailable
                  ? `Search ${meta!.caCount.toLocaleString()} Unraid templates by name, image, or author…`
                  : 'Search Unraid templates…'
              }
              aria-label="Search templates"
            />
            {searchInput && (
              <button
                type="button"
                className="absolute right-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-subtle hover:text-ink"
                onClick={() => setSearchInput('')}
                aria-label="Clear search"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <select
            id="appstore-sort"
            name="sort"
            className="input w-auto min-w-44"
            value={sort}
            disabled={Boolean(q)}
            onChange={(e) => {
              setSort(e.target.value as SortOption);
              setPage(1);
            }}
            aria-label="Sort templates"
            title={q ? 'Sorted by search relevance' : 'Sort order'}
          >
            {q && <option value={sort}>Best match</option>}
            <option value="popular">Most popular</option>
            <option value="trending">Trending</option>
            <option value="newest">Recently added</option>
            <option value="updated">Recently updated</option>
            <option value="name">Name (A–Z)</option>
          </select>

          <button
            type="button"
            onClick={() => {
              setOfficial((v) => !v);
              setPage(1);
            }}
            aria-pressed={official}
            className={cn('btn btn-sm', official ? 'btn-primary' : '')}
          >
            <BadgeCheck className="size-3.5" aria-hidden />
            Official
          </button>

          <button
            type="button"
            onClick={() => {
              setDeprecated((v) => !v);
              setPage(1);
            }}
            aria-pressed={deprecated}
            className={cn('btn btn-sm', deprecated ? 'border-warn/40 text-warn' : 'btn-ghost')}
          >
            Deprecated
          </button>
        </search>

        {meta?.error && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-warn/30 bg-warn/5 px-3 py-2 text-xs text-muted">
            <TriangleAlert className="size-4 flex-none text-warn" aria-hidden />
            <span className="flex-1">
              {meta.stale
                ? `Showing cached Unraid Appstore catalog (${meta.error}).`
                : `Could not reach the Unraid Appstore feed (${meta.error}).`}
            </span>
            {operator && (
              <Button
                size="sm"
                variant="ghost"
                loading={syncing}
                onClick={() => void syncFeed()}
              >
                Retry
              </Button>
            )}
          </div>
        )}
      </div>

      {data && data.categories.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Filter by category"
        >
          <button
            type="button"
            onClick={() => {
              setCategory('All');
              setPage(1);
            }}
            aria-pressed={category === 'All'}
            className={cn('btn btn-sm', category === 'All' ? 'btn-primary' : 'btn-ghost')}
          >
            All
          </button>
          {data.categories.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setCategory(c.id);
                setPage(1);
              }}
              aria-pressed={category === c.id}
              className={cn('btn btn-sm gap-1.5', category === c.id ? 'btn-primary' : 'btn-ghost')}
            >
              <span>{c.label}</span>
              <span
                className={cn(
                  'text-[11px] tabular',
                  category === c.id ? 'opacity-80' : 'text-subtle',
                )}
              >
                {c.count}
              </span>
            </button>
          ))}
        </div>
      )}

      {data && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular text-subtle">
          <p>
            {data.total === 0
              ? 'No matching templates'
              : `Showing ${((data.page - 1) * data.limit + 1).toLocaleString()}–${Math.min(
                  data.page * data.limit,
                  data.total,
                ).toLocaleString()} of ${data.total.toLocaleString()} templates`}
            {q ? ` for “${q}”` : ''}
          </p>
          {data.pages > 1 && (
            <p>
              Page {data.page} of {data.pages}
            </p>
          )}
        </div>
      )}

      {loading && !data ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 9 }, (_, i) => (
            <Card key={i} className="space-y-3">
              <div className="flex items-center gap-3">
                <Skeleton className="size-12 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-36" />
                  <Skeleton className="h-3 w-24" />
                </div>
              </div>
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-8 w-full" />
            </Card>
          ))}
        </div>
      ) : !data?.items.length ? (
        <Card>
          <EmptyState
            icon={<Store />}
            title="No templates found"
            body={
              q
                ? `Nothing matched “${q}”. Try a broader keyword or switch category to All.`
                : 'No templates match the current filters.'
            }
            action={
              q || category !== 'All' || official ? (
                <Button
                  size="sm"
                  onClick={() => {
                    setSearchInput('');
                    setQ('');
                    setCategory('All');
                    setOfficial(false);
                    setPage(1);
                  }}
                >
                  Reset filters
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div
          className={cn(
            'stagger grid grid-cols-1 gap-4 transition-opacity sm:grid-cols-2 xl:grid-cols-3',
            loading && 'opacity-60',
          )}
        >
          {data.items.map((item) => {
            const inst = isInstalled(item);
            return (
              <Card
                key={item.id}
                as="article"
                className="group flex flex-col gap-3 transition hover:border-line-strong"
              >
                <div className="flex items-start gap-3">
                  <AppIcon icon={item.icon} name={item.name} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h2 className="min-w-0 truncate text-[15px] font-semibold">
                        <button
                          type="button"
                          onClick={() => setDetailId(item.id)}
                          className="max-w-full truncate text-left transition hover:text-accent hover:underline"
                        >
                          {item.name}
                        </button>
                      </h2>
                      {inst && (
                        <Badge tone="ok">{inst === 'stack' ? 'Stack' : 'Installed'}</Badge>
                      )}
                      {item.official && (
                        <Badge tone="info" icon={<BadgeCheck />}>
                          Official
                        </Badge>
                      )}
                      {item.beta && <Badge tone="warn">Beta</Badge>}
                      {item.deprecated && <Badge tone="danger">Deprecated</Badge>}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-subtle" title={item.repository}>
                      {item.author}
                      {item.repository ? (
                        <span className="font-mono"> · {item.repository}</span>
                      ) : null}
                    </p>
                  </div>
                </div>

                <p className="line-clamp-3 flex-1 text-sm leading-relaxed text-muted">
                  {item.description}
                </p>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2.5 text-[11px] tabular text-subtle">
                  <span className="truncate font-medium text-muted">{item.categoryLabel}</span>
                  {item.downloads > 0 && (
                    <span
                      className="inline-flex items-center gap-1"
                      title={`${item.downloads.toLocaleString()} pulls`}
                    >
                      <Download className="size-3" aria-hidden />
                      {fmtCount(item.downloads)}
                    </span>
                  )}
                  {item.stars > 0 && (
                    <span
                      className="inline-flex items-center gap-1"
                      title={`${item.stars.toLocaleString()} stars`}
                    >
                      <Star className="size-3 text-warn" aria-hidden />
                      {fmtCount(item.stars)}
                    </span>
                  )}
                  {item.trending >= 1 && (
                    <span
                      className="inline-flex items-center gap-0.5 text-accent"
                      title={`Trending +${item.trending.toFixed(1)}%`}
                    >
                      <Flame className="size-3" aria-hidden />
                      Trending
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="default"
                    className="flex-1"
                    icon={<Info />}
                    onClick={() => setDetailId(item.id)}
                  >
                    Details
                  </Button>
                  {admin && (
                    <Button
                      size="sm"
                      variant={inst ? 'default' : 'primary'}
                      className="flex-1"
                      icon={<Plus />}
                      onClick={() => onUse(item.id)}
                    >
                      {inst ? 'Install another' : 'Install'}
                    </Button>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {data && data.pages > 1 && (
        <div className="flex items-center justify-center gap-2 pt-2">
          <Button
            size="sm"
            variant="default"
            icon={<ChevronLeft />}
            disabled={data.page <= 1 || loading}
            onClick={() => {
              setPage((p) => Math.max(1, p - 1));
              window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
            }}
          >
            Previous
          </Button>
          <span className="px-3 text-xs tabular text-muted">
            Page {data.page} of {data.pages}
          </span>
          <Button
            size="sm"
            variant="default"
            disabled={data.page >= data.pages || loading}
            onClick={() => {
              setPage((p) => Math.min(data.pages, p + 1));
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            Next <ChevronRight className="size-3.5" aria-hidden />
          </Button>
        </div>
      )}

      <AppDetailModal
        id={detailId}
        admin={admin}
        onClose={() => setDetailId(null)}
        onInstall={(d) => {
          setDetailId(null);
          onUse(d.id, d);
        }}
      />
    </div>
  );
}

function AppDetailModal({
  id,
  admin,
  onClose,
  onInstall,
}: {
  id: string | null;
  admin: boolean;
  onClose: () => void;
  onInstall: (d: AppStoreTemplate) => void;
}) {
  const [detail, setDetail] = useState<AppStoreTemplate | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showCompose, setShowCompose] = useState(false);
  const [copied, setCopied] = useState(false);
  const composeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (showCompose) {
      requestAnimationFrame(() =>
        composeRef.current?.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'nearest',
        }),
      );
    }
  }, [showCompose]);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    setDetail(null);
    setErr(null);
    setShowCompose(false);
    setLoading(true);
    api
      .appStoreTemplate(id)
      .then((d) => {
        if (alive) setDetail(d);
      })
      .catch((e) => {
        if (alive) setErr((e as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [id]);

  const copyImage = async () => {
    if (!detail?.repository) return;
    if (await copyText(detail.repository)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const ports = detail?.variables.filter((v) => v.kind === 'port') ?? [];
  const paths = detail?.variables.filter((v) => v.kind === 'path') ?? [];
  const envs = detail?.variables.filter((v) => !v.kind || v.kind === 'env') ?? [];

  return (
    <Modal
      open={Boolean(id)}
      onClose={onClose}
      size="xl"
      title={
        detail ? (
          <span className="flex flex-wrap items-center gap-2">
            <span>{detail.name}</span>
            {detail.official && (
              <Badge tone="info" icon={<BadgeCheck />}>
                Official
              </Badge>
            )}
            {detail.beta && <Badge tone="warn">Beta</Badge>}
            {detail.deprecated && <Badge tone="danger">Deprecated</Badge>}
          </span>
        ) : (
          'Template details'
        )
      }
      description={detail ? `${detail.author} · ${detail.categoryLabel}` : undefined}
      icon={detail ? <AppIcon icon={detail.icon} name={detail.name} size="sm" /> : <Boxes />}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {detail && (
            <Button
              variant="ghost"
              icon={<FileCode />}
              aria-expanded={showCompose}
              onClick={() => setShowCompose((v) => !v)}
            >
              {showCompose ? 'Hide compose preview' : 'Preview compose'}
            </Button>
          )}
          {admin && detail && (
            <Button variant="primary" icon={<Plus />} onClick={() => onInstall(detail)}>
              Install as stack
            </Button>
          )}
        </>
      }
    >
      {loading ? (
        <div className="space-y-3 py-4">
          <Skeleton className="h-6 w-64" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : err ? (
        <p className="text-sm text-danger" role="alert">
          {err}
        </p>
      ) : detail ? (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface-2 px-3.5 py-2.5 text-xs">
            <span className="text-subtle">Image</span>
            <code className="min-w-0 flex-1 truncate font-mono text-ink">{detail.repository}</code>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyImage()}>
              {copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {detail.downloads > 0 && (
              <Badge icon={<Download />}>{fmtCount(detail.downloads)} pulls</Badge>
            )}
            {detail.stars > 0 && <Badge icon={<Star />}>{fmtCount(detail.stars)} stars</Badge>}
            {detail.network && <Badge>Network: {detail.network}</Badge>}
            {detail.privileged && <Badge tone="warn">Privileged</Badge>}
            {detail.lastUpdate > 0 && (
              <Badge>Updated {ago(new Date(detail.lastUpdate * 1000).toISOString())}</Badge>
            )}
          </div>

          {detail.requires && (
            <div className="flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn/5 p-3 text-sm text-muted">
              <TriangleAlert className="mt-0.5 size-4 flex-none text-warn" aria-hidden />
              <div>
                <p className="font-medium text-ink">Requirements</p>
                <p className="mt-0.5 whitespace-pre-line text-xs leading-relaxed">
                  {detail.requires}
                </p>
              </div>
            </div>
          )}

          {detail.caComment && (
            <div className="flex items-start gap-2.5 rounded-xl border border-info/30 bg-info/5 p-3 text-sm text-muted">
              <Info className="mt-0.5 size-4 flex-none text-info" aria-hidden />
              <div>
                <p className="font-medium text-ink">Maintainer note</p>
                <p className="mt-0.5 whitespace-pre-line text-xs leading-relaxed">
                  {detail.caComment}
                </p>
              </div>
            </div>
          )}

          <div>
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-subtle">
              Overview
            </p>
            <p className="whitespace-pre-line text-sm leading-relaxed text-muted">
              {detail.overview}
            </p>
          </div>

          {detail.branches.length > 0 && (
            <div>
              <p className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-subtle">
                Available tags
              </p>
              <div className="flex flex-wrap gap-1.5">
                {detail.branches.map((b) => (
                  <span
                    key={b.tag}
                    title={b.description || b.tag}
                    className="badge max-w-xs font-mono"
                  >
                    <Tag className="size-3 flex-none" aria-hidden />
                    <span className="truncate">
                      :{b.tag}
                      {b.description ? ` — ${b.description}` : ''}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}

          {(ports.length > 0 || paths.length > 0 || envs.length > 0) && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              {ports.length > 0 && (
                <div className="rounded-xl border border-line bg-surface-2 p-3">
                  <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
                    Ports ({ports.length})
                  </p>
                  <ul className="space-y-1 text-xs">
                    {ports.slice(0, 8).map((p) => (
                      <li key={p.name} className="flex items-center justify-between gap-2">
                        <span className="truncate text-muted">{p.label}</span>
                        <span className="flex-none font-mono text-ink">
                          {p.default || p.target}/{p.mode || 'tcp'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {paths.length > 0 && (
                <div className="rounded-xl border border-line bg-surface-2 p-3">
                  <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
                    Volumes ({paths.length})
                  </p>
                  <ul className="space-y-1 text-xs">
                    {paths.slice(0, 8).map((p) => (
                      <li
                        key={p.name}
                        className="truncate font-mono text-muted"
                        title={`${p.default || '(host path)'} → ${p.target}`}
                      >
                        {p.target}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {envs.length > 0 && (
                <div className="rounded-xl border border-line bg-surface-2 p-3">
                  <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
                    Variables ({envs.length})
                  </p>
                  <ul className="space-y-1 text-xs">
                    {envs.slice(0, 8).map((v) => (
                      <li key={v.name} className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-muted">{v.target || v.name}</span>
                        {v.required && <span className="flex-none text-[10px] text-warn">req</span>}
                      </li>
                    ))}
                    {envs.length > 8 && <li className="text-subtle">+{envs.length - 8} more…</li>}
                  </ul>
                </div>
              )}
            </div>
          )}

          {showCompose && (
            <div ref={composeRef}>
              <p className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-subtle">
                Generated docker-compose.yml
              </p>
              <pre
                className="max-h-72 overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[11px] leading-relaxed text-ink/90"
                tabIndex={0}
              >
                {detail.compose}
              </pre>
            </div>
          )}

          {(safeHttpUrl(detail.project) ||
            safeHttpUrl(detail.support) ||
            safeHttpUrl(detail.registry) ||
            safeHttpUrl(detail.readme) ||
            safeHttpUrl(detail.templateUrl)) && (
            <div className="flex flex-wrap gap-2 border-t border-line pt-3">
              {safeHttpUrl(detail.project) && (
                <a
                  className="btn btn-sm btn-ghost"
                  href={safeHttpUrl(detail.project)!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink className="size-3.5" aria-hidden />
                  Project
                </a>
              )}
              {safeHttpUrl(detail.support) && (
                <a
                  className="btn btn-sm btn-ghost"
                  href={safeHttpUrl(detail.support)!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <MessageSquare className="size-3.5" aria-hidden />
                  Support thread
                </a>
              )}
              {safeHttpUrl(detail.readme) && (
                <a
                  className="btn btn-sm btn-ghost"
                  href={safeHttpUrl(detail.readme)!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <BookOpen className="size-3.5" aria-hidden />
                  Docs
                </a>
              )}
              {safeHttpUrl(detail.registry) && (
                <a
                  className="btn btn-sm btn-ghost"
                  href={safeHttpUrl(detail.registry)!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Boxes className="size-3.5" aria-hidden />
                  Registry
                </a>
              )}
              {safeHttpUrl(detail.templateUrl) && (
                <a
                  className="btn btn-sm btn-ghost"
                  href={safeHttpUrl(detail.templateUrl)!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <FileCode className="size-3.5" aria-hidden />
                  Unraid XML
                </a>
              )}
            </div>
          )}
        </div>
      ) : null}
    </Modal>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type FileRoot } from '@/api';
import { cn } from '@/lib/format';
import { ChevronRight, Folder, FolderOpen, HardDrive } from '@/components/icons';
import { collator, join } from './shared';

interface TreeNodeState {
  dirs: string[];
  loading: boolean;
  loaded: boolean;
  truncated: number;
  error?: string;
}

const MAX_TREE_DIRS = 150;
const nodeKey = (rootId: string, path: string) => `${rootId}::${path}`;

function parseNodeKey(key: string): [string, string] {
  const idx = key.indexOf('::');
  return idx < 0 ? [key, ''] : [key.slice(0, idx), key.slice(idx + 2)];
}

function ancestorsOf(path: string): string[] {
  if (!path) return [''];
  const parts = path.split('/').filter(Boolean);
  const out = [''];
  for (let i = 0; i < parts.length; i++) {
    out.push(parts.slice(0, i + 1).join('/'));
  }
  return out;
}

export function FolderTree({
  roots,
  activeRootId,
  activePath,
  showHidden,
  version,
  onNavigate,
}: {
  roots: FileRoot[];
  activeRootId: string;
  activePath: string;
  showHidden: boolean;
  version: number;
  onNavigate: (rootId: string, path: string) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const init = new Set<string>();
    const first = activeRootId || roots.find((r) => r.available)?.id;
    if (first) init.add(nodeKey(first, ''));
    return init;
  });
  const [nodes, setNodes] = useState<Record<string, TreeNodeState>>({});
  const inflightRef = useRef(new Set<string>());
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const loadNode = useCallback(
    async (rootId: string, path: string, force = false): Promise<string[] | null> => {
      if (!rootId) return null;
      const k = nodeKey(rootId, path);
      if (inflightRef.current.has(k)) return null;
      if (!force && nodesRef.current[k]?.loaded) return nodesRef.current[k].dirs;

      inflightRef.current.add(k);
      setNodes((prev) => ({
        ...prev,
        [k]: {
          dirs: prev[k]?.dirs ?? [],
          loaded: prev[k]?.loaded ?? false,
          truncated: prev[k]?.truncated ?? 0,
          loading: true,
        },
      }));

      try {
        const res = await api.fileList(rootId, path, showHidden);
        const allDirs = res.entries
          .filter((e) => e.type === 'dir')
          .map((e) => e.name)
          .sort((a, b) => collator.compare(a, b));
        const dirs = allDirs.slice(0, MAX_TREE_DIRS);
        setNodes((prev) => ({
          ...prev,
          [k]: {
            dirs,
            loaded: true,
            loading: false,
            truncated: Math.max(0, allDirs.length - dirs.length),
          },
        }));
        return dirs;
      } catch (e) {
        setNodes((prev) => ({
          ...prev,
          [k]: {
            dirs: prev[k]?.dirs ?? [],
            loaded: true,
            loading: false,
            truncated: 0,
            error: (e as Error).message,
          },
        }));
        return null;
      } finally {
        inflightRef.current.delete(k);
      }
    },
    [showHidden],
  );

  // Auto-expand active root + ancestor folders along the current path so the tree mirrors navigation
  useEffect(() => {
    if (!activeRootId) return;
    const keysToExpand = ancestorsOf(activePath).map((p) => nodeKey(activeRootId, p));
    setExpanded((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const k of keysToExpand) {
        if (!next.has(k)) {
          next.add(k);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const p of ancestorsOf(activePath)) {
      void loadNode(activeRootId, p);
    }
  }, [activeRootId, activePath, loadNode]);

  // Reload expanded branches top-down so deleted/renamed folders are pruned without 404s
  const prevHiddenRef = useRef(showHidden);
  const prevVersionRef = useRef(version);
  useEffect(() => {
    const hiddenChanged = prevHiddenRef.current !== showHidden;
    const versionChanged = prevVersionRef.current !== version;
    prevHiddenRef.current = showHidden;
    prevVersionRef.current = version;
    if (!hiddenChanged && !versionChanged) return;
    if (hiddenChanged) setNodes({});

    let cancelled = false;
    const keys = Array.from(expandedRef.current).sort((a, b) => {
      const [, pa] = parseNodeKey(a);
      const [, pb] = parseNodeKey(b);
      const da = pa ? pa.split('/').length : 0;
      const db = pb ? pb.split('/').length : 0;
      return da - db;
    });

    void (async () => {
      const knownDirs = new Map<string, Set<string>>();
      const stale: string[] = [];
      for (const k of keys) {
        if (cancelled) return;
        const [r, p] = parseNodeKey(k);
        if (p) {
          const slash = p.lastIndexOf('/');
          const parentPath = slash < 0 ? '' : p.slice(0, slash);
          const leaf = slash < 0 ? p : p.slice(slash + 1);
          const parentDirs = knownDirs.get(nodeKey(r, parentPath));
          if (parentDirs && !parentDirs.has(leaf)) {
            stale.push(k);
            continue;
          }
        }
        const dirs = await loadNode(r, p, true);
        if (dirs) knownDirs.set(k, new Set(dirs));
      }
      if (!cancelled && stale.length) {
        setExpanded((prev) => {
          const next = new Set(prev);
          for (const k of stale) next.delete(k);
          return next;
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [showHidden, version, loadNode]);

  const toggleExpand = (rootId: string, path: string) => {
    const k = nodeKey(rootId, path);
    const willExpand = !expandedRef.current.has(k);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (willExpand) next.add(k);
      else next.delete(k);
      return next;
    });
    if (willExpand) void loadNode(rootId, path);
  };

  const availableRoots = roots.filter((r) => r.available);

  return (
    <ul aria-label="Folder hierarchy" className="space-y-0.5 text-xs">
      {availableRoots.map((r) => {
        const k = nodeKey(r.id, '');
        const isExpanded = expanded.has(k);
        const isCurrent = activeRootId === r.id && activePath === '';
        const st = nodes[k];
        const isLeaf = st?.loaded && st.dirs.length === 0 && !st.error;

        return (
          <li key={r.id}>
            <div
              className={cn(
                'group flex items-center gap-0.5 rounded-lg pr-1.5 transition',
                isCurrent
                  ? 'bg-accent/15 text-accent font-medium'
                  : 'text-ink hover:bg-surface-2',
              )}
            >
              <button
                type="button"
                aria-expanded={isLeaf ? undefined : isExpanded}
                aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${r.name}`}
                disabled={isLeaf}
                onClick={() => toggleExpand(r.id, '')}
                className={cn(
                  'grid size-6 flex-none place-items-center rounded-md text-subtle transition hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
                  isLeaf && 'pointer-events-none opacity-20',
                )}
              >
                <ChevronRight
                  className={cn('size-3.5 transition-transform duration-150', isExpanded && 'rotate-90')}
                  aria-hidden
                />
              </button>
              <button
                type="button"
                onClick={() => {
                  onNavigate(r.id, '');
                  if (!isExpanded) toggleExpand(r.id, '');
                }}
                aria-current={isCurrent ? 'page' : undefined}
                className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
              >
                <HardDrive
                  className={cn(
                    'size-3.5 flex-none',
                    isCurrent || activeRootId === r.id ? 'text-accent' : 'text-subtle',
                  )}
                  aria-hidden
                />
                <span className="truncate font-medium">{r.name}</span>
              </button>
            </div>
            {isExpanded && (
              <TreeChildren
                rootId={r.id}
                parentPath=""
                depth={1}
                activeRootId={activeRootId}
                activePath={activePath}
                expanded={expanded}
                nodes={nodes}
                onToggle={toggleExpand}
                onNavigate={onNavigate}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TreeChildren({
  rootId,
  parentPath,
  depth,
  activeRootId,
  activePath,
  expanded,
  nodes,
  onToggle,
  onNavigate,
}: {
  rootId: string;
  parentPath: string;
  depth: number;
  activeRootId: string;
  activePath: string;
  expanded: Set<string>;
  nodes: Record<string, TreeNodeState>;
  onToggle: (rootId: string, path: string) => void;
  onNavigate: (rootId: string, path: string) => void;
}) {
  const k = nodeKey(rootId, parentPath);
  const st = nodes[k];

  if (!st || (st.loading && !st.loaded)) {
    return (
      <div className="ml-[11px] space-y-1 border-l border-line/70 py-1 pl-3" aria-busy="true">
        <div className="h-4 w-28 animate-pulse rounded bg-surface-2" />
        <div className="h-4 w-20 animate-pulse rounded bg-surface-2" />
      </div>
    );
  }

  if (st.error) {
    return (
      <p className="ml-[11px] border-l border-line/70 py-1 pl-3 text-[11px] text-subtle">
        Couldn’t load folders
      </p>
    );
  }

  if (st.dirs.length === 0) return null;

  return (
    <ul className="ml-[11px] space-y-0.5 border-l border-line/70 pl-1.5 pt-0.5">
      {st.dirs.map((dir) => {
        const rel = join(parentPath, dir);
        const childKey = nodeKey(rootId, rel);
        const isExpanded = expanded.has(childKey);
        const isCurrent = activeRootId === rootId && activePath === rel;
        const isAncestor =
          activeRootId === rootId && activePath.startsWith(`${rel}/`);
        const childSt = nodes[childKey];
        const isLeaf = childSt?.loaded && childSt.dirs.length === 0 && !childSt.error;

        return (
          <li key={rel}>
            <div
              className={cn(
                'group flex items-center gap-0.5 rounded-lg pr-1.5 transition',
                isCurrent
                  ? 'bg-accent/15 font-medium text-accent'
                  : isAncestor
                    ? 'text-ink'
                    : 'text-muted hover:bg-surface-2 hover:text-ink',
              )}
            >
              <button
                type="button"
                aria-expanded={isLeaf ? undefined : isExpanded}
                aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${dir}`}
                disabled={isLeaf}
                onClick={() => onToggle(rootId, rel)}
                className={cn(
                  'grid size-6 flex-none place-items-center rounded text-subtle transition hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
                  isLeaf && 'pointer-events-none opacity-0',
                )}
              >
                <ChevronRight
                  className={cn('size-3 transition-transform duration-150', isExpanded && 'rotate-90')}
                  aria-hidden
                />
              </button>
              <button
                type="button"
                title={dir}
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => onNavigate(rootId, rel)}
                onDoubleClick={() => {
                  if (!isLeaf) onToggle(rootId, rel);
                }}
                className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
              >
                {isExpanded || isCurrent ? (
                  <FolderOpen
                    className={cn(
                      'size-3.5 flex-none',
                      isCurrent ? 'text-accent' : 'text-accent/80',
                    )}
                    aria-hidden
                  />
                ) : (
                  <Folder className="size-3.5 flex-none text-subtle group-hover:text-muted" aria-hidden />
                )}
                <span className="truncate">{dir}</span>
              </button>
            </div>
            {isExpanded && depth < 12 && (
              <TreeChildren
                rootId={rootId}
                parentPath={rel}
                depth={depth + 1}
                activeRootId={activeRootId}
                activePath={activePath}
                expanded={expanded}
                nodes={nodes}
                onToggle={onToggle}
                onNavigate={onNavigate}
              />
            )}
          </li>
        );
      })}
      {st.truncated > 0 && (
        <li className="py-0.5 pl-6 text-[11px] text-subtle">
          +{st.truncated.toLocaleString()} more folders
        </li>
      )}
    </ul>
  );
}

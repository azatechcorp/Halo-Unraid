import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type FileEntry,
  type FileKind,
  type SearchResult,
  type ShareLink,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { useRouter } from '@/lib/router';
import { copyText } from '@/lib/clipboard';
import { store } from '@/lib/storage';
import { ago, bytes, cn, dateTime } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  ArrowDown,
  ArrowUp,
  Check as CheckIcon,
  ChevronRight,
  ClipboardPaste,
  CloudUpload,
  Copy,
  Download,
  Eye,
  EyeOff,
  Folder,
  FolderInput,
  FolderPlus,
  FolderUp,
  HardDrive,
  House,
  LayoutGrid,
  Link2,
  List,
  PanelRight,
  Pencil,
  RefreshCw,
  Scissors,
  Search,
  Share2,
  Shield,
  Trash2,
  Upload,
  X,
} from '@/components/icons';
import {
  baseName,
  collator,
  FileGlyph,
  join,
  PAGE,
  parentOf,
  plural,
} from './files/shared';
import { Check } from '@/components/ui/Field';
import { filesFromDrop, UploadPanel, useUploads } from './files/uploads';
import { NameDialog } from './files/dialogs';
import { FolderTree } from './files/FolderTree';
import { Preview, type PreviewItem } from './files/Preview';
import { octalToSymbolic, PermissionsModal } from './files/PermissionsModal';
import { CreateShareModal, SharesManagerModal } from './files/ShareModal';

type KindFilter = 'all' | 'dir' | 'media' | 'docs' | 'archive';

interface FileClipboard {
  mode: 'copy' | 'move';
  root: string;
  rootName: string;
  fromPath: string;
  items: { name: string; path: string; type: 'dir' | 'file' }[];
}

interface Prefs {
  view: 'list' | 'grid';
  hidden: boolean;
  inspector: boolean;
  sort: 'name' | 'size' | 'mtime';
  dir: 'asc' | 'desc';
}

const PREFS_KEY = 'halo.files.v2';

const matchFilter = (e: FileEntry, f: KindFilter) => {
  if (f === 'all') return true;
  if (f === 'dir') return e.type === 'dir';
  if (f === 'media') return e.kind === 'image' || e.kind === 'video' || e.kind === 'audio';
  if (f === 'docs') return e.kind === 'text' || e.kind === 'pdf';
  if (f === 'archive') return e.kind === 'archive';
  return true;
};

export function FilesPage() {
  const { can } = useAuth();
  const { route, navigate } = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const operator = can('operator');
  const admin = can('admin');

  const roots = useResource('file-roots', api.fileRoots, { interval: 60_000 });
  const sharesRes = useResource<ShareLink[]>('file-shares', api.fileShares, {
    enabled: operator,
    interval: 30_000,
  });
  const rootId = route.params.get('root') || roots.data?.find((r) => r.available)?.id || '';
  const root = roots.data?.find((r) => r.id === rootId);
  const path = route.params.get('path') ?? '';
  const qParam = route.params.get('q') ?? '';
  const [treeVersion, setTreeVersion] = useState(0);

  const [prefs, setPrefsRaw] = useState<Prefs>(() =>
    store.get(PREFS_KEY, {
      view: 'list',
      hidden: false,
      inspector: true,
      sort: 'name',
      dir: 'asc',
    } as Prefs),
  );
  const setPrefs = (p: Partial<Prefs>) =>
    setPrefsRaw((cur) => {
      const next = { ...cur, ...p };
      store.set(PREFS_KEY, next);
      return next;
    });

  const key = `files:${rootId}:${path}:${prefs.hidden ? 1 : 0}`;
  const listing = useResource(
    key,
    () => api.fileList(rootId, path, prefs.hidden),
    { enabled: Boolean(rootId) },
  );
  const listingRef = useRef(listing);
  listingRef.current = listing;

  const go = useCallback(
    (r: string, p: string) => {
      const qs = new URLSearchParams({ root: r, ...(p ? { path: p } : {}) }).toString();
      navigate(`/files?${qs}`);
    },
    [navigate],
  );

  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [shown, setShown] = useState(PAGE);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const anchor = useRef<number | null>(null);

  useEffect(() => {
    setSel(new Set());
    anchor.current = null;
    setShown(PAGE);
    setKindFilter('all');
  }, [rootId, path, prefs.hidden]);

  const rawEntries = listing.data?.entries ?? [];
  const filterCounts = useMemo(
    () => ({
      dir: rawEntries.filter((e) => e.type === 'dir').length,
      media: rawEntries.filter(
        (e) => e.kind === 'image' || e.kind === 'video' || e.kind === 'audio',
      ).length,
      docs: rawEntries.filter((e) => e.kind === 'text' || e.kind === 'pdf').length,
      archive: rawEntries.filter((e) => e.kind === 'archive').length,
    }),
    [rawEntries],
  );

  const entries = useMemo(() => {
    const list = rawEntries.filter((e) => matchFilter(e, kindFilter));
    const dirMul = prefs.dir === 'asc' ? 1 : -1;
    return list.toSorted((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      if (prefs.sort === 'size') {
        return ((a.size ?? 0) - (b.size ?? 0)) * dirMul || collator.compare(a.name, b.name);
      }
      if (prefs.sort === 'mtime') return a.mtime.localeCompare(b.mtime) * dirMul;
      return collator.compare(a.name, b.name) * dirMul;
    });
  }, [rawEntries, kindFilter, prefs.sort, prefs.dir]);

  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (es) => {
        if (es[0]?.isIntersecting) setShown((n) => n + PAGE);
      },
      { rootMargin: '600px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [entries.length]);

  const visible = entries.slice(0, shown);
  const selected = entries.filter((e) => sel.has(e.name));
  const count = selected.length;

  const activeShareMap = useMemo(() => {
    const map = new Map<string, ShareLink>();
    for (const s of sharesRes.data ?? []) {
      if (s.active && s.root === rootId) map.set(s.path, s);
    }
    return map;
  }, [sharesRes.data, rootId]);
  const activeShareCount = useMemo(
    () => (sharesRes.data ?? []).filter((s) => s.active).length,
    [sharesRes.data],
  );

  const toggle = (i: number, shift: boolean) => {
    const e = visible[i];
    setSel((cur) => {
      const next = new Set(cur);
      if (shift && anchor.current !== null) {
        const [a, b] = [anchor.current, i].sort((x, y) => x - y);
        const on = !cur.has(e.name);
        for (let k = a; k <= b; k++) {
          if (on) next.add(visible[k].name);
          else next.delete(visible[k].name);
        }
      } else if (next.has(e.name)) next.delete(e.name);
      else next.add(e.name);
      return next;
    });
    anchor.current = i;
  };

  const [term, setTerm] = useState(qParam);
  const [search, setSearch] = useState<SearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState('');

  useEffect(() => {
    setTerm(qParam);
  }, [rootId, path]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const t = term.trim();
    if (t.length < 2) {
      setSearch(null);
      setSearchErr('');
      return;
    }
    let alive = true;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const r = await api.fileSearch(rootId, path, t, prefs.hidden);
        if (alive) {
          setSearch(r);
          setSearchErr('');
        }
      } catch (e) {
        if (alive) setSearchErr((e as Error).message);
      } finally {
        if (alive) setSearching(false);
      }
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [term, rootId, path, prefs.hidden]);

  const inSearch = term.trim().length >= 2;

  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(refreshTimer.current), []);

  const uploads = useUploads((r, d) => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      const cur = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
      if ((cur.get('root') || rootId) === r && (cur.get('path') ?? '') === d) {
        void listingRef.current.refresh();
      }
      void roots.refresh();
      setTreeVersion((v) => v + 1);
    }, 300);
  });

  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const startUpload = async (list: { file: File | null; rel: string }[]) => {
    if (!operator || !rootId || !list.length) return;
    const files = list.filter((x): x is { file: File; rel: string } => Boolean(x.file));
    const total = files.reduce((a, x) => a + x.file.size, 0);
    if (root && total > root.free) {
      toast.error(
        'Not enough free space',
        `${bytes(total)} to upload, ${bytes(root.free)} free on ${root.name}.`,
      );
      return;
    }
    const existing = new Map((listing.data?.entries ?? []).map((e) => [e.name, e.type]));
    const topFiles = files.filter((x) => !x.rel.includes('/'));
    const clashes = topFiles.filter((x) => existing.get(x.file.name) === 'file');
    const blocked = [
      ...topFiles.filter((x) => existing.get(x.file.name) === 'dir'),
      ...list.filter((x) => x.rel.includes('/') && existing.get(x.rel.split('/')[0]) === 'file'),
    ];
    if (blocked.length) {
      toast.error(
        'Name already used',
        `“${baseName(blocked[0].rel.replace(/\/$/, '').split('/')[0])}” exists here as a different type. Rename one of them first.`,
      );
      return;
    }
    let replace = false;
    if (clashes.length) {
      replace = await confirm({
        title:
          clashes.length === 1
            ? `Replace “${clashes[0].file.name}”?`
            : `${clashes.length} files already exist`,
        body:
          clashes.length === 1
            ? 'A file with this name is already in this folder. Cancel to skip it and upload the rest.'
            : `${clashes
                .slice(0, 3)
                .map((c) => c.file.name)
                .join(', ')}${clashes.length > 3 ? '…' : ''} — replace them? Cancel to skip them and upload the rest.`,
        confirmText: 'Replace',
      });
    }
    const skip = new Set(replace ? [] : clashes.map((c) => c.file.name));
    const dirs = [
      ...new Set(
        list.flatMap((x) => {
          const parts = x.rel.replace(/\/$/, '').split('/');
          const n = x.rel.endsWith('/') ? parts.length : parts.length - 1;
          return Array.from({ length: n }, (_, i) => parts.slice(0, i + 1).join('/'));
        }),
      ),
    ].sort((a, b) => a.split('/').length - b.split('/').length);

    try {
      for (const d of dirs) {
        await api
          .fileMkdir(rootId, join(path, parentOf(d)), baseName(d))
          .catch((e: unknown) => {
            if (!(e instanceof ApiError && e.status === 409)) throw e;
          });
      }
    } catch (e) {
      toast.error('Couldn’t create folders for the upload', (e as Error).message);
      return;
    }
    if (dirs.length) void listing.refresh();
    const todo = files.filter((x) => !(x.rel === x.file.name && skip.has(x.file.name)));
    if (!todo.length) return;
    uploads.add(
      todo.map((x) => ({
        root: rootId,
        dir: join(path, parentOf(x.rel)),
        file: x.file,
        overwrite: replace && x.rel === x.file.name,
      })),
    );
  };

  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const dropProps =
    operator && !inSearch
      ? {
          onDragEnter: (e: React.DragEvent) => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            dragDepth.current++;
            setDragging(true);
          },
          onDragOver: (e: React.DragEvent) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }
          },
          onDragLeave: () => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (!dragDepth.current) setDragging(false);
          },
          onDrop: async (e: React.DragEvent) => {
            e.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            try {
              await startUpload(await filesFromDrop(e.dataTransfer));
            } catch (x) {
              toast.error('Couldn’t read the dropped items', (x as Error).message);
            }
          },
        }
      : {};

  const [nameDlg, setNameDlg] = useState<
    null | { mode: 'mkdir' } | { mode: 'rename'; entry: FileEntry }
  >(null);
  const [clipboard, setClipboard] = useState<FileClipboard | null>(null);
  const [pasting, setPasting] = useState(false);
  const [permItems, setPermItems] = useState<FileEntry[] | null>(null);
  const [shareItem, setShareItem] = useState<FileEntry | null>(null);
  const [manageShares, setManageShares] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [preview, setPreview] = useState<PreviewItem | null>(null);

  const after = async () => {
    setSel(new Set());
    setTreeVersion((v) => v + 1);
    await Promise.all([listing.refresh(), roots.refresh()]);
  };

  const doDelete = async (items: FileEntry[]) => {
    if (!items.length) return;
    const folders = items.filter((i) => i.type === 'dir').length;
    const what = items.length === 1 ? `“${items[0].name}”` : `${items.length} items`;
    const ok = await confirm({
      tone: 'danger',
      title: `Delete ${what}?`,
      confirmText: 'Delete permanently',
      body: (
        <>
          This can’t be undone — unRAID has no recycle bin unless you installed one.
          {folders ? (
            <>
              {' '}
              {folders === 1 && items.length === 1
                ? 'The folder'
                : `${folders} ${folders === 1 ? 'folder' : 'folders'}`}{' '}
              and everything inside {folders === 1 && items.length === 1 ? 'it' : 'them'} will be
              removed.
            </>
          ) : null}
        </>
      ),
      typeToConfirm: folders ? 'delete' : undefined,
    });
    if (!ok) return;
    try {
      await toast.promise(
        api.fileDelete(
          rootId,
          items.map((i) => join(path, i.name)),
        ),
        {
          loading: `Deleting ${what}…`,
          success: `Deleted ${what}`,
          error: 'Delete failed',
        },
      );
    } catch {
      // Toast displayed
    }
    await after();
  };

  const stageClipboard = (mode: 'copy' | 'move', items: FileEntry[]) => {
    if (!items.length || !rootId) return;
    setClipboard({
      mode,
      root: rootId,
      rootName: root?.name ?? rootId,
      fromPath: path,
      items: items.map((i) => ({ name: i.name, path: join(path, i.name), type: i.type })),
    });
    setSel(new Set());
  };

  const clipSameFolder = Boolean(
    clipboard && clipboard.root === rootId && clipboard.fromPath === path,
  );
  const clipInsideSelf = Boolean(
    clipboard &&
      clipboard.root === rootId &&
      clipboard.items.some(
        (it) => it.type === 'dir' && (path === it.path || path.startsWith(`${it.path}/`)),
      ),
  );
  const canPasteHere = Boolean(
    operator &&
      clipboard &&
      rootId &&
      !inSearch &&
      !pasting &&
      !clipInsideSelf &&
      !(clipboard.mode === 'move' && clipSameFolder),
  );
  const pasteLabel =
    clipboard?.mode === 'move'
      ? 'Move here'
      : clipSameFolder
        ? 'Duplicate here'
        : 'Paste here';

  const cutNamesHere = useMemo(() => {
    if (!clipboard || clipboard.mode !== 'move' || clipboard.root !== rootId || clipboard.fromPath !== path) {
      return null;
    }
    return new Set(clipboard.items.map((i) => i.name));
  }, [clipboard, rootId, path]);

  const pasteClipboard = async () => {
    if (!clipboard || !canPasteHere) return;
    const copy = clipboard.mode === 'copy';
    const items = clipboard.items;
    const what = items.length === 1 ? `“${items[0].name}”` : `${items.length} items`;
    const run = (overwrite: boolean) =>
      api.fileTransfer({
        root: clipboard.root,
        paths: items.map((i) => i.path),
        destRoot: rootId,
        destPath: path,
        copy,
        overwrite,
      });

    setPasting(true);
    let succeeded = false;
    try {
      await toast.promise(run(false), {
        loading: `${copy ? 'Copying' : 'Moving'} ${what}…`,
        success: `${copy ? 'Copied' : 'Moved'} ${what}`,
        error: (e) =>
          e instanceof ApiError && e.status === 409
            ? 'Some names already exist there'
            : `${copy ? 'Copy' : 'Move'} failed`,
      });
      succeeded = true;
    } catch (e) {
      if (
        e instanceof ApiError &&
        e.status === 409 &&
        (await confirm({
          tone: 'danger',
          title: 'Replace existing items?',
          body: `${e.message}. Replace everything with the same name in this folder?`,
          confirmText: 'Replace',
        }))
      ) {
        try {
          await toast.promise(run(true), {
            loading: `${copy ? 'Copying' : 'Moving'} ${what}…`,
            success: `${copy ? 'Copied' : 'Moved'} ${what}`,
            error: `${copy ? 'Copy' : 'Move'} failed`,
          });
          succeeded = true;
        } catch {
          // Toast displayed
        }
      }
    } finally {
      setPasting(false);
    }
    if (succeeded) {
      setClipboard(null);
      await after();
    }
  };

  const download = (items: FileEntry[]) => {
    if (items.length > 10) {
      toast.warning(
        'Too many at once',
        'Select up to 10 items, or put them in a folder and download that as a zip.',
      );
      return;
    }
    items.forEach((e, i) =>
      setTimeout(() => {
        const a = document.createElement('a');
        a.href = api.fileDownloadUrl(rootId, join(path, e.name));
        a.download = e.type === 'dir' ? `${e.name}.zip` : e.name;
        document.body.append(a);
        a.click();
        a.remove();
      }, i * 400),
    );
    if (items.some((e) => e.type === 'dir')) {
      toast.info('Preparing zip', 'Folders download as .zip, streamed as it’s built.');
    }
  };

  const open = (
    e: {
      name: string;
      type: 'dir' | 'file';
      kind: FileKind;
      size: number | null;
      mtime: string | null;
    },
    at = join(path, e.name),
  ) => {
    if (e.type === 'dir') {
      setTerm('');
      go(rootId, at);
      return;
    }
    setPreview({ path: at, name: e.name, kind: e.kind, size: e.size, mtime: e.mtime });
  };

  const copyFullPath = async (text: string) => {
    const ok = await copyText(text);
    if (!ok) {
      toast.error('Couldn’t copy path', text);
      return;
    }
    setCopiedPath(true);
    toast.success('Path copied', text);
    setTimeout(() => setCopiedPath(false), 1800);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest('input, textarea, select, dialog')) return;
    const mod = e.metaKey || e.ctrlKey;
    if ((e.key === 'a' || e.key === 'A') && mod) {
      e.preventDefault();
      setSel(new Set(entries.map((x) => x.name)));
    } else if ((e.key === 'c' || e.key === 'C') && mod && operator && selected.length && !inSearch) {
      e.preventDefault();
      stageClipboard('copy', selected);
    } else if ((e.key === 'x' || e.key === 'X') && mod && operator && selected.length && !inSearch) {
      e.preventDefault();
      stageClipboard('move', selected);
    } else if ((e.key === 'v' || e.key === 'V') && mod && canPasteHere) {
      e.preventDefault();
      void pasteClipboard();
    } else if (e.key === 'Escape') {
      if (count) setSel(new Set());
      else if (clipboard) setClipboard(null);
    } else if (
      (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) &&
      admin &&
      selected.length
    ) {
      e.preventDefault();
      void doDelete(selected);
    } else if (e.key === 'Backspace' && path && !count) {
      e.preventDefault();
      go(rootId, parentOf(path));
    } else if (e.key === 'F2' && operator && selected.length === 1) {
      e.preventDefault();
      setNameDlg({ mode: 'rename', entry: selected[0] });
    }
  };

  const crumbs = path ? path.split('/') : [];
  const allOn = entries.length > 0 && count === entries.length;
  const someOn = count > 0 && !allOn;
  const inspected = count === 1 && !inSearch ? selected[0] : null;
  const pathSep = root?.path.includes('\\') ? '\\' : '/';
  const fullDirPath = root
    ? [root.path.replace(/[\\/]+$/, ''), ...path.split('/').filter(Boolean)]
        .filter(Boolean)
        .join(pathSep)
    : '';

  const sortBtn = (k: Prefs['sort'], label: string, cls = '') => (
    <button
      type="button"
      className={cn(
        'inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 py-1 hover:text-ink',
        prefs.sort === k && 'text-ink',
        cls,
      )}
      onClick={() =>
        setPrefs(
          prefs.sort === k
            ? { dir: prefs.dir === 'asc' ? 'desc' : 'asc' }
            : { sort: k, dir: k === 'name' ? 'asc' : 'desc' },
        )
      }
      aria-label={`Sort by ${label}${
        prefs.sort === k
          ? `, currently ${prefs.dir === 'asc' ? 'ascending' : 'descending'}`
          : ''
      }`}
    >
      {label}
      {prefs.sort === k &&
        (prefs.dir === 'asc' ? (
          <ArrowUp className="size-3" aria-hidden />
        ) : (
          <ArrowDown className="size-3" aria-hidden />
        ))}
    </button>
  );

  return (
    <>
      <PageHeader
        title="Files"
        description="Modern file manager for your unRAID shares, disks and pools — with permissions, ownership and shareable download links."
        actions={
          operator && (
            <div className="flex flex-wrap items-center gap-2">
              {clipboard && (
                <Button
                  variant="primary"
                  icon={<ClipboardPaste />}
                  loading={pasting}
                  disabled={!canPasteHere}
                  onClick={() => void pasteClipboard()}
                >
                  {pasteLabel} ({clipboard.items.length})
                </Button>
              )}
              <Button icon={<Share2 />} onClick={() => setManageShares(true)}>
                Shared links{activeShareCount > 0 ? ` (${activeShareCount})` : ''}
              </Button>
              <Button
                icon={<FolderPlus />}
                disabled={!rootId || inSearch}
                onClick={() => setNameDlg({ mode: 'mkdir' })}
              >
                New folder
              </Button>
              <Button
                icon={<FolderUp />}
                className="hidden sm:inline-flex"
                disabled={!rootId || inSearch}
                onClick={() => folderInput.current?.click()}
              >
                Upload folder
              </Button>
              <Button
                variant={clipboard ? 'default' : 'primary'}
                icon={<Upload />}
                disabled={!rootId || inSearch}
                onClick={() => fileInput.current?.click()}
              >
                Upload
              </Button>
            </div>
          )
        }
      />

      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const f = [...(e.target.files ?? [])];
          e.target.value = '';
          void startUpload(f.map((file) => ({ file, rel: file.name })));
        }}
      />
      <input
        ref={folderInput}
        type="file"
        hidden
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        onChange={(e) => {
          const f = [...(e.target.files ?? [])];
          e.target.value = '';
          void startUpload(
            f.map((file) => ({ file, rel: file.webkitRelativePath || file.name })),
          );
        }}
      />

      {roots.error && !roots.data ? (
        <ErrorState error={roots.error} onRetry={roots.refresh} />
      ) : (
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <aside
            aria-label="Storage locations and folder tree"
            className="glass flex-none p-3 lg:sticky lg:top-[calc(var(--frame)+5rem)] lg:w-64 xl:w-72"
          >
            <p className="px-2 pb-2 text-[11px] font-semibold uppercase tracking-wider text-subtle">
              Locations
            </p>
            {roots.data ? (
              <div
                className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1"
                role="tablist"
                aria-label="Locations"
                onKeyDown={(e) => {
                  const avail = roots.data!.filter((r) => r.available);
                  if (!avail.length) return;
                  const idx = Math.max(0, avail.findIndex((r) => r.id === rootId));
                  let next = -1;
                  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (idx + 1) % avail.length;
                  else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft')
                    next = (idx - 1 + avail.length) % avail.length;
                  else if (e.key === 'Home') next = 0;
                  else if (e.key === 'End') next = avail.length - 1;
                  if (next < 0) return;
                  e.preventDefault();
                  const target = avail[next];
                  setTerm('');
                  go(target.id, '');
                  document.getElementById(`files-root-tab-${target.id}`)?.focus();
                }}
              >
                {roots.data.map((r) => {
                  const usedPct = r.total
                    ? Math.min(100, Math.round(((r.total - r.free) / r.total) * 100))
                    : 0;
                  const active = r.id === rootId;
                  return (
                    <button
                      key={r.id}
                      id={`files-root-tab-${r.id}`}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-controls="files-browser-panel"
                      tabIndex={active ? 0 : -1}
                      disabled={!r.available}
                      onClick={() => {
                        setTerm('');
                        go(r.id, '');
                      }}
                      className={cn(
                        'flex flex-col gap-2 rounded-xl border px-3 py-2.5 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
                        active
                          ? 'border-accent/45 bg-accent/10 text-ink shadow-sm'
                          : 'border-line/70 bg-surface-2/50 text-muted hover:border-line-strong hover:bg-surface-2 hover:text-ink',
                        !r.available && 'opacity-40',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                          <HardDrive
                            className={cn(
                              'size-4 flex-none',
                              active ? 'text-accent' : 'text-subtle',
                            )}
                            aria-hidden
                          />
                          <span className="truncate">{r.name}</span>
                        </span>
                        {r.available && r.total > 0 && (
                          <span className="flex-none text-[11px] font-medium tabular text-subtle">
                            {usedPct}%
                          </span>
                        )}
                      </div>
                      {r.available && r.total > 0 && (
                        <>
                          <span
                            className="h-1.5 w-full overflow-hidden rounded-full bg-bg/80"
                            aria-hidden
                          >
                            <span
                              className={cn(
                                'block h-full rounded-full transition-[width] duration-300',
                                usedPct > 90
                                  ? 'bg-danger'
                                  : usedPct > 80
                                    ? 'bg-warn'
                                    : 'bg-accent',
                              )}
                              style={{ width: `${usedPct}%` }}
                            />
                          </span>
                          <span className="flex items-center justify-between gap-2 text-[11px] tabular text-subtle">
                            <span>{bytes(r.free)} free</span>
                            <span>{bytes(r.total)}</span>
                          </span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <Skeleton className="h-24 w-full" />
            )}

            {roots.data && roots.data.some((r) => r.available) && (
              <div className="mt-4 hidden border-t border-line pt-3 lg:block">
                <p className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-subtle">
                  Explorer
                </p>
                <div className="max-h-[calc(100dvh-25rem)] min-h-36 overflow-y-auto pr-0.5">
                  <FolderTree
                    roots={roots.data}
                    activeRootId={rootId}
                    activePath={path}
                    showHidden={prefs.hidden}
                    version={treeVersion}
                    onNavigate={(r, p) => {
                      setTerm('');
                      go(r, p);
                    }}
                  />
                </div>
              </div>
            )}

            {operator && (
              <div className="mt-4 hidden border-t border-line pt-3 lg:block">
                <button
                  type="button"
                  onClick={() => setManageShares(true)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-line bg-surface-2/60 px-3 py-2 text-xs font-medium text-muted transition hover:border-line-strong hover:text-ink"
                >
                  <span className="inline-flex items-center gap-2">
                    <Share2 className="size-3.5 text-accent" aria-hidden />
                    Shared links
                  </span>
                  <Badge tone={activeShareCount > 0 ? 'accent' : undefined}>
                    {activeShareCount}
                  </Badge>
                </button>
              </div>
            )}
          </aside>

          <section
            aria-label="File browser"
            className="glass relative flex min-w-0 flex-1 flex-col overflow-clip"
            onKeyDown={onKeyDown}
            {...dropProps}
          >
            <div
              id="files-browser-panel"
              role="tabpanel"
              aria-labelledby={rootId ? `files-root-tab-${rootId}` : undefined}
              className="flex min-w-0 flex-1 flex-col"
            >
            <div className="flex flex-col gap-3 border-b border-line p-3 sm:p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  iconOnly
                  icon={<ArrowUp />}
                  disabled={!path}
                  onClick={() => {
                    setTerm('');
                    go(rootId, parentOf(path));
                  }}
                >
                  Up one folder
                </Button>
                <nav aria-label="Folder path" className="min-w-0 flex-1 overflow-x-auto">
                  <ol className="flex items-center gap-0.5 whitespace-nowrap text-sm">
                    <li>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 font-medium hover:bg-surface-2"
                        onClick={() => {
                          setTerm('');
                          go(rootId, '');
                        }}
                        aria-current={!path ? 'page' : undefined}
                      >
                        <House className="size-4 text-accent" aria-hidden />
                        {root?.name ?? '…'}
                      </button>
                    </li>
                    {crumbs.map((c, i) => (
                      <li key={i} className="flex items-center gap-0.5">
                        <ChevronRight className="size-3.5 flex-none text-subtle" aria-hidden />
                        <button
                          type="button"
                          className={cn(
                            'max-w-[16rem] truncate rounded-lg px-2 py-1 hover:bg-surface-2',
                            i === crumbs.length - 1 ? 'font-medium text-ink' : 'text-muted',
                          )}
                          aria-current={i === crumbs.length - 1 ? 'page' : undefined}
                          onClick={() => {
                            setTerm('');
                            go(rootId, crumbs.slice(0, i + 1).join('/'));
                          }}
                        >
                          {c}
                        </button>
                      </li>
                    ))}
                  </ol>
                </nav>
                <div className="flex flex-none items-center gap-0.5 sm:gap-1">
                  {fullDirPath && (
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={copiedPath ? <CheckIcon /> : <Copy />}
                      onClick={() => void copyFullPath(fullDirPath)}
                    >
                      Copy server path
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={prefs.hidden ? <Eye /> : <EyeOff />}
                    aria-pressed={prefs.hidden}
                    onClick={() => setPrefs({ hidden: !prefs.hidden })}
                  >
                    Show hidden files
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={prefs.view === 'list' ? <LayoutGrid /> : <List />}
                    onClick={() => setPrefs({ view: prefs.view === 'list' ? 'grid' : 'list' })}
                  >
                    {prefs.view === 'list' ? 'Grid view' : 'List view'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<PanelRight />}
                    aria-pressed={prefs.inspector}
                    className="hidden xl:inline-flex"
                    onClick={() => setPrefs({ inspector: !prefs.inspector })}
                  >
                    Toggle inspector
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<RefreshCw />}
                    loading={listing.refreshing && Boolean(listing.data)}
                    onClick={() => {
                      void listing.refresh();
                      void roots.refresh();
                      setTreeVersion((v) => v + 1);
                      if (operator) void sharesRes.refresh();
                    }}
                  >
                    Refresh
                  </Button>
                </div>
              </div>

              <search aria-label="Filter files" className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-52 flex-1">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle"
                    aria-hidden
                  />
                  <input
                    id="files-search"
                    name="search"
                    type="search"
                    className="input !h-9 w-full pl-9 pr-8"
                    placeholder={
                      path ? `Search in ${baseName(path)}…` : `Search ${root?.name ?? ''}…`
                    }
                    aria-label="Search files and folders"
                    value={term}
                    onChange={(e) => setTerm(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && term) {
                        e.stopPropagation();
                        setTerm('');
                      }
                    }}
                  />
                  {term && (
                    <button
                      type="button"
                      className="absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-subtle hover:text-ink"
                      onClick={() => setTerm('')}
                      aria-label="Clear search"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>

                {!inSearch && rawEntries.length > 0 && (
                  <div
                    className="flex flex-wrap items-center gap-1"
                    role="group"
                    aria-label="Filter file types"
                  >
                    {(
                      [
                        ['all', 'All', rawEntries.length],
                        ['dir', 'Folders', filterCounts.dir],
                        ['media', 'Media', filterCounts.media],
                        ['docs', 'Docs', filterCounts.docs],
                        ['archive', 'Archives', filterCounts.archive],
                      ] as const
                    )
                      .filter(([k, , n]) => k === 'all' || n > 0)
                      .map(([k, lbl, n]) => (
                        <button
                          key={k}
                          type="button"
                          aria-pressed={kindFilter === k}
                          onClick={() => setKindFilter(k)}
                          className={cn(
                            'rounded-lg px-2.5 py-1 text-xs font-medium transition',
                            kindFilter === k
                              ? 'bg-accent/15 text-accent ring-1 ring-accent/35'
                              : 'text-subtle hover:bg-surface-2 hover:text-ink',
                          )}
                        >
                          {lbl} <span className="tabular text-subtle">{n}</span>
                        </button>
                      ))}
                  </div>
                )}
              </search>
            </div>

            {((clipboard && operator) || (count > 0 && !inSearch)) && (
              <div className="sticky top-[calc(var(--frame)+4rem)] z-20">
                {clipboard && operator && (
                  <div
                    className="flex flex-wrap items-center gap-2 border-b border-accent/30 bg-accent/[0.1] px-3 py-2.5 [backdrop-filter:blur(var(--blur))] sm:px-4"
                    role="toolbar"
                    aria-label="Clipboard actions"
                  >
                    <Badge
                      tone={clipboard.mode === 'move' ? 'warn' : 'accent'}
                      icon={clipboard.mode === 'move' ? <Scissors /> : <Copy />}
                      className="flex-none"
                    >
                      {clipboard.mode === 'move' ? 'Moving' : 'Copying'}{' '}
                      {clipboard.items.length === 1
                        ? `“${clipboard.items[0].name}”`
                        : `${clipboard.items.length} items`}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted">
                      {clipInsideSelf ? (
                        <span className="text-warn">
                          Can’t {clipboard.mode} a folder into itself — choose another folder.
                        </span>
                      ) : clipboard.mode === 'move' && clipSameFolder ? (
                        'Navigate to the destination folder, then click Move here.'
                      ) : clipboard.mode === 'copy' && clipSameFolder ? (
                        'Navigate anywhere to paste, or duplicate here as “… (copy)”.'
                      ) : (
                        <>
                          From{' '}
                          <span className="font-mono text-[11px] text-ink">
                            {clipboard.rootName}
                            {clipboard.fromPath ? `/${clipboard.fromPath}` : ''}
                          </span>
                        </>
                      )}
                    </span>
                    <div className="ml-auto flex flex-none items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<ClipboardPaste />}
                        loading={pasting}
                        disabled={!canPasteHere}
                        onClick={() => void pasteClipboard()}
                      >
                        {pasteLabel}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<X />}
                        disabled={pasting}
                        onClick={() => setClipboard(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}

                {count > 0 && !inSearch && (
                  <div
                    className="flex flex-wrap items-center gap-1.5 border-b border-line bg-raised/95 px-3 py-2.5 [backdrop-filter:blur(var(--blur))] sm:px-4"
                    role="toolbar"
                    aria-label="Selection actions"
                  >
                <Badge tone="accent" className="flex-none">
                  {count}
                  <span className="max-sm:sr-only"> selected</span>
                </Badge>
                <span className="hidden text-xs text-subtle md:inline">
                  {bytes(selected.reduce((a, e) => a + (e.size ?? 0), 0))}
                  {selected.some((e) => e.type === 'dir') ? ' + folders' : ''}
                </span>
                <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1 sm:gap-1.5 [&>*]:flex-none">
                  <Button
                    size="sm"
                    icon={<Download />}
                    title="Download"
                    onClick={() => download(selected)}
                  >
                    <span className="max-sm:sr-only">Download</span>
                  </Button>
                  {operator && count === 1 && (
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<Share2 />}
                      title="Share download link"
                      onClick={() => setShareItem(selected[0])}
                    >
                      <span className="max-sm:sr-only">Share link</span>
                    </Button>
                  )}
                  {admin && (
                    <Button
                      size="sm"
                      icon={<Shield />}
                      title="Change owner & permissions"
                      onClick={() => setPermItems(selected)}
                    >
                      <span className="max-sm:sr-only">Permissions</span>
                    </Button>
                  )}
                  {operator && (
                    <Button
                      size="sm"
                      icon={<Copy />}
                      title="Copy selected items (Ctrl+C)"
                      onClick={() => stageClipboard('copy', selected)}
                    >
                      <span className="max-sm:sr-only">Copy</span>
                    </Button>
                  )}
                  {operator && (
                    <Button
                      size="sm"
                      icon={<Scissors />}
                      title="Cut / Move selected items (Ctrl+X)"
                      onClick={() => stageClipboard('move', selected)}
                    >
                      <span className="max-sm:sr-only">Move</span>
                    </Button>
                  )}
                  {operator && count === 1 && (
                    <Button
                      size="sm"
                      icon={<Pencil />}
                      title="Rename"
                      onClick={() => setNameDlg({ mode: 'rename', entry: selected[0] })}
                    >
                      <span className="max-sm:sr-only">Rename</span>
                    </Button>
                  )}
                  {admin && (
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<Trash2 />}
                      title="Delete"
                      onClick={() => void doDelete(selected)}
                    >
                      <span className="max-sm:sr-only">Delete</span>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<X />}
                    onClick={() => setSel(new Set())}
                  >
                    Clear selection
                  </Button>
                </div>
              </div>
                )}
              </div>
            )}

            <div className="relative flex min-h-[22rem] flex-1">
              <div className="@container/files min-w-0 flex-1 p-2 sm:p-3">
                {inSearch ? (
                  <SearchResults
                    search={search}
                    busy={searching}
                    error={searchErr}
                    term={term.trim()}
                    scope={path ? `/${path}` : (root?.name ?? '')}
                    onOpen={(h) =>
                      h.type === 'dir' ? (setTerm(''), go(rootId, h.path)) : open({ ...h }, h.path)
                    }
                    onReveal={(h) => {
                      setTerm('');
                      go(rootId, parentOf(h.path));
                    }}
                  />
                ) : listing.error && !listing.data ? (
                  <div className="p-2">
                    <ErrorState error={listing.error} onRetry={listing.refresh} />
                    {path && (
                      <Button
                        className="mt-3"
                        icon={<ArrowUp />}
                        onClick={() => go(rootId, parentOf(path))}
                      >
                        Go to the parent folder
                      </Button>
                    )}
                  </div>
                ) : !listing.data ? (
                  <div
                    role="status"
                    className="space-y-2 p-1"
                    aria-busy="true"
                    aria-label="Loading folder"
                  >
                    {Array.from({ length: 8 }, (_, i) => (
                      <Skeleton key={i} className="h-11" />
                    ))}
                  </div>
                ) : entries.length === 0 ? (
                  <EmptyState
                    icon={<Folder />}
                    title={
                      kindFilter !== 'all'
                        ? 'No matching items in this folder'
                        : 'This folder is empty'
                    }
                    body={
                      kindFilter !== 'all'
                        ? 'Try switching the type filter back to All.'
                        : listing.data.hiddenCount && !prefs.hidden
                          ? `${listing.data.hiddenCount} hidden ${
                              listing.data.hiddenCount === 1 ? 'item' : 'items'
                            } — use the eye button to show ${
                              listing.data.hiddenCount === 1 ? 'it' : 'them'
                            }.`
                          : operator
                            ? 'Drop files here, or use Upload.'
                            : undefined
                    }
                    action={
                      kindFilter !== 'all' ? (
                        <Button size="sm" onClick={() => setKindFilter('all')}>
                          Show all items
                        </Button>
                      ) : operator ? (
                        <Button
                          variant="primary"
                          size="sm"
                          icon={<Upload />}
                          onClick={() => fileInput.current?.click()}
                        >
                          Upload files
                        </Button>
                      ) : undefined
                    }
                  />
                ) : (
                  <>
                    <div className="flex items-center gap-3 px-2 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-subtle">
                      <Check
                        label={allOn ? 'Deselect all' : 'Select all'}
                        checked={allOn}
                        indeterminate={someOn}
                        onToggle={() =>
                          setSel(allOn ? new Set() : new Set(entries.map((e) => e.name)))
                        }
                      />
                      <div className="min-w-[10rem] flex-1">{sortBtn('name', 'Name')}</div>
                      {prefs.view === 'list' && (
                        <>
                          <div className="hidden w-24 flex-none @[54rem]/files:block">Owner</div>
                          <div className="hidden w-14 flex-none @[34rem]/files:block">Mode</div>
                          <div className="hidden w-20 flex-none justify-end @[26rem]/files:flex">
                            {sortBtn('size', 'Size')}
                          </div>
                          <div className="hidden w-28 flex-none justify-end @[44rem]/files:flex">
                            {sortBtn('mtime', 'Modified')}
                          </div>
                          <div className="w-24 flex-none" />
                        </>
                      )}
                      {prefs.view === 'grid' && (
                        <div className="flex gap-2">
                          {sortBtn('size', 'Size')}
                          {sortBtn('mtime', 'Modified')}
                        </div>
                      )}
                    </div>

                    {prefs.view === 'list' ? (
                      <ul
                        className="space-y-0.5"
                        aria-label={`Contents of ${path ? baseName(path) : root?.name}`}
                      >
                        {visible.map((e, i) => {
                          const rel = join(path, e.name);
                          const shared = activeShareMap.get(rel);
                          const ownerLabel = e.owner
                            ? `${e.owner}:${e.group ?? e.gid ?? ''}`
                            : '';
                          return (
                            <li
                              key={e.name}
                              className={cn(
                                'group flex items-center gap-3 rounded-xl px-2 py-1 transition-colors',
                                sel.has(e.name)
                                  ? 'bg-accent/10 ring-1 ring-accent/25'
                                  : 'hover:bg-surface-2',
                                cutNamesHere?.has(e.name) && 'opacity-50',
                              )}
                            >
                              <Check
                                label={`Select ${e.name}`}
                                checked={sel.has(e.name)}
                                onToggle={(shift) => toggle(i, shift)}
                              />
                              <button
                                type="button"
                                className="flex min-w-[10rem] flex-1 items-center gap-3 rounded-lg py-1.5 text-left"
                                onClick={() => open(e)}
                                title={e.link ? `${e.name} → ${e.link}` : e.name}
                              >
                                <span className="grid size-8 flex-none place-items-center rounded-lg border border-line bg-surface-2">
                                  <FileGlyph kind={e.kind} className="size-4" />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="flex items-center gap-1.5">
                                    <span className="truncate text-sm font-medium">{e.name}</span>
                                    {e.link && (
                                      <Link2
                                        role="img"
                                        className="size-3.5 flex-none text-subtle"
                                        aria-label="symbolic link"
                                      />
                                    )}
                                    {shared && (
                                      <Badge
                                        tone="info"
                                        icon={<Share2 />}
                                        className="!h-5 !px-1.5 !text-[10px]"
                                      >
                                        Shared
                                      </Badge>
                                    )}
                                  </span>
                                  <span className="block text-[11px] text-subtle @[26rem]/files:hidden">
                                    {e.type === 'dir' ? 'Folder' : bytes(e.size ?? 0)} · {e.mode} ·{' '}
                                    {ago(e.mtime)}
                                  </span>
                                </span>
                              </button>

                              <span
                                className="hidden w-24 flex-none truncate font-mono text-xs text-subtle @[54rem]/files:block"
                                title={
                                  ownerLabel ? `${ownerLabel} (${e.uid}:${e.gid})` : undefined
                                }
                              >
                                {ownerLabel || '—'}
                              </span>

                              {admin ? (
                                <button
                                  type="button"
                                  onClick={() => setPermItems([e])}
                                  aria-label={`Permissions ${e.mode} for ${e.name}`}
                                  title={`${octalToSymbolic(e.mode, e.type === 'dir')} — click to change owner & permissions`}
                                  className="hidden min-h-6 w-14 flex-none rounded-md px-1.5 py-0.5 text-left font-mono text-xs text-muted transition hover:bg-raised hover:text-accent @[34rem]/files:block"
                                >
                                  {e.mode}
                                </button>
                              ) : (
                                <span
                                  className="hidden w-14 flex-none font-mono text-xs text-subtle @[34rem]/files:block"
                                  title={octalToSymbolic(e.mode, e.type === 'dir')}
                                >
                                  {e.mode}
                                </span>
                              )}

                              <span className="hidden w-20 flex-none text-right text-sm tabular text-muted @[26rem]/files:block">
                                {e.type === 'dir' ? '—' : bytes(e.size ?? 0)}
                              </span>
                              <span
                                className="hidden w-28 flex-none whitespace-nowrap text-right text-xs tabular text-muted @[44rem]/files:block"
                                title={dateTime(e.mtime)}
                              >
                                {ago(e.mtime)}
                              </span>

                              <div className="flex w-24 flex-none items-center justify-end gap-0.5 opacity-100 transition md:opacity-0 md:focus-within:opacity-100 md:group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                                {operator && (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm btn-icon"
                                    title="Share download link"
                                    onClick={() => setShareItem(e)}
                                  >
                                    <Share2 className="size-3.5" />
                                    <span className="sr-only">Share {e.name}</span>
                                  </button>
                                )}
                                {admin && (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm btn-icon"
                                    title="Owner & permissions"
                                    onClick={() => setPermItems([e])}
                                  >
                                    <Shield className="size-3.5" />
                                    <span className="sr-only">Permissions for {e.name}</span>
                                  </button>
                                )}
                                <a
                                  href={api.fileDownloadUrl(rootId, rel)}
                                  download={e.type === 'dir' ? `${e.name}.zip` : e.name}
                                  className="btn btn-ghost btn-sm btn-icon"
                                  title={e.type === 'dir' ? 'Download as zip' : 'Download'}
                                >
                                  <Download className="size-3.5" />
                                  <span className="sr-only">
                                    Download {e.name}
                                    {e.type === 'dir' ? ' as zip' : ''}
                                  </span>
                                </a>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <ul
                        className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
                        aria-label={`Contents of ${path ? baseName(path) : root?.name}`}
                      >
                        {visible.map((e, i) => {
                          const rel = join(path, e.name);
                          const shared = activeShareMap.get(rel);
                          return (
                            <li
                              key={e.name}
                              className={cn(
                                'group relative overflow-hidden rounded-2xl border transition',
                                sel.has(e.name)
                                  ? 'border-accent bg-accent/10'
                                  : 'border-line bg-surface-2 hover:border-line-strong',
                                cutNamesHere?.has(e.name) && 'border-dashed opacity-50',
                              )}
                            >
                              <Check
                                label={`Select ${e.name}`}
                                checked={sel.has(e.name)}
                                onToggle={(shift) => toggle(i, shift)}
                                className={cn(
                                  '!absolute left-2 top-2 z-10 !m-0 rounded-lg bg-raised/80 [backdrop-filter:blur(calc(var(--blur)*0.35))] transition',
                                  !sel.has(e.name) &&
                                    'opacity-70 focus-visible:opacity-100 group-hover:opacity-100',
                                )}
                              />
                              {operator && (
                                <button
                                  type="button"
                                  onClick={() => setShareItem(e)}
                                  title="Share download link"
                                  aria-label={`Share ${e.name}`}
                                  className="absolute right-2 top-2 z-10 grid size-7 place-items-center rounded-lg border border-line bg-raised/80 text-muted opacity-0 [backdrop-filter:blur(calc(var(--blur)*0.35))] transition hover:text-accent focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                                >
                                  <Share2 className="size-3.5" aria-hidden />
                                </button>
                              )}
                              <button
                                type="button"
                                className="block w-full text-left"
                                onClick={() => open(e)}
                                title={e.name}
                              >
                                <span className="grid aspect-[4/3] place-items-center overflow-hidden bg-raised/40">
                                  {e.kind === 'image' && (e.size ?? 0) < 25 * 2 ** 20 ? (
                                    <Thumb src={api.fileDownloadUrl(rootId, rel, true)} />
                                  ) : (
                                    <FileGlyph kind={e.kind} className="size-10" />
                                  )}
                                </span>
                                <span className="block px-2.5 py-2">
                                  <span className="flex items-center gap-1.5">
                                    <span className="truncate text-sm font-medium">{e.name}</span>
                                    {shared && (
                                      <Share2
                                        role="img"
                                        className="size-3 flex-none text-info"
                                        aria-label="Shared"
                                      />
                                    )}
                                  </span>
                                  <span className="mt-0.5 block truncate text-[11px] text-subtle">
                                    {e.type === 'dir' ? 'Folder' : bytes(e.size ?? 0)} · {e.mode} ·{' '}
                                    {ago(e.mtime)}
                                  </span>
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    {shown < entries.length && (
                      <div ref={sentinel} className="py-6 text-center text-xs text-subtle">
                        Showing {shown.toLocaleString()} of {entries.length.toLocaleString()}…
                      </div>
                    )}
                    <p className="px-2 pt-3 text-xs text-subtle" aria-live="polite">
                      {plural(entries.filter((e) => e.type === 'dir').length, 'folder')} ·{' '}
                      {plural(entries.filter((e) => e.type === 'file').length, 'file')} ·{' '}
                      {bytes(entries.reduce((a, e) => a + (e.size ?? 0), 0))}
                      {listing.data.hiddenCount > 0 &&
                        !prefs.hidden &&
                        ` · ${listing.data.hiddenCount} hidden`}
                      {listing.data.truncated && ' · showing the first 10,000 entries'}
                    </p>
                  </>
                )}
              </div>

              {prefs.inspector && inspected && (
                <aside
                  aria-label="Item details"
                  className="hidden w-72 flex-none border-l border-line bg-surface-2/35 p-4 xl:flex xl:flex-col xl:gap-4"
                >
                  <div className="flex items-start gap-3">
                    <span className="grid size-11 flex-none place-items-center rounded-xl border border-line bg-surface-2">
                      <FileGlyph kind={inspected.kind} className="size-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold" title={inspected.name}>
                        {inspected.name}
                      </p>
                      <p className="text-xs text-subtle">
                        {inspected.type === 'dir'
                          ? 'Folder'
                          : `${inspected.kind.toUpperCase()} · ${bytes(inspected.size ?? 0)}`}
                      </p>
                    </div>
                  </div>

                  {inspected.kind === 'image' && (inspected.size ?? 0) < 25 * 2 ** 20 && (
                    <div className="overflow-hidden rounded-xl border border-line bg-bg">
                      <img
                        src={api.fileDownloadUrl(rootId, join(path, inspected.name), true)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="max-h-40 w-full object-contain"
                      />
                    </div>
                  )}

                  <dl className="space-y-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-subtle">Owner</dt>
                      <dd className="font-mono text-ink">
                        {inspected.owner ?? inspected.uid ?? '—'}:
                        {inspected.group ?? inspected.gid ?? '—'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-subtle">Permissions</dt>
                      <dd
                        className="font-mono text-ink"
                        title={octalToSymbolic(inspected.mode, inspected.type === 'dir')}
                      >
                        {inspected.mode}{' '}
                        <span className="text-subtle">
                          ({octalToSymbolic(inspected.mode, inspected.type === 'dir')})
                        </span>
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-subtle">Modified</dt>
                      <dd className="tabular text-muted">{dateTime(inspected.mtime)}</dd>
                    </div>
                    <div>
                      <dt className="mb-1 text-subtle">Server path</dt>
                      <dd className="flex items-center gap-1 rounded-lg border border-line bg-bg/60 px-2 py-1 font-mono text-[11px] text-muted">
                        <span
                          className="min-w-0 flex-1 truncate"
                          title={[fullDirPath, inspected.name].filter(Boolean).join(pathSep)}
                        >
                          {[fullDirPath, inspected.name].filter(Boolean).join(pathSep)}
                        </span>
                        <button
                          type="button"
                          className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-ink"
                          onClick={() =>
                            void copyFullPath(
                              [fullDirPath, inspected.name].filter(Boolean).join(pathSep),
                            )
                          }
                          title="Copy path"
                          aria-label="Copy server path"
                        >
                          <Copy className="size-3" aria-hidden />
                        </button>
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-auto space-y-2 border-t border-line pt-3">
                    {operator && (
                      <div className="grid grid-cols-2 gap-1.5">
                        <Button
                          size="sm"
                          variant="default"
                          icon={<Copy />}
                          onClick={() => stageClipboard('copy', [inspected])}
                        >
                          Copy
                        </Button>
                        <Button
                          size="sm"
                          variant="default"
                          icon={<Scissors />}
                          onClick={() => stageClipboard('move', [inspected])}
                        >
                          Move
                        </Button>
                      </div>
                    )}
                    {operator && (
                      <Button
                        size="sm"
                        variant="primary"
                        className="w-full"
                        icon={<Share2 />}
                        onClick={() => setShareItem(inspected)}
                      >
                        {activeShareMap.has(join(path, inspected.name))
                          ? 'Manage share link'
                          : 'Share download link'}
                      </Button>
                    )}
                    {admin && (
                      <Button
                        size="sm"
                        variant="default"
                        className="w-full"
                        icon={<Shield />}
                        onClick={() => setPermItems([inspected])}
                      >
                        Owner &amp; permissions
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="w-full"
                      icon={<Download />}
                      onClick={() => download([inspected])}
                    >
                      {inspected.type === 'dir' ? 'Download as .zip' : 'Download file'}
                    </Button>
                  </div>
                </aside>
              )}

              {dragging && (
                <div
                  className="pointer-events-none absolute inset-2 z-30 grid place-items-center rounded-2xl border-2 border-dashed border-accent bg-accent/10 [backdrop-filter:blur(calc(var(--blur)*0.35))]"
                  aria-hidden
                >
                  <div className="text-center">
                    <CloudUpload className="mx-auto mb-2 size-10 text-accent" />
                    <p className="font-medium">Drop to upload</p>
                    <p className="text-sm text-muted">
                      to {root?.name}
                      {path ? ` / ${path}` : ''}
                    </p>
                  </div>
                </div>
              )}
            </div>
            </div>
          </section>
        </div>
      )}

      <NameDialog
        open={Boolean(nameDlg)}
        title={nameDlg?.mode === 'rename' ? `Rename “${nameDlg.entry.name}”` : 'New folder'}
        initial={nameDlg?.mode === 'rename' ? nameDlg.entry.name : ''}
        selectStem={nameDlg?.mode === 'rename' && nameDlg.entry.type === 'file'}
        confirmText={nameDlg?.mode === 'rename' ? 'Rename' : 'Create folder'}
        hint={
          nameDlg?.mode === 'mkdir' && !path && rootId === 'shares'
            ? 'A new folder here becomes a new unRAID share with default settings.'
            : undefined
        }
        onClose={() => setNameDlg(null)}
        onSubmit={async (name) => {
          if (nameDlg?.mode === 'rename') {
            await api.fileRename(rootId, join(path, nameDlg.entry.name), name);
            toast.success('Renamed', `${nameDlg.entry.name} → ${name}`);
          } else {
            await api.fileMkdir(rootId, path, name);
            toast.success('Folder created', name);
          }
          setNameDlg(null);
          await after();
        }}
      />

      <PermissionsModal
        open={Boolean(permItems)}
        rootId={rootId}
        folderPath={path}
        items={permItems ?? []}
        onClose={() => setPermItems(null)}
        onApplied={after}
      />

      <CreateShareModal
        open={Boolean(shareItem)}
        rootId={rootId}
        folderPath={path}
        item={shareItem}
        existingShares={sharesRes.data ?? []}
        onClose={() => setShareItem(null)}
        onChanged={async () => {
          await sharesRes.refresh();
        }}
      />

      <SharesManagerModal
        open={manageShares}
        shares={sharesRes.data ?? []}
        onClose={() => setManageShares(false)}
        onChanged={async () => {
          await sharesRes.refresh();
        }}
      />

      <Preview
        item={preview}
        rootId={rootId}
        canEdit={admin}
        siblings={entries}
        folder={path}
        onClose={() => setPreview(null)}
        onNavigate={(e) => open(e)}
        onSaved={() => void listing.refresh()}
      />

      <UploadPanel uploads={uploads} roots={roots.data ?? []} />
    </>
  );
}

function Thumb({ src }: { src: string }) {
  const [broken, setBroken] = useState(false);
  return broken ? (
    <FileGlyph kind="image" className="size-10" />
  ) : (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className="size-full object-cover"
      onError={() => setBroken(true)}
    />
  );
}

function SearchResults({
  search,
  busy,
  error,
  term,
  scope,
  onOpen,
  onReveal,
}: {
  search: SearchResult | null;
  busy: boolean;
  error: string;
  term: string;
  scope: string;
  onOpen: (h: SearchResult['results'][number]) => void;
  onReveal: (h: SearchResult['results'][number]) => void;
}) {
  if (error) {
    return (
      <p role="alert" className="p-3 text-sm text-danger">
        {error}
      </p>
    );
  }
  if (!search) {
    return (
      <div className="space-y-2 p-1" aria-busy="true">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-11" />
        ))}
      </div>
    );
  }
  return (
    <div aria-busy={busy}>
      <p className="px-2 pb-2 text-xs text-subtle" aria-live="polite">
        {search.results.length
          ? `${search.results.length}${search.capped ? '+' : ''} matches for “${term}” in ${scope}`
          : `No matches for “${term}” in ${scope}`}
        {search.timedOut &&
          ' · stopped after 5 seconds — search a smaller folder for complete results'}
      </p>
      <ul className="space-y-0.5">
        {search.results.map((h) => (
          <li
            key={h.path}
            className="group flex items-center gap-3 rounded-xl px-2 py-1 hover:bg-surface-2"
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-3 py-1.5 text-left"
              onClick={() => onOpen(h)}
            >
              <span className="grid size-8 flex-none place-items-center rounded-lg border border-line bg-surface-2">
                <FileGlyph kind={h.kind} className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{h.name}</span>
                <span className="block truncate font-mono text-[11px] text-subtle">
                  /{parentOf(h.path) || ''}
                </span>
              </span>
              <span className="hidden text-sm tabular text-muted sm:block">
                {h.type === 'dir' ? 'Folder' : bytes(h.size ?? 0)}
              </span>
            </button>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon={<FolderInput />}
              onClick={() => onReveal(h)}
            >
              Show {h.name} in its folder
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

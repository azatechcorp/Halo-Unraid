import { useEffect, useReducer, useRef, useState } from 'react';
import { api, ApiError, type FileRoot } from '@/api';
import { bytes, cn } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Ban, ChevronDown, ChevronUp, CircleCheck, CircleX, RotateCw, X } from '@/components/icons';
import { FileGlyph, join } from './shared';

interface UploadItem {
  id: number;
  root: string;
  dir: string;
  name: string;
  size: number;
  file?: File;
  overwrite: boolean;
  status: 'queued' | 'uploading' | 'done' | 'error' | 'cancelled';
  loaded: number;
  error?: string;
  conflict?: boolean;
  ctrl?: AbortController;
}

let uploadSeq = 0;

const uq = {
  items: [] as UploadItem[],
  active: 0,
  subs: new Set<() => void>(),
  done: new Set<(root: string, dir: string) => void>(),
  raf: 0,
  clearTimer: undefined as ReturnType<typeof setTimeout> | undefined,
};

const emitUploads = () => uq.subs.forEach((f) => f());
const emitSoon = () => {
  if (!uq.raf) {
    uq.raf = requestAnimationFrame(() => {
      uq.raf = 0;
      emitUploads();
    });
  }
};

function scheduleAutoClear() {
  if (uq.clearTimer) {
    clearTimeout(uq.clearTimer);
    uq.clearTimer = undefined;
  }
  const hasActive = uq.items.some((i) => i.status === 'uploading' || i.status === 'queued');
  const hasFailed = uq.items.some((i) => i.status === 'error');
  if (uq.items.length > 0 && !hasActive && !hasFailed) {
    uq.clearTimer = setTimeout(() => {
      uq.clearTimer = undefined;
      uploadsApi.clear();
    }, 5000);
  }
}

function pumpUploads() {
  if (uq.clearTimer) {
    clearTimeout(uq.clearTimer);
    uq.clearTimer = undefined;
  }
  while (uq.active < 2) {
    const next = uq.items.find((i) => i.status === 'queued');
    if (!next) break;
    if (!next.file) {
      next.status = 'error';
      next.error = 'File is no longer available — please select it again';
      continue;
    }
    uq.active++;
    next.status = 'uploading';
    next.loaded = 0;
    next.error = undefined;
    next.conflict = false;
    next.ctrl = new AbortController();

    api
      .fileUpload(
        next.root,
        next.dir,
        next.file,
        next.overwrite,
        (loaded) => {
          next.loaded = loaded;
          emitSoon();
        },
        next.ctrl.signal,
      )
      .then(() => {
        next.status = 'done';
        next.loaded = next.size;
        next.file = undefined; // Release File blob memory immediately after completion
        uq.done.forEach((f) => f(next.root, next.dir));
      })
      .catch((err: unknown) => {
        const aborted =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof ApiError && err.status === -1);
        next.status = aborted ? 'cancelled' : 'error';
        if (aborted) next.file = undefined;
        next.error = err instanceof Error ? err.message : String(err);
        next.conflict = err instanceof ApiError && err.status === 409;
      })
      .finally(() => {
        next.ctrl = undefined;
        uq.active--;
        emitUploads();
        pumpUploads();
        scheduleAutoClear();
      });
  }
  emitUploads();
  scheduleAutoClear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (uq.items.some((i) => i.status === 'uploading' || i.status === 'queued')) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

const uploadsApi = {
  add(list: { root: string; dir: string; file: File; overwrite: boolean }[]) {
    uq.items = [
      ...uq.items,
      ...list.map((x) => ({
        ...x,
        name: x.file.name,
        size: x.file.size,
        id: ++uploadSeq,
        status: 'queued' as const,
        loaded: 0,
      })),
    ];
    pumpUploads();
  },
  cancel(id: number) {
    const i = uq.items.find((x) => x.id === id);
    if (!i) return;
    if (i.status === 'uploading') i.ctrl?.abort();
    else if (i.status === 'queued') {
      i.status = 'cancelled';
      i.file = undefined;
      emitUploads();
      scheduleAutoClear();
    }
  },
  cancelAll() {
    for (const i of uq.items) {
      if (i.status === 'uploading') i.ctrl?.abort();
      else if (i.status === 'queued') {
        i.status = 'cancelled';
        i.file = undefined;
      }
    }
    emitUploads();
    scheduleAutoClear();
  },
  retry(id: number, overwrite = false) {
    const i = uq.items.find((x) => x.id === id);
    if (!i || !i.file) return;
    i.status = 'queued';
    i.overwrite = overwrite || i.overwrite;
    pumpUploads();
  },
  clear() {
    if (uq.clearTimer) {
      clearTimeout(uq.clearTimer);
      uq.clearTimer = undefined;
    }
    uq.items = uq.items.filter((i) => i.status === 'uploading' || i.status === 'queued');
    emitUploads();
  },
};

export function useUploads(onFinished: (root: string, dir: string) => void) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => {
    const f = (r: string, d: string) => finished.current(r, d);
    uq.subs.add(bump);
    uq.done.add(f);
    return () => {
      uq.subs.delete(bump);
      uq.done.delete(f);
    };
  }, []);

  return { items: uq.items, ...uploadsApi };
}

export async function filesFromDrop(
  dt: DataTransfer,
): Promise<{ file: File | null; rel: string }[]> {
  const out: { file: File | null; rel: string }[] = [];
  const entries = [...dt.items].map((i) => (i.kind === 'file' ? i.webkitGetAsEntry?.() : null));
  if (!entries.some(Boolean)) return [...dt.files].map((f) => ({ file: f, rel: f.name }));

  const walk = async (e: FileSystemEntry, prefix: string): Promise<void> => {
    if (e.isFile) {
      const f = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
      out.push({ file: f, rel: join(prefix, f.name) });
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      const dirPath = join(prefix, e.name);
      out.push({ file: null, rel: `${dirPath}/` });
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) =>
          reader.readEntries(res, rej),
        );
        if (!batch.length) break;
        for (const c of batch) await walk(c, dirPath);
      }
    }
  };

  for (const e of entries) if (e) await walk(e, '');
  return out;
}

export function UploadPanel({
  uploads,
  roots,
}: {
  uploads: ReturnType<typeof useUploads>;
  roots: FileRoot[];
}) {
  const [collapsed, setCollapsed] = useState(false);
  const items = uploads.items;
  const active = items.filter((i) => i.status === 'uploading' || i.status === 'queued');
  const failed = items.filter((i) => i.status === 'error');

  if (!items.length) return null;

  const doneN = items.filter((i) => i.status === 'done').length;
  const total = items
    .filter((i) => i.status !== 'cancelled')
    .reduce((a, i) => a + i.size, 0);
  const loaded = items
    .filter((i) => i.status !== 'cancelled')
    .reduce((a, i) => a + (i.status === 'done' ? i.size : i.loaded), 0);
  const pctAll = total ? Math.min(100, (loaded / total) * 100) : 100;
  const rootName = (id: string) => roots.find((r) => r.id === id)?.name ?? id;
  const summary = active.length
    ? `Uploading ${active.length} ${active.length === 1 ? 'file' : 'files'} · ${Math.floor(pctAll)}%`
    : failed.length
      ? `${failed.length} ${failed.length === 1 ? 'upload' : 'uploads'} failed`
      : `${doneN} ${doneN === 1 ? 'upload' : 'uploads'} complete`;

  return (
    <section
      aria-label="Uploads"
      className="glass fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-3 z-40 w-[min(25rem,calc(100vw-1.5rem))] overflow-hidden !rounded-2xl !bg-raised shadow-2xl lg:bottom-5 lg:right-5"
    >
      <header className="flex items-center gap-2 px-4 py-3">
        {active.length ? (
          <span className="spinner" aria-hidden />
        ) : failed.length ? (
          <CircleX className="size-4 text-danger" aria-hidden />
        ) : (
          <CircleCheck className="size-4 text-ok" aria-hidden />
        )}
        <p className="min-w-0 flex-1 truncate text-sm font-medium" aria-live="polite">
          {summary}
        </p>
        {active.length > 0 && (
          <Button size="sm" variant="ghost" iconOnly icon={<Ban />} onClick={uploads.cancelAll}>
            Cancel all uploads
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          aria-expanded={!collapsed}
          icon={collapsed ? <ChevronUp /> : <ChevronDown />}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? 'Show uploads' : 'Hide uploads'}
        </Button>
        {!active.length && (
          <Button size="sm" variant="ghost" iconOnly icon={<X />} onClick={uploads.clear}>
            Close
          </Button>
        )}
      </header>
      <div className="h-1 bg-surface-2" aria-hidden>
        <div
          className="h-full bg-gradient-to-r from-accent to-accent-2 transition-[width] duration-300"
          style={{ width: `${pctAll}%` }}
        />
      </div>
      {!collapsed && (
        <ul className="max-h-72 divide-y divide-line overflow-y-auto">
          {items.toReversed().map((i) => {
            const p = i.size ? (i.loaded / i.size) * 100 : 100;
            return (
              <li key={i.id} className="flex items-center gap-3 px-4 py-2.5">
                <FileGlyph kind="file" className="size-4" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">{i.name}</p>
                  <p
                    className={cn(
                      'truncate text-[11px]',
                      i.status === 'error' ? 'text-danger' : 'text-subtle',
                    )}
                    title={i.error}
                  >
                    {i.status === 'error'
                      ? i.error
                      : i.status === 'cancelled'
                        ? 'Cancelled'
                        : i.status === 'done'
                          ? `${bytes(i.size)} · ${rootName(i.root)}/${i.dir}`
                          : i.status === 'queued'
                            ? `Waiting · ${bytes(i.size)}`
                            : `${bytes(i.loaded)} of ${bytes(i.size)}`}
                  </p>
                  {i.status === 'uploading' && (
                    <div
                      className="mt-1 h-1 overflow-hidden rounded-full bg-surface-2"
                      role="progressbar"
                      aria-valuenow={Math.floor(p)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={`${i.name} upload progress`}
                    >
                      <div className="h-full bg-accent transition-[width]" style={{ width: `${p}%` }} />
                    </div>
                  )}
                </div>
                {(i.status === 'uploading' || i.status === 'queued') && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<X />}
                    onClick={() => uploads.cancel(i.id)}
                  >
                    Cancel {i.name}
                  </Button>
                )}
                {i.status === 'error' && i.conflict && i.file && (
                  <Button size="sm" onClick={() => uploads.retry(i.id, true)}>
                    Replace
                  </Button>
                )}
                {i.status === 'error' && !i.conflict && i.file && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<RotateCw />}
                    onClick={() => uploads.retry(i.id)}
                  >
                    Retry {i.name}
                  </Button>
                )}
                {i.status === 'done' && (
                  <CircleCheck className="size-4 flex-none text-ok" role="img" aria-label="Uploaded" />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

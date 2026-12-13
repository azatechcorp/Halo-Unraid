import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, type FileEntry, type FileKind } from '@/api';
import { bytes, dateTime } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import { ChevronLeft, ChevronRight, Download, ExternalLink, Pencil, Save } from '@/components/icons';
import { FileGlyph, parentOf, previewable } from './shared';

export interface PreviewItem {
  path: string;
  name: string;
  kind: FileKind;
  size: number | null;
  mtime: string | null;
}

export function Preview({
  item,
  rootId,
  canEdit,
  siblings,
  folder,
  onClose,
  onNavigate,
  onSaved,
}: {
  item: PreviewItem | null;
  rootId: string;
  canEdit: boolean;
  siblings: FileEntry[];
  folder: string;
  onClose: () => void;
  onNavigate: (e: FileEntry) => void;
  onSaved: () => void;
}) {
  const [last, setLast] = useState<PreviewItem | null>(item);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (item) setLast(item);
  }, [item]);

  const cur = item ?? last;
  const files = siblings.filter((s) => s.type === 'file' && previewable(s.kind));
  const inFolder = cur && parentOf(cur.path) === folder;
  const idx = inFolder ? files.findIndex((s) => s.name === cur.name) : -1;
  const step = (delta: number) => {
    if (idx < 0 || files.length < 2) return;
    onNavigate(files[(idx + delta + files.length) % files.length]);
  };
  const url = cur ? api.fileDownloadUrl(rootId, cur.path, true) : '';

  return (
    <Modal
      open={Boolean(item)}
      onClose={onClose}
      size="xl"
      icon={cur ? <FileGlyph kind={cur.kind} /> : undefined}
      title={
        <span className="block truncate" title={cur?.name}>
          {cur?.name}
        </span>
      }
      description={
        cur
          ? [
              cur.size !== null ? bytes(cur.size) : null,
              cur.mtime ? `modified ${dateTime(cur.mtime)}` : null,
              files.length > 1 && idx >= 0 ? `${idx + 1} of ${files.length}` : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : undefined
      }
      footer={
        cur && (
          <>
            {files.length > 1 && idx >= 0 && (
              <div className="flex gap-2 sm:mr-auto">
                <Button
                  className="flex-1 sm:flex-none"
                  icon={<ChevronLeft />}
                  onClick={() => step(-1)}
                >
                  Previous
                </Button>
                <Button className="flex-1 sm:flex-none" onClick={() => step(1)}>
                  Next
                  <ChevronRight aria-hidden className="ml-1 inline-block size-4 align-[-3px]" />
                </Button>
              </div>
            )}
            <a className="btn" href={url} target="_blank" rel="noopener noreferrer">
              <ExternalLink aria-hidden />
              Open in new tab
            </a>
            <a
              className="btn btn-primary"
              href={api.fileDownloadUrl(rootId, cur.path)}
              download={cur.name}
            >
              <Download aria-hidden />
              Download
            </a>
          </>
        )
      }
    >
      {cur && item && (
        <div
          onKeyDown={(e) => {
            if ((e.target as HTMLElement).closest('textarea, input, video, audio')) return;
            if (e.key === 'ArrowRight') step(1);
            if (e.key === 'ArrowLeft') step(-1);
          }}
          tabIndex={-1}
          className="outline-none"
          onTouchStart={(e) => {
            swipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
          }}
          onTouchEnd={(e) => {
            const s = swipe.current;
            swipe.current = null;
            if (!s || cur.kind !== 'image') return;
            const dx = e.changedTouches[0].clientX - s.x;
            const dy = e.changedTouches[0].clientY - s.y;
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
          }}
        >
          <PreviewBody
            key={cur.path}
            item={cur}
            url={url}
            rootId={rootId}
            canEdit={canEdit}
            onSaved={onSaved}
          />
        </div>
      )}
    </Modal>
  );
}

function PreviewBody({
  item,
  url,
  rootId,
  canEdit,
  onSaved,
}: {
  item: PreviewItem;
  url: string;
  rootId: string;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const fallback = (msg: ReactNode) => (
    <div className="flex flex-col items-center gap-3 py-10 text-center">
      <FileGlyph kind={item.kind} className="size-12" />
      <p className="max-w-sm text-sm text-muted">{msg}</p>
    </div>
  );

  if (failed) {
    return fallback(
      'Your browser can’t play or show this file. Download it to open it in another app.',
    );
  }

  switch (item.kind) {
    case 'image':
      return (
        <div className="grid place-items-center rounded-2xl bg-[repeating-conic-gradient(var(--surface-2)_0%_25%,transparent_0%_50%)] bg-[length:20px_20px]">
          <img
            src={url}
            alt={item.name}
            decoding="async"
            className="max-h-[68vh] max-w-full object-contain"
            onError={() => setFailed(true)}
          />
        </div>
      );
    case 'video':
      return (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          className="max-h-[68vh] w-full rounded-2xl bg-black"
          onError={() => setFailed(true)}
        />
      );
    case 'audio':
      return (
        <div className="py-8">
          <audio src={url} controls preload="metadata" className="w-full" onError={() => setFailed(true)} />
        </div>
      );
    case 'pdf':
      return (
        <iframe
          src={url}
          title={item.name}
          referrerPolicy="no-referrer"
          className="h-[68vh] w-full rounded-2xl border border-line bg-white"
        />
      );
    case 'text':
      return <TextPreview item={item} rootId={rootId} canEdit={canEdit} onSaved={onSaved} />;
    case 'archive':
      return fallback('Archives can’t be previewed. Download it to extract.');
    default:
      return item.size !== null && item.size <= 2 * 2 ** 20 ? (
        <TextPreview item={item} rootId={rootId} canEdit={canEdit} onSaved={onSaved} probe />
      ) : (
        fallback('No preview for this kind of file.')
      );
  }
}

function TextPreview({
  item,
  rootId,
  canEdit,
  onSaved,
  probe,
}: {
  item: PreviewItem;
  rootId: string;
  canEdit: boolean;
  onSaved: () => void;
  probe?: boolean;
}) {
  const toast = useToast();
  const [data, setData] = useState<{
    text?: string;
    mtime: string;
    binary?: boolean;
    tooLarge?: boolean;
    size: number;
  } | null>(null);
  const [err, setErr] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setErr('');
    try {
      const d = await api.fileText(rootId, item.path);
      setData(d);
      setDraft(d.text ?? '');
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [rootId, item.path]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const r = await api.fileSaveText(rootId, item.path, draft, data.mtime);
      setData({ ...data, text: draft, mtime: r.mtime, size: new Blob([draft]).size });
      setEditing(false);
      onSaved();
      toast.success('Saved', item.name);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        toast.error(
          'Changed on disk',
          'Someone or something edited this file after you opened it. Copy your changes, reload, and try again.',
        );
      } else {
        toast.error('Couldn’t save', (e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  if (err) {
    return (
      <p role="alert" className="text-sm text-danger">
        {err}
      </p>
    );
  }
  if (!data) return <Skeleton className="h-64" />;
  if (data.binary || data.tooLarge) {
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <FileGlyph kind={probe ? 'file' : 'text'} className="size-12" />
        <p className="max-w-sm text-sm text-muted">
          {data.tooLarge
            ? `This file is ${bytes(data.size)} — too big to show here (limit 2 MB). Download it instead.`
            : 'This is a binary file. Download it to open it in another app.'}
        </p>
      </div>
    );
  }

  const dirty = editing && draft !== data.text;
  return (
    <div>
      {canEdit && (
        <div className="mb-2 flex items-center justify-end gap-2">
          {editing ? (
            <>
              {dirty && <span className="mr-auto text-xs text-warn">Unsaved changes</span>}
              <Button
                size="sm"
                onClick={() => {
                  setEditing(false);
                  setDraft(data.text ?? '');
                }}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon={<Save />}
                loading={busy}
                disabled={!dirty}
                onClick={() => void save()}
              >
                Save
              </Button>
            </>
          ) : (
            <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </div>
      )}
      {editing ? (
        <textarea
          id="file-preview-editor"
          name="fileContent"
          className="input h-[60vh] w-full resize-y font-mono text-[12.5px] leading-relaxed"
          spellCheck={false}
          value={draft}
          aria-label={`Edit ${item.name}`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              if (dirty) void save();
            }
          }}
        />
      ) : (
        <pre
          className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-2xl border border-line bg-surface-2 p-4 font-mono text-[12.5px] leading-relaxed"
          tabIndex={0}
          role="region"
          aria-label={`Contents of ${item.name}`}
        >
          {data.text || <span className="text-subtle">(empty file)</span>}
        </pre>
      )}
    </div>
  );
}

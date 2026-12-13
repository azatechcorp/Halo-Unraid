import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { WorkspaceFileEntry } from '@/api';
import {
  ChevronDown,
  ChevronRight,
  File,
  FileCode,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  Lock,
  Pencil,
  Trash2,
  Upload,
  X,
} from '@/components/icons';
import { cn } from '@/lib/format';

interface WorkspaceFilesProps {
  title?: string;
  files: WorkspaceFileEntry[];
  activePath: string | null;
  dirtyPaths?: Set<string>;
  readOnly?: boolean;
  onSelect: (path: string) => void;
  onCreateFile?: (relPath: string, content?: string) => Promise<void> | void;
  onCreateFolder?: (relPath: string) => Promise<void> | void;
  onRename?: (oldPath: string, newPath: string) => Promise<void> | void;
  onDelete?: (relPath: string) => Promise<void> | void;
}

type PromptMode =
  | { kind: 'file'; value: string }
  | { kind: 'folder'; value: string }
  | { kind: 'rename'; target: string; value: string }
  | null;

function fileIcon(name: string) {
  const lower = name.toLowerCase();
  if (
    lower.endsWith('.yml') ||
    lower.endsWith('.yaml') ||
    lower === 'dockerfile' ||
    lower.endsWith('.dockerfile') ||
    lower.endsWith('.json') ||
    lower.endsWith('.sh') ||
    lower.endsWith('.conf') ||
    lower.startsWith('.env')
  ) {
    return <FileCode className="size-4 flex-none text-accent" aria-hidden />;
  }
  return <File className="size-4 flex-none text-subtle" aria-hidden />;
}

export function WorkspaceFiles({
  title = 'Files',
  files,
  activePath,
  dirtyPaths,
  readOnly = false,
  onSelect,
  onCreateFile,
  onCreateFolder,
  onRename,
  onDelete,
}: WorkspaceFilesProps) {
  const promptId = useId();
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [prompt, setPrompt] = useState<PromptMode>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  // Auto-expand only ancestor folders of the active file (root files leave all folders collapsed)
  useEffect(() => {
    if (!activePath || !activePath.includes('/')) return;
    const parts = activePath.split('/');
    setExpandedDirs((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join('/');
        if (!next.has(ancestor)) {
          next.add(ancestor);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activePath]);

  const visibleEntries = useMemo(() => {
    return files.filter((entry) => {
      const parts = entry.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join('/');
        if (!expandedDirs.has(ancestor)) return false;
      }
      return true;
    });
  }, [files, expandedDirs]);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const submitPrompt = async () => {
    if (!prompt) return;
    const val = prompt.value.trim().replace(/^\/+|\/+$/g, '');
    if (!val) {
      setErr('Enter a name.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      if (prompt.kind === 'file' && onCreateFile) await onCreateFile(val, '');
      else if (prompt.kind === 'folder' && onCreateFolder) await onCreateFolder(val);
      else if (prompt.kind === 'rename' && onRename) await onRename(prompt.target, val);
      setPrompt(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = async (fileList: FileList | null) => {
    if (!fileList || !onCreateFile) return;
    setErr(null);
    for (const file of Array.from(fileList)) {
      if (file.size > 512 * 1024) {
        setErr(`${file.name} exceeds 512 KiB text upload limit.`);
        continue;
      }
      try {
        const text = await file.text();
        await onCreateFile(file.name, text);
      } catch (e) {
        setErr((e as Error).message);
      }
    }
    if (uploadRef.current) uploadRef.current.value = '';
  };

  return (
    <aside
      aria-label="Workspace files"
      className="flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-surface/80"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted">{title}</span>
        {!readOnly && (
          <div className="flex items-center gap-0.5">
            {onCreateFile && (
              <button
                type="button"
                title="New file"
                aria-label="New file"
                className="grid size-7 place-items-center rounded-lg text-subtle transition hover:bg-surface-2 hover:text-ink"
                onClick={() => {
                  setErr(null);
                  setPrompt({ kind: 'file', value: '' });
                }}
              >
                <FilePlus className="size-3.5" aria-hidden />
              </button>
            )}
            {onCreateFolder && (
              <button
                type="button"
                title="New folder"
                aria-label="New folder"
                className="grid size-7 place-items-center rounded-lg text-subtle transition hover:bg-surface-2 hover:text-ink"
                onClick={() => {
                  setErr(null);
                  setPrompt({ kind: 'folder', value: '' });
                }}
              >
                <FolderPlus className="size-3.5" aria-hidden />
              </button>
            )}
            {onCreateFile && (
              <>
                <button
                  type="button"
                  title="Upload text file"
                  aria-label="Upload file"
                  className="grid size-7 place-items-center rounded-lg text-subtle transition hover:bg-surface-2 hover:text-ink"
                  onClick={() => uploadRef.current?.click()}
                >
                  <Upload className="size-3.5" aria-hidden />
                </button>
                <input
                  ref={uploadRef}
                  id={`${promptId}-upload`}
                  name="upload"
                  type="file"
                  hidden
                  multiple
                  onChange={(e) => void handleUpload(e.target.files)}
                />
              </>
            )}
          </div>
        )}
      </div>

      {prompt && (
        <form
          className="border-b border-line bg-raised/90 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submitPrompt();
          }}
        >
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-muted">
            <label htmlFor={promptId}>
              {prompt.kind === 'file'
                ? 'New file path'
                : prompt.kind === 'folder'
                  ? 'New folder path'
                  : `Rename ${prompt.target}`}
            </label>
            <button
              type="button"
              className="grid size-6 place-items-center rounded-md text-subtle hover:bg-surface-2 hover:text-ink"
              onClick={() => {
                setPrompt(null);
                setErr(null);
              }}
              aria-label="Cancel"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              id={promptId}
              name="workspacePath"
              className="input !min-h-8 !px-2.5 !py-1 font-mono !text-xs flex-1"
              value={prompt.value}
              autoFocus
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={
                prompt.kind === 'folder' ? 'config' : prompt.kind === 'file' ? '.env or nginx.conf' : ''
              }
              onChange={(e) => setPrompt({ ...prompt, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setPrompt(null);
                  setErr(null);
                }
              }}
            />
            <button
              type="submit"
              disabled={busy || !prompt.value.trim()}
              className="btn btn-primary btn-sm !min-h-8 !px-2.5 text-xs"
            >
              OK
            </button>
          </div>
        </form>
      )}

      {err && (
        <p className="border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-xs text-danger" role="alert">
          {err}
        </p>
      )}

      <div className="flex-1 overflow-y-auto p-1.5">
        {visibleEntries.length === 0 ? (
          <p className="px-2.5 py-4 text-center text-xs text-subtle">No files yet.</p>
        ) : (
          <ul className="space-y-0.5" aria-label={title}>
            {visibleEntries.map((entry) => {
              const depth = entry.path.split('/').length - 1;
              const isActive = entry.type === 'file' && entry.path === activePath;
              const isDirty = dirtyPaths?.has(entry.path);
              const isCollapsed = !expandedDirs.has(entry.path);
              return (
                <li
                  key={entry.path}
                  className="group relative flex items-center"
                >
                  <button
                    type="button"
                    aria-expanded={entry.type === 'dir' ? !isCollapsed : undefined}
                    aria-current={isActive ? 'page' : undefined}
                    style={{ paddingLeft: `${0.5 + depth * 0.85}rem` }}
                    onClick={() =>
                      entry.type === 'dir' ? toggleDir(entry.path) : onSelect(entry.path)
                    }
                    className={cn(
                      'flex min-w-0 flex-1 items-center gap-2 rounded-xl py-1.5 pr-2 text-left text-xs transition',
                      isActive
                        ? 'bg-accent/15 font-medium text-ink ring-1 ring-accent/30'
                        : 'text-muted hover:bg-surface-2 hover:text-ink',
                    )}
                  >
                    {entry.type === 'dir' ? (
                      <>
                        {isCollapsed ? (
                          <ChevronRight className="size-3.5 flex-none text-subtle" aria-hidden />
                        ) : (
                          <ChevronDown className="size-3.5 flex-none text-subtle" aria-hidden />
                        )}
                        {isCollapsed ? (
                          <Folder className="size-4 flex-none text-accent/80" aria-hidden />
                        ) : (
                          <FolderOpen className="size-4 flex-none text-accent" aria-hidden />
                        )}
                      </>
                    ) : (
                      fileIcon(entry.name)
                    )}
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
                      {entry.name}
                    </span>
                    {isDirty && (
                      <>
                        <span
                          className="size-1.5 flex-none rounded-full bg-warn"
                          title="Unsaved changes"
                          aria-hidden
                        />
                        <span className="sr-only"> (unsaved changes)</span>
                      </>
                    )}
                    {entry.locked && (
                      <Lock
                        role="img"
                        className="size-3 flex-none text-subtle"
                        aria-label="Primary compose file"
                      />
                    )}
                  </button>

                  {!readOnly && !entry.locked && (onRename || onDelete) && (
                    <div className="flex flex-none items-center gap-0.5 pr-1 opacity-0 transition group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                      {onRename && (
                        <button
                          type="button"
                          title={`Rename ${entry.name}`}
                          aria-label={`Rename ${entry.name}`}
                          className="grid size-6 place-items-center rounded-md text-subtle hover:bg-surface-2 hover:text-ink"
                          onClick={(e) => {
                            e.stopPropagation();
                            setErr(null);
                            setPrompt({ kind: 'rename', target: entry.path, value: entry.path });
                          }}
                        >
                          <Pencil className="size-3" aria-hidden />
                        </button>
                      )}
                      {onDelete && (
                        <button
                          type="button"
                          title={`Delete ${entry.name}`}
                          aria-label={`Delete ${entry.name}`}
                          className="grid size-6 place-items-center rounded-md text-subtle hover:bg-danger/15 hover:text-danger"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDelete(entry.path);
                          }}
                        >
                          <Trash2 className="size-3" aria-hidden />
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}

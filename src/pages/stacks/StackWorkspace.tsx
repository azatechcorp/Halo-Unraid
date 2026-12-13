import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  api,
  type Stack,
  type StackDetail,
  type StackJob,
  type WorkspaceFileEntry,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { ago, cn } from '@/lib/format';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { CodeEditor } from '@/components/ui/CodeEditor';
import { WorkspaceFiles } from '@/components/ui/WorkspaceFiles';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { ErrorState } from '@/components/ui/State';
import {
  detectLanguage,
  lintComposeYaml,
  lintDockerfile,
} from '@/lib/composeLint';
import {
  Boxes,
  ChevronDown,
  ChevronLeft,
  Download,
  Eye,
  EyeOff,
  FileCode,
  FolderSync,
  GitBranch,
  Info,
  Play,
  Plus,
  RotateCw,
  Save,
  Square,
  Store,
  Terminal,
  Trash2,
  X,
} from '@/components/icons';

type StackActionKind = 'up' | 'down' | 'restart' | 'pull' | 'sync' | 'start' | 'stop';

const ACTION_VERB: Record<StackActionKind, [string, string]> = {
  up: ['Bringing up', 'up'],
  down: ['Taking down', 'down'],
  restart: ['Restarting', 'restarted'],
  pull: ['Pulling images', 'pulled'],
  sync: ['Syncing', 'synced'],
  start: ['Starting', 'started'],
  stop: ['Stopping', 'stopped'],
};

const STARTER_COMPOSE = `services:
  nginx:
    image: nginx:alpine
    container_name: nginx_service
    ports:
      - "\${NGINX_HOST_PORT:-8080}:80"
    volumes:
      - nginx_data:/usr/share/nginx/html
    restart: unless-stopped

volumes:
  nginx_data:
    driver: local
`;

const STARTER_ENV = `NGINX_HOST_PORT=8080\n`;

interface StackWorkspaceProps {
  mode: 'create' | 'edit';
  stackId?: string | null;
  operator: boolean;
  admin: boolean;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onBrowseStore: () => void;
  onDelete?: (s: Stack) => Promise<void>;
}

export function StackWorkspace({
  mode,
  stackId,
  operator,
  admin,
  onBack,
  onChanged,
  onBrowseStore,
  onDelete,
}: StackWorkspaceProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const popoverId = useId();
  const splitTriggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  // Create-mode state
  const [sourceKind, setSourceKind] = useState<'compose' | 'git'>('compose');
  const [stackName, setStackName] = useState('');
  const [deployOnCreate, setDeployOnCreate] = useState(true);
  const [git, setGit] = useState({ url: '', branch: '', path: '' });

  // Workspace UI state
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const [infoOpen, setInfoOpen] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [showEnv, setShowEnv] = useState(mode === 'create');
  const [busy, setBusy] = useState<string | null>(null);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const unmountAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    unmountAbortRef.current = ac;
    return () => ac.abort();
  }, []);

  useEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const onToggle = (ev: Event) => {
      setPopoverOpen((ev as Event & { newState?: string }).newState === 'open');
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, [mode]);

  // Files & tabbed editor buffers
  const [composeFile, setComposeFile] = useState('compose.yaml');
  const [fileEntries, setFileEntries] = useState<WorkspaceFileEntry[]>(() =>
    mode === 'create'
      ? [
          { path: 'compose.yaml', name: 'compose.yaml', type: 'file', size: STARTER_COMPOSE.length, locked: true },
          { path: '.env', name: '.env', type: 'file', size: STARTER_ENV.length, locked: false },
        ]
      : [],
  );
  const [buffers, setBuffers] = useState<Record<string, string>>((): Record<string, string> =>
    mode === 'create' ? { 'compose.yaml': STARTER_COMPOSE, '.env': STARTER_ENV } : {},
  );
  const [savedBuffers, setSavedBuffers] = useState<Record<string, string>>((): Record<string, string> =>
    mode === 'create' ? { 'compose.yaml': STARTER_COMPOSE, '.env': STARTER_ENV } : {},
  );
  const [openTabs, setOpenTabs] = useState<string[]>(() => (mode === 'create' ? ['compose.yaml'] : []));
  const [activeFile, setActiveFile] = useState<string | null>(() => (mode === 'create' ? 'compose.yaml' : null));
  const [loadingFile, setLoadingFile] = useState(false);

  // Edit-mode server data
  const stacksRes = useResource('stacks', api.stacks, { interval: 8000, enabled: mode === 'edit' });
  const info = mode === 'edit' && stackId ? (stacksRes.data?.find((s) => s.id === stackId) ?? null) : null;
  const detail = useResource<StackDetail>(
    mode === 'edit' && stackId ? `stack:${stackId}` : 'stack:none',
    () => api.stack(stackId!),
    { enabled: mode === 'edit' && Boolean(stackId) },
  );

  // Action job output drawer
  const [job, setJob] = useState<{
    id: string;
    action: string;
    output: string[];
    state: StackJob['state'];
    error: string | null;
  } | null>(null);
  const outRef = useRef<HTMLPreElement>(null);

  const isExternal = mode === 'edit' && info?.source.type === 'external';
  const isGit = mode === 'edit' && info?.source.type === 'git';
  const canEdit = mode === 'create' ? admin : admin && !info?.readOnly && !isExternal;

  // Load workspace files in edit mode
  const refreshFiles = useCallback(async () => {
    if (mode !== 'edit' || !stackId) return;
    if (isExternal) {
      const cf = detail.data?.composeFile || 'docker-compose.yml';
      setComposeFile(cf);
      const list: WorkspaceFileEntry[] = [];
      if (detail.data?.compose) {
        list.push({ path: cf, name: cf, type: 'file', size: detail.data.compose.length, locked: true });
      }
      if (detail.data?.env !== undefined) {
        list.push({ path: '.env', name: '.env', type: 'file', size: detail.data.env.length, locked: false });
      }
      setFileEntries(list);
      const nextBufs: Record<string, string> = {};
      if (detail.data?.compose) nextBufs[cf] = detail.data.compose;
      if (detail.data?.env !== undefined) nextBufs['.env'] = detail.data.env;
      setBuffers(nextBufs);
      setSavedBuffers(nextBufs);
      const initial = list[0]?.path ?? null;
      setOpenTabs(initial ? [initial] : []);
      setActiveFile(initial);
      return;
    }
    try {
      const res = await api.stackFiles(stackId);
      setComposeFile(res.composeFile);
      setFileEntries(res.files);
      const primary =
        res.files.find((f) => f.locked)?.path ??
        res.files.find((f) => f.type === 'file')?.path ??
        null;
      if (primary) {
        const loaded = await api.stackReadFile(stackId, primary);
        setBuffers((prev) => ({ ...prev, [primary]: loaded.content }));
        setSavedBuffers((prev) => ({ ...prev, [primary]: loaded.content }));
        setOpenTabs((prev) => (prev.length ? prev : [primary]));
        setActiveFile((prev) => prev ?? primary);
      }
    } catch {
      // Fallback to detail payload if stackFiles fails
      if (detail.data) {
        const cf = detail.data.composeFile || 'docker-compose.yml';
        setComposeFile(cf);
        const list: WorkspaceFileEntry[] = [
          { path: cf, name: cf, type: 'file', size: detail.data.compose.length, locked: true },
        ];
        const nextBufs: Record<string, string> = { [cf]: detail.data.compose };
        if (detail.data.env !== undefined) {
          list.push({ path: '.env', name: '.env', type: 'file', size: detail.data.env.length, locked: false });
          nextBufs['.env'] = detail.data.env;
        }
        setFileEntries(list);
        setBuffers(nextBufs);
        setSavedBuffers(nextBufs);
        setOpenTabs([cf]);
        setActiveFile(cf);
      }
    }
  }, [mode, stackId, isExternal, detail.data]);

  useEffect(() => {
    if (mode === 'edit' && detail.data) {
      void refreshFiles();
    }
  }, [mode, stackId, detail.data?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (outRef.current) outRef.current.scrollTop = outRef.current.scrollHeight;
  }, [job?.output.length]);

  // Fallback viewport positioning when CSS Anchor Positioning isn't supported
  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop) return;
    const onToggle = (ev: Event) => {
      const te = ev as ToggleEvent;
      if (te.newState !== 'open') return;
      if (typeof CSS !== 'undefined' && CSS.supports('position-area: block-end')) return;
      const trg = splitTriggerRef.current;
      if (!trg) return;
      const r = trg.getBoundingClientRect();
      pop.style.position = 'fixed';
      pop.style.margin = '0';
      pop.style.inset = 'auto';
      pop.style.top = `${Math.min(window.innerHeight - 160, r.bottom + 6)}px`;
      pop.style.right = `${Math.max(12, window.innerWidth - r.right)}px`;
    };
    pop.addEventListener('toggle', onToggle);
    return () => pop.removeEventListener('toggle', onToggle);
  }, []);

  const dirtyPaths = useMemo(() => {
    const set = new Set<string>();
    for (const [k, v] of Object.entries(buffers)) {
      if (mode === 'edit' && savedBuffers[k] !== v) set.add(k);
    }
    return set;
  }, [buffers, savedBuffers, mode]);

  const activeContent = activeFile ? (buffers[activeFile] ?? '') : '';
  const activeLang = activeFile ? detectLanguage(activeFile) : 'yaml';
  const activeDiagnostics = useMemo(() => {
    if (!activeFile) return [];
    if (activeFile === composeFile || activeLang === 'yaml') {
      return lintComposeYaml(activeContent);
    }
    if (activeLang === 'dockerfile') {
      return lintDockerfile(activeContent);
    }
    return [];
  }, [activeFile, composeFile, activeLang, activeContent]);

  const isEnvFile = Boolean(activeFile && (activeFile === '.env' || activeFile.endsWith('/.env')));

  const openFile = async (relPath: string) => {
    setActiveFile(relPath);
    setOpenTabs((prev) => (prev.includes(relPath) ? prev : [...prev, relPath]));
    if (buffers[relPath] !== undefined) return;
    if (mode === 'edit' && stackId && !isExternal) {
      setLoadingFile(true);
      try {
        const res = await api.stackReadFile(stackId, relPath);
        setBuffers((prev) => ({ ...prev, [relPath]: res.content }));
        setSavedBuffers((prev) => ({ ...prev, [relPath]: res.content }));
      } catch (e) {
        toast.error(`Couldn’t open ${relPath}`, (e as Error).message);
      } finally {
        setLoadingFile(false);
      }
    }
  };

  const closeTab = (relPath: string) => {
    setOpenTabs((prev) => {
      const next = prev.filter((p) => p !== relPath);
      if (activeFile === relPath) setActiveFile(next[next.length - 1] ?? null);
      return next;
    });
  };

  const handleCreateFile = async (relPath: string, content = '') => {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    if (mode === 'create') {
      if (!fileEntries.some((f) => f.path === clean)) {
        const name = clean.split('/').pop() ?? clean;
        // Also ensure parent dir entries exist in local create state
        const segs = clean.split('/');
        const extraDirs: WorkspaceFileEntry[] = [];
        for (let i = 1; i < segs.length; i++) {
          const dirPath = segs.slice(0, i).join('/');
          if (!fileEntries.some((f) => f.path === dirPath)) {
            extraDirs.push({ path: dirPath, name: segs[i - 1], type: 'dir', size: 0, locked: false });
          }
        }
        setFileEntries((prev) => [
          ...prev,
          ...extraDirs,
          { path: clean, name, type: 'file', size: content.length, locked: false },
        ]);
      }
      setBuffers((prev) => ({ ...prev, [clean]: content }));
      setOpenTabs((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
      setActiveFile(clean);
      return;
    }
    if (!stackId) return;
    await api.stackWriteFile(stackId, clean, content);
    setBuffers((prev) => ({ ...prev, [clean]: content }));
    setSavedBuffers((prev) => ({ ...prev, [clean]: content }));
    setOpenTabs((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setActiveFile(clean);
    await refreshFiles();
    toast.success(`Created ${clean}`);
  };

  const handleCreateFolder = async (relPath: string) => {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    if (mode === 'create') {
      if (!fileEntries.some((f) => f.path === clean)) {
        const name = clean.split('/').pop() ?? clean;
        setFileEntries((prev) => [...prev, { path: clean, name, type: 'dir', size: 0, locked: false }]);
      }
      return;
    }
    if (!stackId) return;
    await api.stackMkdir(stackId, clean);
    await refreshFiles();
    toast.success(`Created folder ${clean}`);
  };

  const handleRename = async (oldPath: string, newPath: string) => {
    const clean = newPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean || clean === oldPath) return;
    if (mode === 'create') {
      setFileEntries((prev) =>
        prev.map((f) =>
          f.path === oldPath
            ? { ...f, path: clean, name: clean.split('/').pop() ?? clean }
            : f.path.startsWith(`${oldPath}/`)
              ? { ...f, path: `${clean}${f.path.slice(oldPath.length)}` }
              : f,
        ),
      );
      setBuffers((prev) => {
        const next = { ...prev };
        if (Object.hasOwn(next, oldPath)) {
          next[clean] = next[oldPath];
          delete next[oldPath];
        }
        return next;
      });
      setOpenTabs((prev) => prev.map((p) => (p === oldPath ? clean : p)));
      if (activeFile === oldPath) setActiveFile(clean);
      return;
    }
    if (!stackId) return;
    await api.stackRenameFile(stackId, oldPath, clean);
    setBuffers((prev) => {
      const next = { ...prev };
      if (Object.hasOwn(next, oldPath)) {
        next[clean] = next[oldPath];
        delete next[oldPath];
      }
      return next;
    });
    setSavedBuffers((prev) => {
      const next = { ...prev };
      if (Object.hasOwn(next, oldPath)) {
        next[clean] = next[oldPath];
        delete next[oldPath];
      }
      return next;
    });
    setOpenTabs((prev) => prev.map((p) => (p === oldPath ? clean : p)));
    if (activeFile === oldPath) setActiveFile(clean);
    await refreshFiles();
    toast.success(`Renamed to ${clean}`);
  };

  const handleDeleteFile = async (relPath: string) => {
    const ok = await confirm({
      title: `Delete ${relPath}?`,
      body: 'This removes the file from the stack workspace.',
      confirmText: 'Delete',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    if (mode === 'create') {
      setFileEntries((prev) => prev.filter((f) => f.path !== relPath && !f.path.startsWith(`${relPath}/`)));
      setBuffers((prev) => {
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
      closeTab(relPath);
      return;
    }
    if (!stackId) return;
    try {
      await api.stackDeleteFile(stackId, relPath);
      closeTab(relPath);
      await refreshFiles();
      toast.success(`Deleted ${relPath}`);
    } catch (e) {
      toast.error(`Couldn’t delete ${relPath}`, (e as Error).message);
    }
  };

  const handleBack = async () => {
    if (mode === 'edit' && dirtyPaths.size > 0) {
      const ok = await confirm({
        title: 'Discard unsaved changes?',
        body: `You have unsaved edits in ${[...dirtyPaths].join(', ')}.`,
        confirmText: 'Discard',
        tone: 'danger',
      });
      if (!ok) return;
    }
    onBack();
  };

  // Deploy helper
  const deployStack = async (id: string) => {
    const { job: jid } = await api.stackAction(id, 'up');
    const tid = toast({
      title: `Bringing ${id} up…`,
      body: 'docker compose up -d',
      tone: 'info',
      duration: 0,
    });
    const signal = unmountAbortRef.current?.signal;
    try {
      await api.waitStackJob(
        jid,
        (j) =>
          toast.update(tid, {
            title: `Bringing ${id} up…`,
            body: j.output[j.output.length - 1] ?? 'Working',
            tone: 'info',
            duration: 0,
          }),
        { signal },
      );
      if (signal?.aborted) return;
      toast.update(tid, {
        title: `${id} is up`,
        body: 'Containers are starting.',
        tone: 'success',
        duration: 5000,
      });
    } catch (e) {
      if (signal?.aborted) return;
      toast.update(tid, {
        title: `${id} failed to start`,
        body: (e as Error).message,
        tone: 'error',
        duration: 10_000,
      });
    }
  };

  const submitCreate = async (shouldDeploy = deployOnCreate) => {
    setSubmitErr(null);
    const cleanName = stackName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (!cleanName) {
      setSubmitErr('Enter a stack name (lowercase letters, numbers, dashes, underscores).');
      return;
    }
    setBusy('create');
    try {
      if (sourceKind === 'compose') {
        const composeText = buffers[composeFile] ?? '';
        const envText = buffers['.env'];
        const extraFiles = fileEntries
          .filter((f) => f.type === 'file' && f.path !== composeFile && f.path !== '.env')
          .map((f) => ({ path: f.path, content: buffers[f.path] ?? '' }));

        const r = await api.stackCreate({
          name: cleanName,
          compose: composeText,
          composeFile: composeFile === 'compose.yaml' ? 'compose.yaml' : 'docker-compose.yml',
          env: envText !== undefined && envText.trim() ? envText : undefined,
          files: extraFiles.length ? extraFiles : undefined,
        });
        if (!r.id) throw new Error('Unexpected server response');
        if (shouldDeploy) await deployStack(r.id);
        else toast.success('Stack created', 'Open the stack and press Up when you’re ready.');
        await onChanged();
        onBack();
      } else {
        const r = await api.stackCreate({
          name: cleanName,
          git: {
            url: git.url.trim(),
            branch: git.branch.trim() || undefined,
            path: git.path.trim() || undefined,
          },
        });
        if (!r.job) throw new Error('Unexpected server response');
        const tid = toast({
          title: 'Cloning repository…',
          body: git.url,
          tone: 'info',
          duration: 0,
        });
        const j = await api.waitStackJob(
          r.job,
          (next) =>
            toast.update(tid, {
              title: 'Cloning repository…',
              body: next.output[next.output.length - 1] ?? git.url,
              tone: 'info',
              duration: 0,
            }),
          { signal: unmountAbortRef.current?.signal },
        );
        toast.update(tid, { title: 'Repository cloned', tone: 'success', duration: 3000 });
        if (shouldDeploy && j.result?.id) await deployStack(j.result.id);
        await onChanged();
        onBack();
      }
    } catch (e) {
      setSubmitErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveAllDirty = async () => {
    if (mode !== 'edit' || !stackId || !canEdit || dirtyPaths.size === 0) return;
    setBusy('save');
    try {
      for (const path of dirtyPaths) {
        await api.stackWriteFile(stackId, path, buffers[path] ?? '');
      }
      setSavedBuffers((prev) => {
        const next = { ...prev };
        for (const path of dirtyPaths) next[path] = buffers[path] ?? '';
        return next;
      });
      toast.success('Saved', `Updated ${dirtyPaths.size} ${dirtyPaths.size === 1 ? 'file' : 'files'}`);
      await Promise.all([detail.refresh(), stacksRes.refresh(), onChanged()]);
    } catch (e) {
      toast.error('Save failed', (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runAction = async (action: StackActionKind) => {
    if (!stackId) return;
    if (dirtyPaths.size > 0 && canEdit && (action === 'up' || action === 'restart')) {
      await saveAllDirty();
    }
    setBusy(action);
    setJob({ id: '', action, output: [], state: 'running', error: null });
    const [verb, done] = ACTION_VERB[action];
    const tid = toast({
      title: `${verb} ${info?.name ?? stackId}…`,
      body: 'Started',
      tone: 'info',
      duration: 0,
    });
    const signal = unmountAbortRef.current?.signal;
    const deadline = Date.now() + 15 * 60_000;
    try {
      const { job: jid } = await api.stackAction(stackId, action);
      for (;;) {
        if (signal?.aborted) return;
        if (Date.now() > deadline) throw new Error('Timed out waiting for stack operation');
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1100);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
        if (signal?.aborted) return;
        const j = await api.stackJob(jid);
        if (signal?.aborted) return;
        const lastLine = j.output[j.output.length - 1] ?? '';
        setJob({ id: jid, action, output: j.output, state: j.state, error: j.error });
        if (j.state === 'running') {
          toast.update(tid, {
            title: `${verb} ${info?.name ?? stackId}…`,
            body: lastLine || 'Working',
            tone: 'info',
            duration: 0,
          });
          continue;
        }
        if (j.state === 'failed') {
          toast.update(tid, {
            title: `${action} of ${info?.name ?? stackId} failed`,
            body: j.error ?? 'See the output below.',
            tone: 'error',
            duration: 10_000,
          });
        } else {
          toast.update(tid, {
            title: `${info?.name ?? stackId} ${done}`,
            tone: 'success',
            duration: 4000,
          });
        }
        break;
      }
      if (!signal?.aborted) {
        await Promise.all([stacksRes.refresh(), detail.refresh(), onChanged()]);
      }
    } catch (e) {
      if (signal?.aborted) return;
      toast.update(tid, {
        title: `${action} failed`,
        body: (e as Error).message,
        tone: 'error',
        duration: 8000,
      });
      setJob(null);
    } finally {
      if (!signal?.aborted) setBusy(null);
    }
  };

  const hideSplitPopover = () => {
    try {
      (popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null)?.hidePopover?.();
    } catch {
      // Popover already closed
    }
  };

  if (mode === 'edit' && detail.error && !detail.data) {
    return (
      <div className="space-y-4">
        <Button size="sm" variant="ghost" icon={<ChevronLeft />} onClick={onBack}>
          Back to stacks
        </Button>
        <ErrorState error={detail.error} onRetry={detail.refresh} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Arcane-style top workspace header bar */}
      <div className="glass flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <Button size="sm" variant="ghost" icon={<ChevronLeft />} onClick={() => void handleBack()}>
            Back
          </Button>
          <span className="h-5 w-px bg-line" aria-hidden />

          <div className="flex min-w-0 items-center gap-2">
            <span
              className="grid size-8 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent"
              aria-hidden
            >
              {sourceKind === 'git' || isGit ? <GitBranch className="size-4" /> : <Boxes className="size-4" />}
            </span>
            <span className="hidden sm:inline font-mono text-xs text-subtle">stacks /</span>
            {mode === 'create' ? (
              <>
                <h1 className="sr-only">Create stack</h1>
                <input
                  id="new-stack-name"
                  name="stackName"
                  aria-label="Stack name"
                  className="input !min-h-8 w-48 sm:w-56 !px-2.5 !py-1 font-mono text-sm"
                  value={stackName}
                  autoFocus
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="my-new-project"
                  onChange={(e) => {
                    setStackName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-'));
                    if (submitErr) setSubmitErr(null);
                  }}
                />
              </>
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate font-mono text-base font-semibold tracking-tight">
                  {info?.name ?? stackId}
                </h1>
                {isGit && <Badge tone="info">git</Badge>}
                {isExternal && <Badge>external</Badge>}
              </div>
            )}
            <button
              type="button"
              onClick={() => setInfoOpen((v) => !v)}
              aria-expanded={infoOpen}
              aria-label="Stack details"
              title="Stack details"
              className="grid size-7 place-items-center rounded-lg text-subtle transition hover:bg-surface-2 hover:text-ink"
            >
              <Info className="size-3.5" aria-hidden />
            </button>
          </div>

          {mode === 'create' && (
            <div className="ml-1">
              <Segmented
                label="Stack source"
                value={sourceKind}
                onChange={(v) => {
                  setSourceKind(v);
                  setSubmitErr(null);
                }}
                options={[
                  { value: 'compose', label: 'Compose' },
                  { value: 'git', label: 'Git repo' },
                ]}
              />
            </div>
          )}
        </div>

        {/* Right side: Workspace toggle + primary / split actions */}
        <div className="flex flex-wrap items-center gap-2.5">
          {(mode === 'edit' || sourceKind === 'compose') && (
            <div className="flex items-center gap-2 rounded-xl border border-line bg-surface-2/60 px-3 py-1.5">
              <span className="text-xs font-medium text-muted">Workspace</span>
              <button
                type="button"
                role="switch"
                aria-checked={workspaceOpen}
                aria-label="Toggle workspace file explorer"
                className="switch"
                onClick={() => setWorkspaceOpen((v) => !v)}
              />
            </div>
          )}

          {mode === 'create' ? (
            <div className="relative inline-flex items-stretch">
              <Button
                variant="primary"
                size="sm"
                icon={<Plus />}
                loading={busy === 'create'}
                disabled={
                  Boolean(busy) ||
                  !stackName.trim() ||
                  (sourceKind === 'compose' && !(buffers[composeFile] ?? '').trim()) ||
                  (sourceKind === 'git' && !git.url.trim())
                }
                className="rounded-r-none border-r border-on-accent/20"
                onClick={() => void submitCreate(deployOnCreate)}
              >
                {sourceKind === 'git'
                  ? 'Clone & create'
                  : deployOnCreate
                    ? 'Create Project'
                    : 'Create Stack'}
              </Button>
              <button
                ref={splitTriggerRef}
                type="button"
                aria-label="More create options"
                aria-expanded={popoverOpen}
                aria-haspopup="menu"
                aria-controls={popoverId}
                popoverTarget={popoverId}
                className="btn btn-primary btn-sm rounded-l-none !px-2"
              >
                <ChevronDown className="size-4" aria-hidden />
              </button>
              <div
                ref={popoverRef}
                id={popoverId}
                popover="auto"
                className="halo-action-popover"
              >
                <div className="space-y-0.5 text-sm">
                  <button
                    type="button"
                    className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition hover:bg-surface-2"
                    onClick={() => {
                      setDeployOnCreate(true);
                      hideSplitPopover();
                    }}
                  >
                    <span>Create &amp; start (up -d)</span>
                    {deployOnCreate && <Badge tone="accent">Default</Badge>}
                  </button>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition hover:bg-surface-2"
                    onClick={() => {
                      setDeployOnCreate(false);
                      hideSplitPopover();
                    }}
                  >
                    <span>Create without starting</span>
                    {!deployOnCreate && <Badge tone="accent">Default</Badge>}
                  </button>
                  <hr className="my-1 border-line" aria-hidden />
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-muted transition hover:bg-surface-2 hover:text-ink"
                    onClick={() => {
                      setBuffers((prev) => ({ ...prev, [composeFile]: STARTER_COMPOSE }));
                      hideSplitPopover();
                    }}
                  >
                    <FileCode className="size-4 text-accent" aria-hidden />
                    <span>Load Nginx starter</span>
                  </button>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-muted transition hover:bg-surface-2 hover:text-ink"
                    onClick={() => {
                      hideSplitPopover();
                      onBrowseStore();
                    }}
                  >
                    <Store className="size-4 text-accent" aria-hidden />
                    <span>Browse Unraid Appstore</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {canEdit && dirtyPaths.size > 0 && (
                <Button
                  size="sm"
                  icon={<Save />}
                  loading={busy === 'save'}
                  onClick={() => void saveAllDirty()}
                >
                  Save ({dirtyPaths.size})
                </Button>
              )}
              {operator && info && isExternal && (
                <>
                  <Button
                    size="sm"
                    icon={<Square />}
                    loading={busy === 'stop'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('stop')}
                  >
                    Stop
                  </Button>
                  <Button
                    size="sm"
                    icon={<RotateCw />}
                    loading={busy === 'restart'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('restart')}
                  >
                    Restart
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Play />}
                    loading={busy === 'start'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('start')}
                  >
                    Start
                  </Button>
                </>
              )}
              {operator && info && !isExternal && (
                <>
                  {isGit && (
                    <Button
                      size="sm"
                      icon={<FolderSync />}
                      loading={busy === 'sync'}
                      disabled={Boolean(busy)}
                      onClick={() => void runAction('sync')}
                    >
                      Sync &amp; up
                    </Button>
                  )}
                  <Button
                    size="sm"
                    icon={<Download />}
                    loading={busy === 'pull'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('pull')}
                  >
                    Pull
                  </Button>
                  <Button
                    size="sm"
                    icon={<Square />}
                    loading={busy === 'down'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('down')}
                  >
                    Down
                  </Button>
                  <Button
                    size="sm"
                    icon={<RotateCw />}
                    loading={busy === 'restart'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('restart')}
                  >
                    Restart
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Play />}
                    loading={busy === 'up'}
                    disabled={Boolean(busy)}
                    onClick={() => void runAction('up')}
                  >
                    Up
                  </Button>
                </>
              )}
              {admin && info && !isExternal && onDelete && (
                <Button
                  size="sm"
                  variant="danger"
                  iconOnly
                  icon={<Trash2 />}
                  onClick={() => void onDelete(info)}
                >
                  Delete {info.name}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Expandable info strip */}
      {infoOpen && (
        <div className="rounded-2xl border border-line bg-surface/80 px-4 py-3 text-xs text-muted">
          {mode === 'create' ? (
            <p>
              Managed stacks are saved under <code className="font-mono text-ink">/config/stacks/&lt;name&gt;/</code>.
              Add supporting files like <code className="font-mono text-ink">.env</code>,{' '}
              <code className="font-mono text-ink">nginx.conf</code>, or sub-configs in the Files sidebar — they are created atomically alongside your compose file.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5">
              <span>
                Source:{' '}
                <strong className="text-ink">
                  {info?.source.type === 'git'
                    ? `${info.source.url}${info.source.branch ? ` @ ${info.source.branch}` : ''}`
                    : info?.source.type === 'external'
                      ? info.source.path || 'External compose project'
                      : `/config/stacks/${stackId}`}
                </strong>
              </span>
              {info?.templateName && (
                <span>
                  Template: <strong className="text-ink">{info.templateName}</strong>
                </span>
              )}
              {info?.updatedAt && (
                <span>
                  Updated: <strong className="text-ink">{ago(info.updatedAt)}</strong>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Linked containers strip + alerts in Edit mode */}
      {mode === 'edit' && info && info.containers.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-subtle">Containers:</span>
          {info.containers.map((c) => (
            <a
              key={c.id}
              href={`#/docker?q=${encodeURIComponent(c.name)}`}
              className="rounded-full transition hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <StatusBadge status={c.state} label={c.name} />
            </a>
          ))}
        </div>
      )}

      {submitErr && (
        <p
          className="rounded-xl border border-danger/30 bg-danger/10 px-4 py-2.5 text-sm text-danger"
          role="alert"
        >
          {submitErr}
        </p>
      )}

      {mode === 'edit' && info?.lastAction?.state === 'failed' && (
        <p
          className="rounded-xl border border-danger/30 bg-danger/5 px-4 py-2.5 text-sm text-muted"
          role="alert"
        >
          Last {info.lastAction.action} failed {ago(info.lastAction.at)}: {info.lastAction.error}
        </p>
      )}

      {isExternal && (
        <p className="rounded-xl border border-info/30 bg-info/5 px-4 py-2.5 text-sm text-muted">
          Detected automatically from Docker Compose container labels (created outside Halo).
          Control is limited to starting, stopping, and restarting its containers.
        </p>
      )}
      {isGit && (
        <p className="rounded-xl border border-info/30 bg-info/5 px-4 py-2.5 text-sm text-muted">
          This stack is synced from git — edit files in the repository and press{' '}
          <strong>Sync &amp; up</strong> to apply changes.
        </p>
      )}

      {/* Main workspace body: Git form OR IDE split (Files sidebar + CodeEditor) */}
      {mode === 'create' && sourceKind === 'git' ? (
        <div className="glass card-pad mx-auto max-w-2xl space-y-4">
          <Field
            label="Repository URL"
            hint="https:// or git@… (ssh). The repo must contain a docker-compose.yml or compose.yaml."
          >
            <input
              className="input font-mono"
              value={git.url}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setGit((g) => ({ ...g, url: e.target.value }))}
              placeholder="https://github.com/me/my-stack.git"
            />
          </Field>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Branch" optional>
              <input
                className="input"
                value={git.branch}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => setGit((g) => ({ ...g, branch: e.target.value }))}
                placeholder="main"
              />
            </Field>
            <Field label="Folder in repo" optional hint="If the compose file lives in a subfolder.">
              <input
                className="input font-mono"
                value={git.path}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => setGit((g) => ({ ...g, path: e.target.value }))}
                placeholder="stack/"
              />
            </Field>
          </div>
          <Switch
            checked={deployOnCreate}
            onChange={setDeployOnCreate}
            label="Bring it up right away"
            description="Runs docker compose up -d as soon as the repository is cloned."
          />
        </div>
      ) : isExternal && !detail.data?.compose ? (
        <div className="rounded-2xl border border-dashed border-line bg-surface-2/60 p-6 text-sm text-muted">
          <p className="font-medium text-ink">Compose file not accessible inside Halo</p>
          <p className="mt-1 text-xs text-subtle">
            {info?.source.configFiles ? (
              <>
                Host file: <code className="font-mono">{info.source.configFiles}</code> (only files
                under mounted paths like <code className="font-mono">/mnt</code> or{' '}
                <code className="font-mono">/boot/config</code> can be previewed here).
              </>
            ) : (
              'These containers did not expose a mounted compose file path.'
            )}
          </p>
        </div>
      ) : (
        <div
          className={cn(
            'grid gap-4',
            workspaceOpen ? 'grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)]' : 'grid-cols-1',
          )}
        >
          {workspaceOpen && (
            <div className="lg:h-[calc(100dvh-16rem)] lg:min-h-[500px]">
              <WorkspaceFiles
                title="Files"
                files={fileEntries}
                activePath={activeFile}
                dirtyPaths={dirtyPaths}
                readOnly={!canEdit}
                onSelect={(p) => void openFile(p)}
                onCreateFile={canEdit ? handleCreateFile : undefined}
                onCreateFolder={canEdit ? handleCreateFolder : undefined}
                onRename={canEdit ? handleRename : undefined}
                onDelete={canEdit ? handleDeleteFile : undefined}
              />
            </div>
          )}

          <div className="min-w-0 lg:h-[calc(100dvh-16rem)] lg:min-h-[500px]">
            {loadingFile ? (
              <div className="flex h-full min-h-[480px] items-center justify-center rounded-2xl border border-line bg-[var(--code-bg)] text-sm text-subtle">
                Loading file…
              </div>
            ) : activeFile ? (
              <CodeEditor
                value={activeContent}
                onChange={(next) => {
                  if (!canEdit) return;
                  setBuffers((prev) => ({ ...prev, [activeFile]: next }));
                }}
                readOnly={!canEdit}
                masked={isEnvFile && !showEnv}
                language={activeLang}
                ariaLabel={activeFile}
                diagnostics={activeDiagnostics}
                schemaLabel={
                  activeFile === composeFile
                    ? activeDiagnostics.some((d) => d.severity === 'error')
                      ? 'Schema: issues'
                      : 'Schema: ready'
                    : activeLang.toUpperCase()
                }
                onSave={mode === 'edit' ? () => void saveAllDirty() : undefined}
                minHeightClass="min-h-[440px]"
                headerLeft={
                  <div className="flex items-center gap-1">
                    {openTabs.map((tabPath) => {
                      const active = tabPath === activeFile;
                      const isDirty = dirtyPaths.has(tabPath);
                      const tabName = tabPath.split('/').pop() ?? tabPath;
                      return (
                        <div
                          key={tabPath}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition',
                            active
                              ? 'border-accent/40 bg-accent/15 text-ink'
                              : 'border-transparent text-muted hover:bg-surface-2 hover:text-ink',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => void openFile(tabPath)}
                            className="inline-flex items-center gap-1.5 font-mono"
                          >
                            <FileCode className="size-3.5 text-accent" aria-hidden />
                            <span>{tabName}</span>
                            {isDirty && (
                              <>
                                <span
                                  className="size-1.5 rounded-full bg-warn"
                                  title="Unsaved changes"
                                  aria-hidden
                                />
                                <span className="sr-only"> (unsaved)</span>
                              </>
                            )}
                          </button>
                          {openTabs.length > 1 && (
                            <button
                              type="button"
                              aria-label={`Close ${tabName}`}
                              onClick={() => closeTab(tabPath)}
                              className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-ink"
                            >
                              <X className="size-3" aria-hidden />
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {isEnvFile && admin && (
                      <button
                        type="button"
                        onClick={() => setShowEnv((v) => !v)}
                        aria-pressed={showEnv}
                        className="ml-1 inline-flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-[11px] text-muted transition hover:bg-surface-2 hover:text-ink"
                      >
                        {showEnv ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                        <span>{showEnv ? 'Hide values' : 'Reveal values'}</span>
                      </button>
                    )}
                  </div>
                }
              />
            ) : (
              <div className="flex h-full min-h-[480px] items-center justify-center rounded-2xl border border-line bg-[var(--code-bg)] text-sm text-subtle">
                Select a file from the workspace sidebar to start editing.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Live stack action output drawer */}
      {job && (
        <div className="glass overflow-hidden rounded-2xl">
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Terminal className="size-4 text-accent" aria-hidden />
              <span>{job.action} output</span>
              <StatusBadge
                status={
                  job.state === 'running'
                    ? 'running'
                    : job.state === 'done'
                      ? 'success'
                      : 'failed'
                }
                live={job.state === 'running'}
              />
            </div>
            <button
              type="button"
              onClick={() => setJob(null)}
              aria-label="Close output panel"
              className="grid size-7 place-items-center rounded-lg text-subtle hover:bg-surface-2 hover:text-ink"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
          <pre
            ref={outRef}
            className="max-h-60 overflow-auto bg-[var(--code-bg)] p-4 font-mono text-xs leading-relaxed text-ink/90"
            tabIndex={0}
          >
            {job.output.length ? job.output.join('\n') : 'Waiting for output…'}
          </pre>
        </div>
      )}
    </div>
  );
}

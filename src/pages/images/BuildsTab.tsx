import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type BuildBrowseResponse,
  type BuildKeyValue,
  type ImageBuildHistoryEntry,
  type ImageBuildJob,
  type WorkspaceFileEntry,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { ago, cn, dateTime, duration } from '@/lib/format';
import { copyText } from '@/lib/clipboard';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Collapsible } from '@/components/ui/Collapsible';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { CodeEditor } from '@/components/ui/CodeEditor';
import { WorkspaceFiles } from '@/components/ui/WorkspaceFiles';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { detectLanguage, lintComposeYaml, lintDockerfile } from '@/lib/composeLint';
import {
  ChevronRight,
  Copy,
  FileCode,
  Folder,
  FolderOpen,
  FolderPlus,
  Hammer,
  History,
  Play,
  Plus,
  RefreshCw,
  Save,
  Square,
  Terminal,
  Trash2,
  X,
} from '@/components/icons';

type BuildSubTab = 'build' | 'files' | 'history';

interface BuildsTabProps {
  onImageBuilt?: () => Promise<void>;
}

export function BuildsTab({ onImageBuilt }: BuildsTabProps) {
  const { can } = useAuth();
  const admin = can('admin');
  const toast = useToast();
  const confirm = useConfirm();

  const [subTab, setSubTab] = useState<BuildSubTab>('build');

  // Build config form state
  const [source, setSource] = useState<'workspace' | 'git'>('workspace');
  const [context, setContext] = useState('/builds');
  const [git, setGit] = useState({ url: '', branch: '', path: '' });
  const [tags, setTags] = useState('my-image:latest');
  const [load, setLoad] = useState(true);
  const [push, setPush] = useState(false);
  const [noCache, setNoCache] = useState(false);
  const [pull, setPull] = useState(false);

  // Build options
  const [dockerfile, setDockerfile] = useState('');
  const [target, setTarget] = useState('');
  const [platforms, setPlatforms] = useState('');
  const [buildArgs, setBuildArgs] = useState<BuildKeyValue[]>([]);
  const [labels, setLabels] = useState<BuildKeyValue[]>([]);

  // Runtime & cache options
  const [network, setNetwork] = useState('');
  const [shmSize, setShmSize] = useState('');
  const [isolation, setIsolation] = useState('');
  const [cacheFrom, setCacheFrom] = useState('');
  const [cacheTo, setCacheTo] = useState('');
  const [extraHosts, setExtraHosts] = useState('');
  const [ulimits, setUlimits] = useState('');

  // Live output & polling
  const [autoScroll, setAutoScroll] = useState(true);
  const [activeJob, setActiveJob] = useState<ImageBuildJob | null>(null);
  const [starting, setStarting] = useState(false);
  const outputRef = useRef<HTMLDivElement>(null);
  const pollStopRef = useRef(false);

  // Folder picker modal
  const [pickerOpen, setPickerOpen] = useState(false);

  // Workspaces & History resources
  const workspacesRes = useResource('build-workspaces', api.buildWorkspaces, { interval: 0 });
  const historyRes = useResource('build-history', api.buildHistory, { interval: 0 });

  useEffect(() => {
    if (autoScroll && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [activeJob?.output.length, autoScroll]);

  useEffect(() => {
    return () => {
      pollStopRef.current = true;
    };
  }, []);

  const isBuilding = activeJob?.state === 'running' || starting;

  const startBuild = async () => {
    if (!admin || isBuilding) return;
    setStarting(true);
    pollStopRef.current = false;
    try {
      const { job: jid } = await api.buildStart({
        source,
        context: source === 'workspace' ? context.trim() || '/builds' : undefined,
        git:
          source === 'git'
            ? {
                url: git.url.trim(),
                branch: git.branch.trim() || undefined,
                path: git.path.trim() || undefined,
              }
            : undefined,
        tags,
        load,
        push,
        noCache,
        pull,
        dockerfile: dockerfile.trim() || undefined,
        target: target.trim() || undefined,
        platforms: platforms.trim() || undefined,
        buildArgs: buildArgs.filter((r) => r.key.trim()),
        labels: labels.filter((r) => r.key.trim()),
        network: network.trim() || undefined,
        shmSize: shmSize.trim() || undefined,
        isolation: isolation.trim() || undefined,
        cacheFrom: cacheFrom.trim() || undefined,
        cacheTo: cacheTo.trim() || undefined,
        extraHosts: extraHosts.trim() || undefined,
        ulimits: ulimits.trim() || undefined,
      });

      setSubTab('build');
      setActiveJob({
        id: jid,
        state: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        durationMs: 0,
        tags: tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        output: ['Starting build…'],
        error: null,
      });
      setStarting(false);

      while (!pollStopRef.current) {
        await new Promise((r) => setTimeout(r, 900));
        if (pollStopRef.current) break;
        const j = await api.buildJob(jid);
        setActiveJob(j);
        if (j.state !== 'running') {
          if (j.state === 'done') {
            toast.success('Image built', j.tags.join(', '));
            await onImageBuilt?.();
          } else if (j.state === 'cancelled') {
            toast.warning('Build cancelled');
          } else {
            toast.error('Build failed', j.error ?? 'See build output');
          }
          await historyRes.refresh();
          break;
        }
      }
    } catch (e) {
      toast.error('Couldn’t start build', (e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const cancelBuild = async () => {
    if (!activeJob || activeJob.state !== 'running') return;
    try {
      await api.buildCancel(activeJob.id);
      toast.info('Cancelling build…');
    } catch (e) {
      toast.error('Couldn’t cancel build', (e as Error).message);
    }
  };

  const loadFromHistory = (entry: ImageBuildHistoryEntry) => {
    const s = entry.spec;
    setSource(s.source === 'git' ? 'git' : 'workspace');
    if (s.context) setContext(s.context);
    if (s.git) {
      setGit({ url: s.git.url ?? '', branch: s.git.branch ?? '', path: s.git.path ?? '' });
    }
    setTags(Array.isArray(s.tags) ? s.tags.join(', ') : String(s.tags ?? ''));
    setLoad(s.load !== false);
    setPush(Boolean(s.push));
    setNoCache(Boolean(s.noCache));
    setPull(Boolean(s.pull));
    setDockerfile(s.dockerfile ?? '');
    setTarget(s.target ?? '');
    setPlatforms(Array.isArray(s.platforms) ? s.platforms.join(', ') : String(s.platforms ?? ''));
    setBuildArgs(Array.isArray(s.buildArgs) ? s.buildArgs : []);
    setLabels(Array.isArray(s.labels) ? s.labels : []);
    setNetwork(s.network ?? '');
    setShmSize(s.shmSize ?? '');
    setIsolation(s.isolation ?? '');
    setCacheFrom(Array.isArray(s.cacheFrom) ? s.cacheFrom.join(', ') : String(s.cacheFrom ?? ''));
    setCacheTo(Array.isArray(s.cacheTo) ? s.cacheTo.join(', ') : String(s.cacheTo ?? ''));
    setExtraHosts(
      Array.isArray(s.extraHosts) ? s.extraHosts.join(', ') : String(s.extraHosts ?? ''),
    );
    setUlimits(Array.isArray(s.ulimits) ? s.ulimits.join(', ') : String(s.ulimits ?? ''));
    setSubTab('build');
    toast.info('Loaded build configuration', entry.tags.join(', '));
  };

  const deleteHistoryEntry = async (id: string) => {
    const ok = await confirm({
      title: 'Delete build record?',
      body: 'Removes this entry and its saved output log from build history.',
      confirmText: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await api.buildDeleteHistory(id);
      await historyRes.refresh();
    } catch (e) {
      toast.error('Couldn’t delete history entry', (e as Error).message);
    }
  };

  const statusTone =
    !activeJob
      ? 'muted'
      : activeJob.state === 'running'
        ? 'info'
        : activeJob.state === 'done'
          ? 'ok'
          : activeJob.state === 'cancelled'
            ? 'warn'
            : 'danger';

  const statusLabel =
    !activeJob
      ? 'Idle'
      : activeJob.state === 'running'
        ? 'Building'
        : activeJob.state === 'done'
          ? 'Done'
          : activeJob.state === 'cancelled'
            ? 'Cancelled'
            : 'Failed';

  return (
    <div className="space-y-4">
      {/* Sub-navigation bar matching Arcane Builds: Build | Files | Build History + top-right Build CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div
          className="flex flex-wrap items-center gap-1"
          role="tablist"
          aria-label="Build sections"
          onKeyDown={(e) => {
            const order: ('build' | 'files' | 'history')[] = ['build', 'files', 'history'];
            const idx = order.indexOf(subTab);
            let next = -1;
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % order.length;
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + order.length) % order.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = order.length - 1;
            if (next < 0) return;
            e.preventDefault();
            const targetId = order[next];
            setSubTab(targetId);
            document.getElementById(`builds-sub-${targetId}`)?.focus();
          }}
        >
          {(
            [
              { id: 'build', label: 'Build', icon: <Hammer className="size-4" /> },
              { id: 'files', label: 'Files', icon: <FolderOpen className="size-4" /> },
              {
                id: 'history',
                label: 'Build History',
                icon: <History className="size-4" />,
                count: historyRes.data?.length ?? 0,
              },
            ] as const
          ).map((item) => {
            const selected = subTab === item.id;
            return (
              <button
                key={item.id}
                id={`builds-sub-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="builds-sub-panel"
                tabIndex={selected ? 0 : -1}
                onClick={() => setSubTab(item.id)}
                className={cn(
                  'inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition',
                  selected
                    ? 'bg-accent/15 text-ink ring-1 ring-accent/35'
                    : 'text-muted hover:bg-surface-2 hover:text-ink',
                )}
              >
                <span className={selected ? 'text-accent' : 'text-subtle'} aria-hidden>
                  {item.icon}
                </span>
                <span>{item.label}</span>
                {'count' in item && item.count > 0 && (
                  <span className="rounded-full bg-surface-2 px-1.5 py-0.5 text-[11px] tabular text-subtle">
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {workspacesRes.data && (
            <Badge tone={workspacesRes.data.buildxAvailable ? 'ok' : 'muted'}>
              {workspacesRes.data.buildxAvailable ? 'Buildx ready' : 'Docker BuildKit'}
            </Badge>
          )}
          {isBuilding ? (
            <Button variant="danger" icon={<Square />} onClick={() => void cancelBuild()}>
              Cancel
            </Button>
          ) : (
            admin && (
              <Button
                variant="primary"
                icon={<Hammer />}
                loading={starting}
                disabled={
                  !tags.trim() || (source === 'git' && !git.url.trim())
                }
                onClick={() => void startBuild()}
              >
                Build
              </Button>
            )
          )}
        </div>
      </div>

      {/* ================================================= Sub-tab panels */}
      <div id="builds-sub-panel" role="tabpanel" aria-labelledby={`builds-sub-${subTab}`}>
      {/* ================================================= Sub-tab 1: Build */}
      {subTab === 'build' && (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(360px,450px)_minmax(0,1fr)]">
          {/* Left configuration column */}
          <div className="space-y-5">
            {/* Source */}
            <div className="glass card-pad space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold">Source</p>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<History />}
                  onClick={() => setSubTab('history')}
                >
                  Build History
                </Button>
              </div>

              <Segmented<'workspace' | 'git'>
                label="Build source"
                value={source}
                onChange={setSource}
                options={[
                  { value: 'workspace', label: 'Workspace folder' },
                  { value: 'git', label: 'Git repository' },
                ]}
              />

              {source === 'workspace' ? (
                <div className="space-y-1.5">
                  <label htmlFor="build-context-input" className="field-label">
                    Build context
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="build-context-input"
                      name="buildContext"
                      className="input flex-1 font-mono text-sm"
                      value={context}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="/builds"
                      onChange={(e) => setContext(e.target.value)}
                    />
                    <Button
                      size="sm"
                      icon={<FolderOpen />}
                      onClick={() => setPickerOpen(true)}
                    >
                      Choose folder
                    </Button>
                  </div>
                  <p className="text-xs text-subtle">
                    <button
                      type="button"
                      className="text-accent hover:underline"
                      onClick={() => setSubTab('files')}
                    >
                      Edit files in the Files tab.
                    </button>
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  <Field label="Repository URL" hint="https:// or git@… (ssh)">
                    <input
                      className="input font-mono text-sm"
                      value={git.url}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="https://github.com/org/repo.git"
                      onChange={(e) => setGit((g) => ({ ...g, url: e.target.value }))}
                    />
                  </Field>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Branch" optional>
                      <input
                        className="input text-sm"
                        value={git.branch}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder="main"
                        onChange={(e) => setGit((g) => ({ ...g, branch: e.target.value }))}
                      />
                    </Field>
                    <Field label="Subfolder" optional>
                      <input
                        className="input font-mono text-sm"
                        value={git.path}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder="docker/"
                        onChange={(e) => setGit((g) => ({ ...g, path: e.target.value }))}
                      />
                    </Field>
                  </div>
                </div>
              )}
            </div>

            {/* Image tags & inline Load / Push / No Cache switches */}
            <div className="glass card-pad space-y-4">
              <p className="text-sm font-semibold">Image</p>
              <Field label="Image Tags" hint="Comma-separated list of tags">
                <input
                  className="input font-mono text-sm"
                  value={tags}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="my-image:latest"
                  onChange={(e) => setTags(e.target.value)}
                />
              </Field>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2.5 pt-1">
                {(
                  [
                    ['Load', load, setLoad],
                    ['Push', push, setPush],
                    ['No Cache', noCache, setNoCache],
                  ] as const
                ).map(([label, checked, setter]) => (
                  <label key={label} className="inline-flex cursor-pointer items-center gap-2 text-sm">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      aria-label={label}
                      className="switch"
                      onClick={() => setter(!checked)}
                    />
                    <span className="font-medium text-ink">{label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Collapsible: Build options */}
            <Collapsible
              title="Build options"
              subtitle="Dockerfile, target, platforms, args, labels"
            >
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="Dockerfile" optional hint="Relative to build context">
                    <input
                      className="input font-mono text-xs"
                      value={dockerfile}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="Dockerfile"
                      onChange={(e) => setDockerfile(e.target.value)}
                    />
                  </Field>
                  <Field label="Target stage" optional hint="Multi-stage target name">
                    <input
                      className="input font-mono text-xs"
                      value={target}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="production"
                      onChange={(e) => setTarget(e.target.value)}
                    />
                  </Field>
                </div>

                <Field label="Platforms" optional hint="Comma-separated, e.g. linux/amd64, linux/arm64">
                  <input
                    className="input font-mono text-xs"
                    value={platforms}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="linux/amd64"
                    onChange={(e) => setPlatforms(e.target.value)}
                  />
                </Field>

                <Switch
                  checked={pull}
                  onChange={setPull}
                  label="Always pull base image"
                  description="Passes --pull to fetch newer base layers before building."
                />

                {/* Build args */}
                <KeyValueList
                  label="Build args"
                  addLabel="Add arg"
                  keyPlaceholder="NODE_ENV"
                  valPlaceholder="production"
                  rows={buildArgs}
                  onChange={setBuildArgs}
                />

                {/* Labels */}
                <KeyValueList
                  label="Labels"
                  addLabel="Add label"
                  keyPlaceholder="org.opencontainers.image.source"
                  valPlaceholder="https://…"
                  rows={labels}
                  onChange={setLabels}
                />
              </div>
            </Collapsible>

            {/* Collapsible: Runtime and cache */}
            <Collapsible
              title="Runtime and cache"
              subtitle="Cache, network, isolation, shm, ulimits, hosts"
            >
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="Network" optional hint="default, host, none, or name">
                    <input
                      className="input font-mono text-xs"
                      value={network}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="default"
                      onChange={(e) => setNetwork(e.target.value)}
                    />
                  </Field>
                  <Field label="SHM size" optional hint="e.g. 64m, 256m, 1g">
                    <input
                      className="input font-mono text-xs"
                      value={shmSize}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="64m"
                      onChange={(e) => setShmSize(e.target.value)}
                    />
                  </Field>
                </div>

                <Field label="Isolation" optional>
                  <select
                    className="input text-xs"
                    value={isolation}
                    onChange={(e) => setIsolation(e.target.value)}
                  >
                    <option value="">Default</option>
                    <option value="process">process</option>
                    <option value="hyperv">hyperv</option>
                  </select>
                </Field>

                <Field label="Cache from" optional hint="Comma-separated cache sources">
                  <input
                    className="input font-mono text-xs"
                    value={cacheFrom}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="type=registry,ref=user/app:cache"
                    onChange={(e) => setCacheFrom(e.target.value)}
                  />
                </Field>

                <Field label="Cache to" optional hint="Buildx cache destination">
                  <input
                    className="input font-mono text-xs"
                    value={cacheTo}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="type=inline"
                    onChange={(e) => setCacheTo(e.target.value)}
                  />
                </Field>

                <Field label="Extra hosts" optional hint="Comma-separated host:ip entries">
                  <input
                    className="input font-mono text-xs"
                    value={extraHosts}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="registry.local:192.168.1.10"
                    onChange={(e) => setExtraHosts(e.target.value)}
                  />
                </Field>

                <Field label="Ulimits" optional hint="Comma-separated name=soft[:hard]">
                  <input
                    className="input font-mono text-xs"
                    value={ulimits}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="nofile=1024:2048"
                    onChange={(e) => setUlimits(e.target.value)}
                  />
                </Field>
              </div>
            </Collapsible>
          </div>

          {/* Right Build Output Terminal panel */}
          <div className="flex min-h-[520px] flex-col overflow-hidden rounded-2xl border border-line bg-[var(--code-bg)] xl:h-[calc(100dvh-16rem)]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2/60 px-4 py-2.5">
              <div className="flex items-center gap-2.5">
                <Terminal className="size-4 text-accent" aria-hidden />
                <span className="text-sm font-medium">Build output</span>
                <Badge tone={statusTone}>{statusLabel}</Badge>
                {activeJob && (
                  <span className="font-mono text-xs tabular text-subtle">
                    {duration(Math.max(1, Math.round(activeJob.durationMs / 1000)))}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {activeJob && activeJob.output.length > 0 && (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={<Copy />}
                      onClick={() =>
                        void copyText(activeJob.output.join('\n')).then(() =>
                          toast.success('Copied build log'),
                        )
                      }
                    >
                      Copy build log
                    </Button>
                    {activeJob.state !== 'running' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setActiveJob(null)}
                      >
                        Clear
                      </Button>
                    )}
                  </>
                )}
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoScroll}
                    aria-label="Auto scroll build output"
                    className="switch"
                    onClick={() => setAutoScroll((v) => !v)}
                  />
                  <span>Auto scroll</span>
                </label>
              </div>
            </div>

            <div
              ref={outputRef}
              tabIndex={0}
              role="log"
              aria-label="Build output log"
              className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed"
            >
              {!activeJob || activeJob.output.length === 0 ? (
                <div className="grid h-full min-h-[380px] place-items-center text-sm text-subtle">
                  Build output will appear here.
                </div>
              ) : (
                <div className="space-y-0.5">
                  {activeJob.output.map((line, i) => (
                    <div
                      key={i}
                      className={cn(
                        'whitespace-pre-wrap break-all',
                        line.startsWith('$ ')
                          ? 'text-accent font-semibold'
                          : /^ERROR\b|error:/i.test(line)
                            ? 'text-danger'
                            : /^#\d+\s+DONE\b/i.test(line)
                              ? 'text-ok'
                              : /^#\d+\s|^Step \d+/i.test(line)
                                ? 'text-info'
                                : 'text-ink/90',
                      )}
                    >
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================================================= Sub-tab 2: Files */}
      {subTab === 'files' && (
        <BuildFilesView
          context={context}
          admin={admin}
          onChooseFolder={() => setPickerOpen(true)}
        />
      )}

      {/* ========================================== Sub-tab 3: Build History */}
      {subTab === 'history' && (
        <BuildHistoryView
          entries={historyRes.data}
          admin={admin}
          onRefresh={() => void historyRes.refresh()}
          onLoad={loadFromHistory}
          onDelete={(id) => void deleteHistoryEntry(id)}
        />
      )}
      </div>

      {/* Choose Folder Modal */}
      <ChooseFolderModal
        open={pickerOpen}
        currentPath={context}
        admin={admin}
        roots={workspacesRes.data?.roots ?? []}
        onClose={() => setPickerOpen(false)}
        onSelect={(chosen) => {
          setContext(chosen);
          setPickerOpen(false);
          void workspacesRes.refresh();
        }}
      />
    </div>
  );
}

function KeyValueList({
  label,
  addLabel,
  keyPlaceholder,
  valPlaceholder,
  rows,
  onChange,
}: {
  label: string;
  addLabel: string;
  keyPlaceholder: string;
  valPlaceholder: string;
  rows: BuildKeyValue[];
  onChange: (next: BuildKeyValue[]) => void;
}) {
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <p className="field-label mb-0">{label}</p>
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus />}
          onClick={() => onChange([...rows, { key: '', value: '' }])}
        >
          {addLabel}
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-subtle">None configured.</p>
      ) : (
        <div className="space-y-2">
          {rows.map((r, i) => (
            <div key={i} className="flex items-center gap-2">
              <input
                className="input flex-1 font-mono text-xs"
                value={r.key}
                placeholder={keyPlaceholder}
                aria-label={`${label} key ${i + 1}`}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) =>
                  onChange(rows.map((row, j) => (j === i ? { ...row, key: e.target.value } : row)))
                }
              />
              <input
                className="input flex-1 font-mono text-xs"
                value={r.value}
                placeholder={valPlaceholder}
                aria-label={`${label} value ${i + 1}`}
                onChange={(e) =>
                  onChange(
                    rows.map((row, j) => (j === i ? { ...row, value: e.target.value } : row)),
                  )
                }
              />
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon={<Trash2 />}
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                Remove row {i + 1}
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* =================================================== Build Files IDE View */
function BuildFilesView({
  context,
  admin,
  onChooseFolder,
}: {
  context: string;
  admin: boolean;
  onChooseFolder: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [resolvedCtx, setResolvedCtx] = useState(context);
  const [buffers, setBuffers] = useState<Record<string, string>>({});
  const [savedBuffers, setSavedBuffers] = useState<Record<string, string>>({});
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setLoading(true);
    setLoadErr(null);
    try {
      const res = await api.buildFiles(context);
      setResolvedCtx(res.context);
      setFiles(res.files);
      const firstFile =
        res.files.find((f) => f.path === 'Dockerfile')?.path ??
        res.files.find((f) => f.type === 'file' && !f.path.includes('/'))?.path ??
        null;
      if (firstFile) {
        const f = await api.buildReadFile(res.context, firstFile);
        setBuffers({ [firstFile]: f.content });
        setSavedBuffers({ [firstFile]: f.content });
        setOpenTabs([firstFile]);
        setActiveFile(firstFile);
      } else {
        setBuffers({});
        setSavedBuffers({});
        setOpenTabs([]);
        setActiveFile(null);
      }
    } catch (e) {
      setLoadErr((e as Error).message);
      setFiles([]);
    } finally {
      setLoading(false);
    }
  }, [context]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const dirtyPaths = useMemo(() => {
    const s = new Set<string>();
    for (const [k, v] of Object.entries(buffers)) {
      if (savedBuffers[k] !== v) s.add(k);
    }
    return s;
  }, [buffers, savedBuffers]);

  const openFile = async (relPath: string) => {
    setActiveFile(relPath);
    setOpenTabs((prev) => (prev.includes(relPath) ? prev : [...prev, relPath]));
    if (buffers[relPath] !== undefined) return;
    try {
      const f = await api.buildReadFile(resolvedCtx, relPath);
      setBuffers((prev) => ({ ...prev, [relPath]: f.content }));
      setSavedBuffers((prev) => ({ ...prev, [relPath]: f.content }));
    } catch (e) {
      toast.error(`Couldn’t open ${relPath}`, (e as Error).message);
    }
  };

  const closeTab = (relPath: string) => {
    setOpenTabs((prev) => {
      const next = prev.filter((p) => p !== relPath);
      if (activeFile === relPath) setActiveFile(next[next.length - 1] ?? null);
      return next;
    });
  };

  const saveAll = async () => {
    if (!admin || dirtyPaths.size === 0) return;
    setSaving(true);
    try {
      for (const path of dirtyPaths) {
        await api.buildWriteFile(resolvedCtx, path, buffers[path] ?? '');
      }
      setSavedBuffers((prev) => {
        const next = { ...prev };
        for (const path of dirtyPaths) next[path] = buffers[path] ?? '';
        return next;
      });
      toast.success('Saved build files');
    } catch (e) {
      toast.error('Save failed', (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async (relPath: string, content = '') => {
    const res = await api.buildWriteFile(resolvedCtx, relPath, content);
    setBuffers((prev) => ({ ...prev, [res.path]: content }));
    setSavedBuffers((prev) => ({ ...prev, [res.path]: content }));
    setOpenTabs((prev) => (prev.includes(res.path) ? prev : [...prev, res.path]));
    setActiveFile(res.path);
    const list = await api.buildFiles(resolvedCtx);
    setFiles(list.files);
    toast.success(`Created ${res.path}`);
  };

  const handleCreateFolder = async (relPath: string) => {
    await api.buildMkdir(resolvedCtx, relPath);
    const list = await api.buildFiles(resolvedCtx);
    setFiles(list.files);
    toast.success(`Created folder ${relPath}`);
  };

  const handleRename = async (oldPath: string, newPath: string) => {
    const res = await api.buildRenameFile(resolvedCtx, oldPath, newPath);
    setBuffers((prev) => {
      const next = { ...prev };
      if (Object.hasOwn(next, oldPath)) {
        next[res.path] = next[oldPath];
        delete next[oldPath];
      }
      return next;
    });
    setSavedBuffers((prev) => {
      const next = { ...prev };
      if (Object.hasOwn(next, oldPath)) {
        next[res.path] = next[oldPath];
        delete next[oldPath];
      }
      return next;
    });
    setOpenTabs((prev) => prev.map((p) => (p === oldPath ? res.path : p)));
    if (activeFile === oldPath) setActiveFile(res.path);
    const list = await api.buildFiles(resolvedCtx);
    setFiles(list.files);
  };

  const handleDelete = async (relPath: string) => {
    const ok = await confirm({
      title: `Delete ${relPath}?`,
      body: 'Removes this file from the build workspace.',
      confirmText: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    await api.buildDeleteFile(resolvedCtx, relPath);
    closeTab(relPath);
    const list = await api.buildFiles(resolvedCtx);
    setFiles(list.files);
    toast.success(`Deleted ${relPath}`);
  };

  const activeLang = activeFile ? detectLanguage(activeFile) : 'dockerfile';
  const activeContent = activeFile ? (buffers[activeFile] ?? '') : '';
  const activeDiags = useMemo(() => {
    if (!activeFile) return [];
    if (activeLang === 'dockerfile') return lintDockerfile(activeContent);
    if (activeLang === 'yaml') return lintComposeYaml(activeContent);
    return [];
  }, [activeFile, activeLang, activeContent]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-surface/80 px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs">
          <FolderOpen className="size-4 text-accent" aria-hidden />
          <span className="text-subtle">Context:</span>
          <code className="font-mono font-medium text-ink">{resolvedCtx}</code>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" icon={<FolderOpen />} onClick={onChooseFolder}>
            Change folder
          </Button>
          {admin && dirtyPaths.size > 0 && (
            <Button size="sm" variant="primary" icon={<Save />} loading={saving} onClick={() => void saveAll()}>
              Save ({dirtyPaths.size})
            </Button>
          )}
        </div>
      </div>

      {loadErr ? (
        <p className="rounded-xl border border-danger/30 bg-danger/10 p-4 text-sm text-danger" role="alert">
          {loadErr}
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[248px_minmax(0,1fr)]">
          <div className="lg:h-[calc(100dvh-20rem)] lg:min-h-[460px]">
            <WorkspaceFiles
              title="Build context files"
              files={files}
              activePath={activeFile}
              dirtyPaths={dirtyPaths}
              readOnly={!admin}
              onSelect={(p) => void openFile(p)}
              onCreateFile={admin ? handleCreateFile : undefined}
              onCreateFolder={admin ? handleCreateFolder : undefined}
              onRename={admin ? handleRename : undefined}
              onDelete={admin ? handleDelete : undefined}
            />
          </div>
          <div className="min-w-0 lg:h-[calc(100dvh-20rem)] lg:min-h-[460px]">
            {loading ? (
              <div className="flex h-full min-h-[440px] items-center justify-center rounded-2xl border border-line bg-[var(--code-bg)] text-sm text-subtle">
                Loading files…
              </div>
            ) : activeFile ? (
              <CodeEditor
                value={activeContent}
                onChange={(next) => {
                  if (!admin) return;
                  setBuffers((prev) => ({ ...prev, [activeFile]: next }));
                }}
                readOnly={!admin}
                language={activeLang}
                ariaLabel={activeFile}
                diagnostics={activeDiags}
                schemaLabel={activeLang.toUpperCase()}
                onSave={() => void saveAll()}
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
                                <span className="size-1.5 rounded-full bg-warn" aria-hidden />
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
                  </div>
                }
              />
            ) : (
              <div className="flex h-full min-h-[440px] flex-col items-center justify-center gap-3 rounded-2xl border border-line bg-[var(--code-bg)] text-sm text-subtle">
                <p>No files in this build context yet.</p>
                {admin && (
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Plus />}
                    onClick={() =>
                      void handleCreateFile(
                        'Dockerfile',
                        'FROM alpine:3.21\nWORKDIR /app\nCMD ["echo", "Hello"]\n',
                      )
                    }
                  >
                    Create Dockerfile
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* =================================================== Build History View */
function BuildHistoryView({
  entries,
  admin,
  onRefresh,
  onLoad,
  onDelete,
}: {
  entries: ImageBuildHistoryEntry[] | undefined;
  admin: boolean;
  onRefresh: () => void;
  onLoad: (e: ImageBuildHistoryEntry) => void;
  onDelete: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <div className="glass overflow-hidden rounded-2xl">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <p className="text-sm font-medium">
          Recent image builds {entries ? `(${entries.length})` : ''}
        </p>
        <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={onRefresh}>
          Refresh
        </Button>
      </div>

      {!entries ? (
        <p className="p-6 text-sm text-subtle">Loading build history…</p>
      ) : entries.length === 0 ? (
        <p className="p-8 text-center text-sm text-subtle">
          No builds recorded yet. Configure an image on the Build tab and press Build.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {entries.map((entry) => {
            const isOpen = expanded === entry.id;
            return (
              <li key={entry.id} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <StatusBadge
                    status={
                      entry.state === 'done'
                        ? 'success'
                        : entry.state === 'cancelled'
                          ? 'warn'
                          : 'failed'
                    }
                    label={entry.state}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm font-medium text-ink">
                      {entry.tags.join(', ')}
                    </p>
                    <p className="truncate text-xs text-subtle">
                      {entry.source === 'git' ? `git · ${entry.context}` : entry.context} ·{' '}
                      {duration(Math.max(1, Math.round(entry.durationMs / 1000)))} ·{' '}
                      <span title={dateTime(entry.startedAt)}>{ago(entry.startedAt)}</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={isOpen}
                      onClick={() => setExpanded(isOpen ? null : entry.id)}
                    >
                      {isOpen ? 'Hide log' : 'Log'}
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Play />} onClick={() => onLoad(entry)}>
                      Load
                    </Button>
                    {admin && (
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon={<Trash2 />}
                        onClick={() => onDelete(entry.id)}
                      >
                        Delete build {entry.id}
                      </Button>
                    )}
                  </div>
                </div>
                {isOpen && (
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label={`Build log for ${entry.tags.join(', ')}`}
                    className="mt-3 max-h-64 overflow-auto rounded-xl border border-line bg-[var(--code-bg)] p-3 font-mono text-[11px] leading-relaxed text-ink/90"
                  >
                    {entry.output.length ? entry.output.join('\n') : entry.error || 'No log output recorded.'}
                  </pre>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* ================================================== Choose Folder Modal */
function ChooseFolderModal({
  open,
  currentPath,
  admin,
  roots,
  onClose,
  onSelect,
}: {
  open: boolean;
  currentPath: string;
  admin: boolean;
  roots: { id: string; alias: string; label: string; available: boolean }[];
  onClose: () => void;
  onSelect: (path: string) => void;
}) {
  const toast = useToast();
  const [browsePath, setBrowsePath] = useState(currentPath || '/builds');
  const [data, setData] = useState<BuildBrowseResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async (target: string) => {
    setErr(null);
    try {
      const res = await api.buildBrowseDirs(target);
      setData(res);
      setBrowsePath(res.path);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  useEffect(() => {
    if (open) void load(currentPath || '/builds');
  }, [open, currentPath, load]);

  const createWs = async () => {
    const clean = newName.trim();
    if (!clean) return;
    setCreating(true);
    try {
      const res = await api.buildCreateWorkspace(clean);
      setNewName('');
      toast.success(`Created workspace ${res.context}`);
      onSelect(res.context);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      icon={<FolderOpen />}
      title="Choose build context folder"
      description="Pick an existing folder under /builds, /stacks, or /mnt, or create a new workspace."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => onSelect(browsePath)}>
            Use {browsePath}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {/* Root quick pills */}
        <div className="flex flex-wrap gap-1.5">
          {roots
            .filter((r) => r.available)
            .map((r) => (
              <button
                key={r.id}
                type="button"
                aria-pressed={browsePath === r.alias || browsePath.startsWith(`${r.alias}/`)}
                onClick={() => void load(r.alias)}
                className={cn(
                  'rounded-lg border px-2.5 py-1 text-xs font-medium transition',
                  browsePath === r.alias || browsePath.startsWith(`${r.alias}/`)
                    ? 'border-accent/40 bg-accent/15 text-ink'
                    : 'border-line text-muted hover:bg-surface-2 hover:text-ink',
                )}
              >
                {r.label}
              </button>
            ))}
        </div>

        {/* Current path & up button */}
        <div className="flex items-center justify-between rounded-xl border border-line bg-surface-2/60 px-3 py-2 text-xs">
          <span className="truncate font-mono text-ink">{browsePath}</span>
          <div className="flex items-center gap-2">
            {data?.hasDockerfile && <Badge tone="ok">Dockerfile</Badge>}
            {data?.parent && (
              <Button size="sm" variant="ghost" onClick={() => void load(data.parent!)}>
                Up
              </Button>
            )}
          </div>
        </div>

        {err && (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger/10 p-2.5 text-xs text-danger">
            {err}
          </p>
        )}

        <div className="max-h-56 overflow-y-auto rounded-xl border border-line">
          {!data ? (
            <p className="p-4 text-xs text-subtle">Loading folders…</p>
          ) : data.dirs.length === 0 ? (
            <p className="p-4 text-xs text-subtle">No subfolders here.</p>
          ) : (
            <ul className="divide-y divide-line">
              {data.dirs.map((d) => (
                <li key={d.path}>
                  <button
                    type="button"
                    onClick={() => void load(d.path)}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition hover:bg-surface-2"
                  >
                    <Folder className="size-4 flex-none text-accent" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{d.name}</span>
                    {d.hasDockerfile && <Badge tone="ok">Dockerfile</Badge>}
                    <ChevronRight className="size-4 text-subtle" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {admin && (
          <form
            className="flex items-end gap-2 border-t border-line pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              void createWs();
            }}
          >
            <Field label="New workspace under /builds" className="flex-1">
              <input
                className="input font-mono text-xs"
                value={newName}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="my-app"
                onChange={(e) => setNewName(e.target.value)}
              />
            </Field>
            <Button
              type="submit"
              icon={<FolderPlus />}
              loading={creating}
              disabled={!newName.trim()}
            >
              Create
            </Button>
          </form>
        )}
      </div>
    </Modal>
  );
}

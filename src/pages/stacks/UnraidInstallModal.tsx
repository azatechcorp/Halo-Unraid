import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api,
  type AppStoreTemplate,
  type DockerNetwork,
  type UnraidConfigEntry,
  type UnraidConfigKind,
  type UnraidDeploySpec,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/format';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import {
  Boxes,
  Eye,
  EyeOff,
  FileCode,
  Folder,
  Info,
  Network,
  Plug,
  Plus,
  SlidersHorizontal,
  Tag,
  Terminal,
  Trash2,
  TriangleAlert,
} from '@/components/icons';
import { AppIcon } from './TemplatesTab';

type EditableEntry = UnraidConfigEntry & { custom?: boolean };

const PATH_MODES = [
  { value: 'rw', label: 'Read/Write (rw)' },
  { value: 'ro', label: 'Read Only (ro)' },
  { value: 'rw,slave', label: 'RW/Slave (rw,slave)' },
  { value: 'ro,slave', label: 'RO/Slave (ro,slave)' },
  { value: 'rw,shared', label: 'RW/Shared (rw,shared)' },
];

const RESTART_POLICIES = [
  { value: 'unless-stopped', label: 'Unless stopped' },
  { value: 'always', label: 'Always' },
  { value: 'on-failure', label: 'On failure' },
  { value: 'no', label: 'Never' },
];

function replaceImageTag(repo: string, tag: string): string {
  const clean = repo.trim();
  const lastColon = clean.lastIndexOf(':');
  const lastSlash = clean.lastIndexOf('/');
  const base = lastColon > lastSlash ? clean.slice(0, lastColon) : clean;
  return tag ? `${base}:${tag}` : clean;
}

export function UnraidInstallModal({
  templateId,
  initialDetail,
  onClose,
  onInstalled,
}: {
  templateId: string | null;
  initialDetail?: AppStoreTemplate | null;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const toast = useToast();
  const { can } = useAuth();
  const admin = can('admin');
  const sharedVars = useResource('variables', api.variables, {
    enabled: Boolean(templateId) && admin,
  });
  const dockerNetworks = useResource<DockerNetwork[]>('networks', api.networks, {
    interval: 0,
    enabled: Boolean(templateId),
  });

  const [detail, setDetail] = useState<AppStoreTemplate | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [repository, setRepository] = useState('');
  const [network, setNetwork] = useState('bridge');
  const [restart, setRestart] = useState('unless-stopped');
  const [privileged, setPrivileged] = useState(false);
  const [webui, setWebui] = useState('');
  const [icon, setIcon] = useState('');
  const [extraParams, setExtraParams] = useState('');
  const [postArgs, setPostArgs] = useState('');
  const [entries, setEntries] = useState<EditableEntry[]>([]);

  const [advancedView, setAdvancedView] = useState(false);
  const [viewMode, setViewMode] = useState<'form' | 'yaml'>('form');
  const [previewYaml, setPreviewYaml] = useState('');
  const [editedYaml, setEditedYaml] = useState<string | null>(null);
  const [loadingYaml, setLoadingYaml] = useState(false);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [addingEntry, setAddingEntry] = useState(false);
  const [newEntry, setNewEntry] = useState<{
    kind: UnraidConfigKind;
    name: string;
    target: string;
    value: string;
    mode: string;
  }>({
    kind: 'path',
    name: '',
    target: '',
    value: '',
    mode: 'rw',
  });
  const [deploy, setDeploy] = useState(true);
  const [busy, setBusy] = useState(false);
  const unmountAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    unmountAbortRef.current = ac;
    return () => ac.abort();
  }, []);

  useEffect(() => {
    if (!templateId) {
      setDetail(null);
      return;
    }
    if (initialDetail && initialDetail.id === templateId) {
      setDetail(initialDetail);
      setLoading(false);
      setErr(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setErr(null);
    setDetail(null);
    api
      .appStoreTemplate(templateId)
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
  }, [templateId, initialDetail]);

  useEffect(() => {
    if (!detail) return;
    setName(detail.serviceName || '');
    setRepository(detail.repository || '');
    setNetwork(detail.network || 'bridge');
    setRestart(detail.restart || 'unless-stopped');
    setPrivileged(Boolean(detail.privileged));
    setWebui(detail.webui || '');
    setIcon(detail.icon || '');
    setExtraParams(detail.extraParams || '');
    setPostArgs(detail.postArgs || '');
    setEntries(
      (detail.entries ?? []).map((e) => {
        if (e.kind === 'env' && sharedVars.data) {
          const shared = sharedVars.data[e.target] ?? sharedVars.data[e.id];
          if (shared !== undefined && shared !== '') return { ...e, value: shared };
        }
        return { ...e };
      }),
    );
    setAdvancedView(false);
    setViewMode('form');
    setEditedYaml(null);
    setPreviewYaml(detail.compose || '');
    setRevealed({});
    setAddingEntry(false);
    setErr(null);
  }, [detail?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const networkOptions = useMemo(() => {
    const set = new Set<string>(['bridge', 'host', 'none']);
    if (detail?.network) set.add(detail.network);
    if (network) set.add(network);
    for (const n of dockerNetworks.data ?? []) {
      if (n.name) set.add(n.name);
    }
    return [...set];
  }, [dockerNetworks.data, detail?.network, network]);

  const buildDeployConfig = (): UnraidDeploySpec => ({
    serviceName: name.trim() || detail?.serviceName || 'app',
    templateName: detail?.name,
    repository: repository.trim(),
    network: network.trim() || 'bridge',
    privileged,
    restart,
    webui: webui.trim(),
    icon: icon.trim(),
    extraParams: extraParams.trim(),
    postArgs: postArgs.trim(),
    entries: entries.map(
      ({ kind, name: n, target, value, default: def, mode, required }) => ({
        kind,
        name: n,
        target,
        value,
        default: def,
        mode,
        required,
      }),
    ),
  });

  const switchView = async (mode: 'form' | 'yaml') => {
    setViewMode(mode);
    if (mode === 'yaml' && editedYaml === null) {
      setLoadingYaml(true);
      try {
        const r = await api.appStorePreview(buildDeployConfig());
        setPreviewYaml(r.compose);
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setLoadingYaml(false);
      }
    }
  };

  const updateEntry = (id: string, patch: Partial<EditableEntry>) => {
    setEntries((prev) => prev.map((e) => (e.id === id ? { ...e, ...patch } : e)));
    setEditedYaml(null);
  };

  const removeEntry = (id: string) => {
    setEntries((prev) => prev.filter((e) => e.id !== id));
    setEditedYaml(null);
  };

  const addCustomEntry = () => {
    const target = newEntry.target.trim();
    const val = newEntry.value.trim();
    if (!target && newEntry.kind !== 'device') return;
    if (newEntry.kind === 'device' && !val && !target) return;
    const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const label =
      newEntry.name.trim() ||
      (newEntry.kind === 'port'
        ? `Port ${target}`
        : newEntry.kind === 'path'
          ? `Path ${target}`
          : newEntry.kind === 'device'
            ? `Device ${val || target}`
            : target);
    setEntries((prev) => [
      ...prev,
      {
        id,
        kind: newEntry.kind,
        name: label,
        target: target || val,
        value: val,
        default: val,
        mode:
          newEntry.kind === 'port'
            ? newEntry.mode || 'tcp'
            : newEntry.kind === 'path'
              ? newEntry.mode || 'rw'
              : '',
        description: 'Custom entry',
        display: 'always',
        advanced: false,
        required: false,
        secret: false,
        multiline: false,
        custom: true,
      },
    ]);
    setEditedYaml(null);
    setNewEntry({ kind: 'path', name: '', target: '', value: '', mode: 'rw' });
    setAddingEntry(false);
  };

  const isEntryVisible = (e: EditableEntry) =>
    advancedView || !e.advanced || (e.required && !e.value.trim());
  const hiddenCount = entries.filter((e) => !isEntryVisible(e)).length;

  const ports = entries.filter((e) => e.kind === 'port' && isEntryVisible(e));
  const paths = entries.filter((e) => e.kind === 'path' && isEntryVisible(e));
  const envs = entries.filter((e) => e.kind === 'env' && isEntryVisible(e));
  const devices = entries.filter((e) => e.kind === 'device' && isEntryVisible(e));
  const labels = entries.filter((e) => e.kind === 'label' && isEntryVisible(e));

  const missing =
    editedYaml === null ? entries.filter((e) => e.required && !e.value.trim()) : [];
  const isHostNet =
    network.toLowerCase() === 'host' || network.toLowerCase() === 'none';

  const deployStack = async (id: string) => {
    const signal = unmountAbortRef.current?.signal;
    const { job } = await api.stackAction(id, 'up');
    const tid = toast({
      title: `Bringing ${id} up…`,
      body: 'docker compose up -d',
      tone: 'info',
      duration: 0,
    });
    try {
      await api.waitStackJob(
        job,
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
        body: 'Container is starting.',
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

  const submit = async () => {
    if (!detail) return;
    setBusy(true);
    setErr(null);
    try {
      const cfg = buildDeployConfig();
      if (editedYaml === null && !cfg.repository) {
        throw new Error('Repository (Docker image) is required');
      }
      if (missing.length) {
        throw new Error(
          `Missing required settings: ${missing.map((m) => m.name || m.target).join(', ')}`,
        );
      }
      const r = await api.stackCreate({
        name: name.trim(),
        templateId: detail.id,
        unraidConfig: cfg,
        compose: editedYaml ?? undefined,
      });
      if (!r.id) throw new Error('Unexpected server response');
      if (deploy) await deployStack(r.id);
      else toast.success(`${detail.name} stack created`, 'Open the stack and press Up when ready.');
      onClose();
      onInstalled();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(templateId)}
      onClose={onClose}
      size="xl"
      title={detail ? `Install ${detail.name}` : 'Install template'}
      description={detail ? `${detail.author} · ${detail.categoryLabel}` : undefined}
      icon={
        detail ? (
          <AppIcon icon={icon || detail.icon} name={detail.name} size="sm" />
        ) : (
          <Boxes />
        )
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            form="unraid-install-form"
            loading={busy}
            disabled={
              busy ||
              loading ||
              !detail ||
              !name.trim() ||
              (!editedYaml && (!repository.trim() || missing.length > 0))
            }
          >
            {deploy ? 'Apply & start' : 'Save stack'}
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="space-y-3 py-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : err && !detail ? (
        <p className="text-sm text-danger" role="alert">
          {err}
        </p>
      ) : detail ? (
        <form
          id="unraid-install-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              !busy &&
              !loading &&
              detail &&
              name.trim() &&
              (editedYaml || (repository.trim() && missing.length === 0))
            ) {
              void submit();
            }
          }}
          noValidate
          className="space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface-2 px-3.5 py-2.5">
            <Segmented
              label="Editor mode"
              value={viewMode}
              onChange={(v) => void switchView(v)}
              options={[
                { value: 'form', label: 'Unraid settings', icon: <SlidersHorizontal /> },
                { value: 'yaml', label: 'Compose YAML', icon: <FileCode /> },
              ]}
            />
            {viewMode === 'form' && (
              <div className="flex items-center gap-2.5">
                {!advancedView && hiddenCount > 0 && (
                  <span className="text-xs text-subtle">{hiddenCount} advanced hidden</span>
                )}
                <Switch
                  checked={advancedView}
                  onChange={setAdvancedView}
                  label="Advanced View"
                />
              </div>
            )}
          </div>

          {err && (
            <p
              className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger"
              role="alert"
            >
              {err}
            </p>
          )}

          {detail.requires && (
            <div className="flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn/5 p-3 text-xs text-muted">
              <TriangleAlert className="mt-0.5 size-4 flex-none text-warn" aria-hidden />
              <div>
                <p className="font-medium text-ink">Requirements</p>
                <p className="mt-0.5 whitespace-pre-line leading-relaxed">{detail.requires}</p>
              </div>
            </div>
          )}

          {detail.caComment && (
            <div className="flex items-start gap-2.5 rounded-xl border border-info/30 bg-info/5 p-3 text-xs text-muted">
              <Info className="mt-0.5 size-4 flex-none text-info" aria-hidden />
              <div>
                <p className="font-medium text-ink">Maintainer note</p>
                <p className="mt-0.5 whitespace-pre-line leading-relaxed">{detail.caComment}</p>
              </div>
            </div>
          )}

          {viewMode === 'yaml' ? (
            <Field
              label="docker-compose.yml"
              hint={
                editedYaml !== null
                  ? 'Custom YAML edits active — reset to regenerate from the Unraid settings form.'
                  : 'Generated directly from your Unraid template settings. You can edit any line before applying.'
              }
            >
              <div>
                {loadingYaml ? (
                  <Skeleton className="h-72 w-full" />
                ) : (
                  <textarea
                    className="input min-h-80 w-full resize-y font-mono text-xs leading-relaxed"
                    value={editedYaml ?? previewYaml}
                    onChange={(e) => setEditedYaml(e.target.value)}
                    spellCheck={false}
                    aria-label="Generated docker-compose.yml"
                  />
                )}
                {editedYaml !== null && (
                  <div className="mt-2 flex justify-end">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditedYaml(null);
                        void switchView('yaml');
                      }}
                    >
                      Reset to form settings
                    </Button>
                  </div>
                )}
              </div>
            </Field>
          ) : (
            <div className="space-y-5">
              <div className="space-y-3.5 rounded-xl border border-line bg-surface-2/60 p-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-subtle">
                  Container settings
                </p>
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <Field
                    label="Name"
                    hint="Container & stack name (lowercase, numbers, dashes)."
                  >
                    <input
                      className="input font-mono text-xs"
                      value={name}
                      onChange={(e) => {
                        setName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-'));
                        setEditedYaml(null);
                      }}
                      placeholder="my-app"
                      autoFocus
                    />
                  </Field>

                  <Field
                    label="Network Type"
                    hint="Uses your server’s Docker networks (custom networks join as external)."
                  >
                    <select
                      className="input font-mono text-xs"
                      value={network}
                      onChange={(e) => {
                        setNetwork(e.target.value);
                        setEditedYaml(null);
                      }}
                    >
                      {networkOptions.map((n) => (
                        <option key={n} value={n}>
                          {n === 'bridge'
                            ? 'bridge (default)'
                            : n === 'host'
                              ? 'host'
                              : n === 'none'
                                ? 'none'
                                : `Custom: ${n}`}
                        </option>
                      ))}
                    </select>
                  </Field>

                  <Field
                    label="Repository"
                    className="sm:col-span-2"
                    hint={
                      detail.branches.length
                        ? 'Pick a branch tag below or edit the Docker image directly.'
                        : 'Docker image repository and tag.'
                    }
                  >
                    <div>
                      <input
                        className="input font-mono text-xs"
                        value={repository}
                        onChange={(e) => {
                          setRepository(e.target.value);
                          setEditedYaml(null);
                        }}
                        placeholder="ghcr.io/org/image:latest"
                      />
                      {detail.branches.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {detail.branches.map((b) => {
                            const img = replaceImageTag(detail.repository, b.tag);
                            return (
                              <button
                                key={b.tag}
                                type="button"
                                aria-pressed={repository === img}
                                onClick={() => {
                                  setRepository(img);
                                  setEditedYaml(null);
                                }}
                                className={cn(
                                  'btn btn-sm font-mono',
                                  repository === img ? 'btn-primary' : 'btn-ghost',
                                )}
                                title={b.description || b.tag}
                              >
                                :{b.tag}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </Field>
                </div>

                {advancedView && (
                  <div className="grid grid-cols-1 gap-3.5 border-t border-line pt-3.5 sm:grid-cols-2">
                    <Field
                      label="WebUI"
                      optional
                      hint="Template URL opened from Docker list, e.g. http://[IP]:[PORT:8080]/"
                    >
                      <input
                        className="input font-mono text-xs"
                        value={webui}
                        onChange={(e) => {
                          setWebui(e.target.value);
                          setEditedYaml(null);
                        }}
                        placeholder="http://[IP]:[PORT:8080]/"
                      />
                    </Field>
                    <Field label="Restart policy">
                      <select
                        className="input text-xs"
                        value={restart}
                        onChange={(e) => {
                          setRestart(e.target.value);
                          setEditedYaml(null);
                        }}
                      >
                        {RESTART_POLICIES.map((p) => (
                          <option key={p.value} value={p.value}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field
                      label="Extra Parameters"
                      optional
                      hint="Docker flags like --gpus=all --shm-size=2g --cap-add=NET_ADMIN"
                    >
                      <input
                        className="input font-mono text-xs"
                        value={extraParams}
                        onChange={(e) => {
                          setExtraParams(e.target.value);
                          setEditedYaml(null);
                        }}
                        placeholder="--shm-size=1g"
                      />
                    </Field>
                    <Field
                      label="Post Arguments"
                      optional
                      hint="Command arguments appended after the container entrypoint."
                    >
                      <input
                        className="input font-mono text-xs"
                        value={postArgs}
                        onChange={(e) => {
                          setPostArgs(e.target.value);
                          setEditedYaml(null);
                        }}
                      />
                    </Field>
                    <Field label="Icon URL" optional className="sm:col-span-2">
                      <input
                        className="input font-mono text-xs"
                        value={icon}
                        onChange={(e) => {
                          setIcon(e.target.value);
                          setEditedYaml(null);
                        }}
                        placeholder="https://…"
                      />
                    </Field>
                    <div className="sm:col-span-2">
                      <Switch
                        checked={privileged}
                        onChange={(v) => {
                          setPrivileged(v);
                          setEditedYaml(null);
                        }}
                        label="Privileged"
                        description="Grants extended container privileges on the host (only enable if required by the app)."
                      />
                    </div>
                  </div>
                )}
              </div>

              {ports.length > 0 && (
                <SectionBlock icon={<Network />} title="Ports" count={ports.length}>
                  {isHostNet && (
                    <p className="rounded-lg border border-info/30 bg-info/5 px-3 py-2 text-xs text-muted">
                      Network is set to <code className="font-mono">{network}</code> — container
                      ports bind directly on the host, so port mappings below are omitted from
                      Compose.
                    </p>
                  )}
                  <div className="space-y-3">
                    {ports.map((e) => (
                      <div
                        key={e.id}
                        className="rounded-xl border border-line bg-surface-2/50 p-3"
                      >
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                            <span>{e.name}</span>
                            <Badge className="font-mono text-[10px]">
                              Container {e.target}/{e.mode || 'tcp'}
                            </Badge>
                            {e.required && <Badge tone="warn">Required</Badge>}
                          </div>
                          {(!e.required || e.custom) && (
                            <button
                              type="button"
                              className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-danger"
                              onClick={() => removeEntry(e.id)}
                              title="Remove port"
                              aria-label={`Remove ${e.name}`}
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          )}
                        </div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_110px]">
                          <input
                            id={`tpl-port-${e.id}`}
                            name={`port-${e.id}`}
                            inputMode="numeric"
                            className="input font-mono text-xs"
                            value={e.value}
                            onChange={(ev) => updateEntry(e.id, { value: ev.target.value })}
                            placeholder={e.default || e.target}
                            disabled={isHostNet}
                            aria-label={`${e.name} host port`}
                          />
                          <select
                            id={`tpl-proto-${e.id}`}
                            name={`proto-${e.id}`}
                            className="input font-mono text-xs"
                            value={e.mode || 'tcp'}
                            onChange={(ev) => updateEntry(e.id, { mode: ev.target.value })}
                            disabled={isHostNet}
                            aria-label={`${e.name} protocol`}
                          >
                            <option value="tcp">TCP</option>
                            <option value="udp">UDP</option>
                          </select>
                        </div>
                        {e.description && (
                          <p className="mt-1.5 text-[11px] text-subtle">{e.description}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </SectionBlock>
              )}

              {paths.length > 0 && (
                <SectionBlock icon={<Folder />} title="Paths & Volumes" count={paths.length}>
                  <div className="space-y-3">
                    {paths.map((e) => (
                      <div
                        key={e.id}
                        className="rounded-xl border border-line bg-surface-2/50 p-3"
                      >
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                            <span>{e.name}</span>
                            <Badge className="font-mono text-[10px]">→ {e.target}</Badge>
                            {e.required && <Badge tone="warn">Required</Badge>}
                          </div>
                          {(!e.required || e.custom) && (
                            <button
                              type="button"
                              className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-danger"
                              onClick={() => removeEntry(e.id)}
                              title="Remove path"
                              aria-label={`Remove ${e.name}`}
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          )}
                        </div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_180px]">
                          <input
                            id={`tpl-path-${e.id}`}
                            name={`path-${e.id}`}
                            className="input font-mono text-xs"
                            value={e.value}
                            onChange={(ev) => updateEntry(e.id, { value: ev.target.value })}
                            placeholder={e.default || '/mnt/user/...'}
                            aria-label={`${e.name} host path`}
                          />
                          <select
                            id={`tpl-mode-${e.id}`}
                            name={`mode-${e.id}`}
                            className="input text-xs"
                            value={
                              PATH_MODES.some((m) => m.value === (e.mode || 'rw'))
                                ? e.mode || 'rw'
                                : 'rw'
                            }
                            onChange={(ev) => updateEntry(e.id, { mode: ev.target.value })}
                            aria-label={`${e.name} access mode`}
                          >
                            {PATH_MODES.map((m) => (
                              <option key={m.value} value={m.value}>
                                {m.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        {advancedView && (
                          <div className="mt-2 flex items-center gap-2 text-xs">
                            <span className="text-subtle">Container path:</span>
                            <input
                              id={`tpl-cpath-${e.id}`}
                              name={`cpath-${e.id}`}
                              className="input h-8 flex-1 font-mono text-xs"
                              value={e.target}
                              onChange={(ev) => updateEntry(e.id, { target: ev.target.value })}
                              aria-label={`${e.name} container path`}
                            />
                          </div>
                        )}
                        {e.description && (
                          <p className="mt-1.5 text-[11px] text-subtle">{e.description}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </SectionBlock>
              )}

              {envs.length > 0 && (
                <SectionBlock icon={<Terminal />} title="Environment Variables" count={envs.length}>
                  <div className="space-y-3">
                    {envs.map((e) => {
                      const showSecret = !e.secret || Boolean(revealed[e.id]);
                      return (
                        <div
                          key={e.id}
                          className="rounded-xl border border-line bg-surface-2/50 p-3"
                        >
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                              <span>{e.name}</span>
                              <Badge className="font-mono text-[10px]">{e.target}</Badge>
                              {e.required && <Badge tone="warn">Required</Badge>}
                            </div>
                            <div className="flex items-center gap-1">
                              {e.secret && (
                                <button
                                  type="button"
                                  className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-ink"
                                  onClick={() => setRevealed((r) => ({ ...r, [e.id]: !r[e.id] }))}
                                  title={showSecret ? 'Hide value' : 'Reveal value'}
                                  aria-pressed={showSecret}
                                  aria-label={`Show ${e.name}`}
                                >
                                  {showSecret ? (
                                    <EyeOff className="size-3.5" />
                                  ) : (
                                    <Eye className="size-3.5" />
                                  )}
                                </button>
                              )}
                              {(!e.required || e.custom) && (
                                <button
                                  type="button"
                                  className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-danger"
                                  onClick={() => removeEntry(e.id)}
                                  title="Remove variable"
                                  aria-label={`Remove ${e.name}`}
                                >
                                  <Trash2 className="size-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                          {e.multiline ? (
                            <textarea
                              id={`tpl-env-${e.id}`}
                              name={`env-${e.id}`}
                              className="input min-h-20 w-full font-mono text-xs"
                              value={e.value}
                              onChange={(ev) => updateEntry(e.id, { value: ev.target.value })}
                              placeholder={e.default || ''}
                              aria-label={e.name}
                            />
                          ) : (
                            <input
                              id={`tpl-env-${e.id}`}
                              name={`env-${e.id}`}
                              className="input font-mono text-xs"
                              type={showSecret ? 'text' : 'password'}
                              value={e.value}
                              onChange={(ev) => updateEntry(e.id, { value: ev.target.value })}
                              placeholder={e.default || ''}
                              autoComplete={e.secret ? 'section-template new-password' : 'off'}
                              aria-label={e.name}
                            />
                          )}
                          {e.description && (
                            <p className="mt-1.5 text-[11px] text-subtle">{e.description}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </SectionBlock>
              )}

              {devices.length > 0 && (
                <SectionBlock icon={<Plug />} title="Devices" count={devices.length}>
                  <div className="space-y-2.5">
                    {devices.map((e) => (
                      <div
                        key={e.id}
                        className="rounded-xl border border-line bg-surface-2/50 p-3"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium">
                          <span>{e.name}</span>
                          {(!e.required || e.custom) && (
                            <button
                              type="button"
                              className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-danger"
                              onClick={() => removeEntry(e.id)}
                              title="Remove device"
                              aria-label={`Remove ${e.name}`}
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          )}
                        </div>
                        <input
                          id={`tpl-dev-${e.id}`}
                          name={`dev-${e.id}`}
                          className="input font-mono text-xs"
                          value={e.value}
                          onChange={(ev) => updateEntry(e.id, { value: ev.target.value })}
                          placeholder="/dev/dri"
                          aria-label={e.name}
                        />
                        {e.description && (
                          <p className="mt-1.5 text-[11px] text-subtle">{e.description}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </SectionBlock>
              )}

              {labels.length > 0 && (
                <SectionBlock icon={<Tag />} title="Labels" count={labels.length}>
                  <div className="space-y-2.5">
                    {labels.map((e) => (
                      <div
                        key={e.id}
                        className="rounded-xl border border-line bg-surface-2/50 p-3"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium">
                          <span className="font-mono">{e.target}</span>
                          <button
                            type="button"
                            className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-2 hover:text-danger"
                            onClick={() => removeEntry(e.id)}
                            title="Remove label"
                            aria-label={`Remove ${e.target}`}
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                        <input
                          id={`tpl-lbl-${e.id}`}
                          name={`lbl-${e.id}`}
                          className="input font-mono text-xs"
                          value={e.value}
                          onChange={(ev) => updateEntry(e.id, { value: ev.target.value })}
                          aria-label={e.target}
                        />
                      </div>
                    ))}
                  </div>
                </SectionBlock>
              )}

              {addingEntry ? (
                <div className="space-y-3 rounded-xl border border-accent/35 bg-surface-2 p-4">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold uppercase tracking-wider text-accent">
                      Add configuration
                    </p>
                    <Button size="sm" variant="ghost" onClick={() => setAddingEntry(false)}>
                      Cancel
                    </Button>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Config Type">
                      <select
                        className="input text-xs"
                        value={newEntry.kind}
                        onChange={(e) => {
                          const k = e.target.value as UnraidConfigKind;
                          setNewEntry((s) => ({
                            ...s,
                            kind: k,
                            mode: k === 'port' ? 'tcp' : k === 'path' ? 'rw' : '',
                          }));
                        }}
                      >
                        <option value="path">Path (Volume mount)</option>
                        <option value="port">Port</option>
                        <option value="env">Variable (Env)</option>
                        <option value="device">Device (/dev/...)</option>
                        <option value="label">Label</option>
                      </select>
                    </Field>
                    <Field label="Name" optional>
                      <input
                        className="input text-xs"
                        value={newEntry.name}
                        onChange={(e) => setNewEntry((s) => ({ ...s, name: e.target.value }))}
                        placeholder="e.g. Media Library"
                      />
                    </Field>
                    <Field
                      label={
                        newEntry.kind === 'port'
                          ? 'Container Port'
                          : newEntry.kind === 'path'
                            ? 'Container Path'
                            : newEntry.kind === 'device'
                              ? 'Device Path'
                              : 'Key'
                      }
                    >
                      <input
                        className="input font-mono text-xs"
                        value={newEntry.target}
                        onChange={(e) => setNewEntry((s) => ({ ...s, target: e.target.value }))}
                        placeholder={
                          newEntry.kind === 'port'
                            ? '8080'
                            : newEntry.kind === 'path'
                              ? '/media'
                              : newEntry.kind === 'device'
                                ? '/dev/dri'
                                : 'MY_VAR'
                        }
                      />
                    </Field>
                    <Field
                      label={
                        newEntry.kind === 'port'
                          ? 'Host Port'
                          : newEntry.kind === 'path'
                            ? 'Host Path'
                            : newEntry.kind === 'device'
                              ? 'Host Device (optional)'
                              : 'Value'
                      }
                    >
                      <input
                        className="input font-mono text-xs"
                        value={newEntry.value}
                        onChange={(e) => setNewEntry((s) => ({ ...s, value: e.target.value }))}
                        placeholder={
                          newEntry.kind === 'port'
                            ? '8080'
                            : newEntry.kind === 'path'
                              ? '/mnt/user/media'
                              : newEntry.kind === 'device'
                                ? '/dev/dri'
                                : 'value'
                        }
                      />
                    </Field>
                    {(newEntry.kind === 'port' || newEntry.kind === 'path') && (
                      <Field label={newEntry.kind === 'port' ? 'Protocol' : 'Access Mode'}>
                        <select
                          className="input text-xs"
                          value={newEntry.mode}
                          onChange={(e) => setNewEntry((s) => ({ ...s, mode: e.target.value }))}
                        >
                          {newEntry.kind === 'port' ? (
                            <>
                              <option value="tcp">TCP</option>
                              <option value="udp">UDP</option>
                            </>
                          ) : (
                            PATH_MODES.map((m) => (
                              <option key={m.value} value={m.value}>
                                {m.label}
                              </option>
                            ))
                          )}
                        </select>
                      </Field>
                    )}
                  </div>
                  <div className="flex justify-end">
                    <Button size="sm" variant="primary" icon={<Plus />} onClick={addCustomEntry}>
                      Add to template
                    </Button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  aria-expanded={addingEntry}
                  onClick={() => setAddingEntry(true)}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong px-4 py-2.5 text-xs font-medium text-muted transition hover:border-accent hover:bg-surface-2 hover:text-ink"
                >
                  <Plus className="size-3.5" aria-hidden />
                  Add another Path, Port, Variable, Device, or Label
                </button>
              )}
            </div>
          )}

          <div className="border-t border-line pt-3">
            <Switch
              checked={deploy}
              onChange={setDeploy}
              label="Bring it up right away"
              description="Runs docker compose up -d as soon as the stack is saved."
            />
          </div>
        </form>
      ) : null}
    </Modal>
  );
}

function SectionBlock({
  icon,
  title,
  count,
  children,
}: {
  icon: ReactNode;
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-subtle [&>svg]:size-3.5">
        {icon}
        <span>{title}</span>
        <span className="rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium tabular text-muted">
          {count}
        </span>
      </div>
      {children}
    </div>
  );
}

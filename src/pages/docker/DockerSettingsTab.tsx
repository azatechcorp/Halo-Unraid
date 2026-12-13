import { useEffect, useState } from 'react';
import {
  api,
  type AutoUpdateConfig,
  type BuildCachePruneMode,
  type ContainerPruneMode,
  type DockerDiagnostics,
  type DockerPrunePolicy,
  type DockerRegistry,
  type DockerRegistryTestResult,
  type DockerSettings,
  type ImagePruneMode,
  type NetworkPruneMode,
  type UpdateRegistryMode,
  type VolumePruneMode,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { ago, bytes, cn, dateTime, duration } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  Activity,
  Check,
  Clock,
  Container as ContainerIcon,
  Cpu,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  HeartPulse,
  KeyRound,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  Settings,
  ShieldCheck,
  Stethoscope,
  Timer,
  Trash2,
  TriangleAlert,
  Zap,
} from '@/components/icons';

type SettingsSection = 'docker' | 'automations' | 'diagnostics';

interface DockerSettingsTabProps {
  initialSection?: SettingsSection;
}

function CronInline({
  value,
  description,
  next,
  disabled,
  onChange,
}: {
  value: string;
  description: string;
  next: string | null;
  disabled: boolean;
  onChange: (nextCron: string) => void;
}) {
  const [editing, setEditing] = useState(false);

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-subtle">
      <Clock className="size-3.5 flex-none text-subtle" aria-hidden />
      {editing && !disabled ? (
        <div className="flex items-center gap-1.5">
          <input
            id="docker-cron-schedule"
            name="cronSchedule"
            aria-label="Cron schedule"
            className="input !min-h-7 w-40 !px-2 !py-0.5 font-mono !text-xs"
            value={value}
            autoFocus
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="0 */6 * * *"
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' || e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
              }
            }}
            onBlur={() => setEditing(false)}
          />
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => setEditing(true)}
          className="inline-flex min-h-6 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left transition hover:bg-surface-2 hover:text-ink disabled:cursor-default disabled:hover:bg-transparent"
          title={disabled ? undefined : 'Click to edit cron schedule'}
        >
          <span>Schedule:</span>
          <code className="font-mono text-ink/90">{value}</code>
          {!disabled && <Pencil className="size-3 text-subtle" aria-hidden />}
        </button>
      )}
      <span className="text-subtle">· {description}</span>
      {next && <span className="text-subtle">· Next {ago(next)}</span>}
    </div>
  );
}

export function DockerSettingsTab({ initialSection }: DockerSettingsTabProps) {
  const { can } = useAuth();
  const admin = can('admin');
  const operator = can('operator');
  const [section, setSection] = useState<SettingsSection>(initialSection ?? 'docker');

  useEffect(() => {
    if (initialSection) setSection(initialSection);
  }, [initialSection]);

  const sectionOptions: { value: SettingsSection; label: string; icon: React.ReactNode }[] = [
    { value: 'docker', label: 'Docker & Prune', icon: <Settings /> },
    { value: 'automations', label: 'Automations', icon: <Zap /> },
    ...(admin
      ? [{ value: 'diagnostics' as const, label: 'Diagnostics', icon: <Stethoscope /> }]
      : []),
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Docker settings section"
          value={section}
          onChange={setSection}
          options={sectionOptions}
        />
      </div>

      {section === 'docker' && <DockerPruneSection admin={admin} />}
      {section === 'automations' && <AutomationsSection admin={admin} operator={operator} />}
      {section === 'diagnostics' && admin && <DiagnosticsSection />}
    </div>
  );
}

const REGISTRY_PRESETS = [
  { id: '', label: 'Docker Hub (docker.io)', name: 'Docker Hub', url: 'docker.io' },
  { id: 'ghcr.io', label: 'GitHub Container Registry (ghcr.io)', name: 'GitHub (GHCR)', url: 'ghcr.io' },
  { id: 'lscr.io', label: 'LinuxServer (lscr.io)', name: 'LinuxServer', url: 'lscr.io' },
  { id: 'quay.io', label: 'Quay (quay.io)', name: 'Quay.io', url: 'quay.io' },
  { id: 'registry.gitlab.com', label: 'GitLab (registry.gitlab.com)', name: 'GitLab', url: 'registry.gitlab.com' },
] as const;

/* ================================================= Section 1: Docker & Prune */
function DockerPruneSection({ admin }: { admin: boolean }) {
  const { data, error, refresh } = useResource('docker-settings', api.dockerSettings, {
    interval: 30_000,
  });
  const toast = useToast();
  const confirm = useConfirm();

  const [general, setGeneral] = useState<DockerSettings['general'] | null>(null);
  const [prune, setPrune] = useState<DockerPrunePolicy | null>(null);
  const [customRegMode, setCustomRegMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [regModal, setRegModal] = useState<{ open: boolean; editing: DockerRegistry | null }>({
    open: false,
    editing: null,
  });
  const [testingId, setTestingId] = useState<string | null>(null);

  useEffect(() => {
    if (data && !general) {
      setGeneral({ ...data.general });
      setPrune(structuredClone(data.prune));
      const known = new Set<string>([
        ...REGISTRY_PRESETS.map((p) => p.id),
        ...(data.registries ?? []).map((r) => r.url),
      ]);
      setCustomRegMode(Boolean(data.general.defaultRegistry && !known.has(data.general.defaultRegistry)));
    }
  }, [data, general]);

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  if (!data || !general || !prune) {
    return (
      <Card>
        <div className="p-6">
          <Skeleton className="h-56" />
        </div>
      </Card>
    );
  }

  const registries = data.registries ?? [];
  const presetIds = new Set<string>(REGISTRY_PRESETS.map((p) => p.id));
  const customSavedRegs = registries.filter((r) => !presetIds.has(r.url) && r.url !== 'docker.io');
  const selectOptions = [
    ...REGISTRY_PRESETS.map((p) => ({ value: p.id, label: p.label })),
    ...customSavedRegs.map((r) => ({ value: r.url, label: `${r.name} (${r.url})` })),
  ];
  const regSelectValue =
    customRegMode || !selectOptions.some((o) => o.value === general.defaultRegistry)
      ? '__custom__'
      : general.defaultRegistry;

  const dirty =
    JSON.stringify(general) !== JSON.stringify(data.general) ||
    JSON.stringify(prune) !== JSON.stringify(data.prune);

  const save = async () => {
    setSaving(true);
    try {
      const updated = await toast.promise(api.dockerSettingsSave({ general, prune }), {
        loading: 'Saving Docker settings…',
        success: 'Docker settings saved',
        error: 'Couldn’t save Docker settings',
      });
      setGeneral({ ...updated.general });
      setPrune(structuredClone(updated.prune));
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setSaving(false);
    }
  };

  const setDefaultFromRow = async (reg: DockerRegistry) => {
    setSaving(true);
    try {
      const nextDefault = reg.url === 'docker.io' ? '' : reg.url;
      const updated = await toast.promise(
        api.dockerSettingsSave({ general: { defaultRegistry: nextDefault } }),
        {
          loading: `Switching default registry to ${reg.name}…`,
          success: `Default registry set to ${reg.name}`,
          error: 'Couldn’t update default registry',
        },
      );
      setGeneral({ ...updated.general });
      setCustomRegMode(false);
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setSaving(false);
    }
  };

  const removeRegistry = async (reg: DockerRegistry) => {
    const ok = await confirm({
      title: `Remove ${reg.name}?`,
      body: `Removes saved credentials and configuration for ${reg.url}. Existing containers and images are unaffected.`,
      confirmText: 'Remove registry',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    try {
      const updated = await toast.promise(api.dockerRegistryDelete(reg.id), {
        loading: `Removing ${reg.name}…`,
        success: `${reg.name} removed`,
        error: `Couldn’t remove ${reg.name}`,
      });
      setGeneral({ ...updated.general });
      await refresh();
    } catch {
      // Toast displayed
    }
  };

  const testSavedRegistry = async (reg: DockerRegistry) => {
    setTestingId(reg.id);
    try {
      const res = await api.dockerRegistryTest({ id: reg.id });
      if (res.ok) toast.success(`${reg.name} reachable`, res.message);
      else toast.error(`${reg.name} check failed`, res.message);
    } catch (e) {
      toast.error(`Couldn’t test ${reg.name}`, (e as Error).message);
    } finally {
      setTestingId(null);
    }
  };

  const runPruneNow = async () => {
    const ok = await confirm({
      title: 'Run Docker prune now?',
      body: 'Applies your selected prune rules (containers, images, volumes, networks, build cache) right away. Deleted resources cannot be recovered.',
      confirmText: 'Prune now',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    setPruning(true);
    try {
      const res = await toast.promise(api.dockerPrune(prune), {
        loading: 'Pruning Docker resources…',
        success: (r) =>
          r.reclaimedBytes > 0
            ? `Prune complete · ${bytes(r.reclaimedBytes)} reclaimed`
            : 'Prune complete · nothing to reclaim',
        error: 'Docker prune failed',
      });
      if (res.errors.length > 0) {
        toast.warning('Some prune steps reported warnings', res.errors.join(' · '));
      }
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setPruning(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* General Docker Options (matching Arcane Settings -> Docker top card) */}
      <Card>
        <CardHeader
          title="Docker options"
          icon={<ContainerIcon />}
          eyebrow="Engine & links"
          actions={
            <div className="flex items-center gap-2">
              {admin && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Save />}
                  loading={saving}
                  disabled={!dirty}
                  onClick={() => void save()}
                >
                  Save changes
                </Button>
              )}
            </div>
          }
        />

        <div className="divide-y divide-line">
          <div className="flex flex-col gap-3 py-4 first:pt-0 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 max-w-xl">
              <label htmlFor="docker-default-reg" className="block text-sm font-medium">
                Docker Registry
              </label>
              <p className="mt-0.5 text-xs text-subtle">
                Default registry used when pulling or creating containers with unqualified image
                names (e.g. <code className="font-mono">my-app:latest</code>). Leave on Docker Hub
                for standard behavior.
              </p>
            </div>
            <div className="flex w-full flex-col gap-2 sm:w-72">
              <select
                id="docker-default-reg"
                className="input w-full"
                value={regSelectValue}
                disabled={!admin}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === '__custom__') {
                    setCustomRegMode(true);
                    if (!general.defaultRegistry || presetIds.has(general.defaultRegistry)) {
                      setGeneral({ ...general, defaultRegistry: '' });
                    }
                  } else {
                    setCustomRegMode(false);
                    setGeneral({ ...general, defaultRegistry: val });
                  }
                }}
              >
                {selectOptions.map((o) => (
                  <option key={o.value || 'dockerhub'} value={o.value}>
                    {o.label}
                  </option>
                ))}
                <option value="__custom__">Custom registry…</option>
              </select>
              {regSelectValue === '__custom__' && (
                <input
                  aria-label="Custom Docker registry host"
                  className="input w-full font-mono text-sm"
                  value={general.defaultRegistry}
                  disabled={!admin}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="registry.local:5000"
                  onChange={(e) => setGeneral({ ...general, defaultRegistry: e.target.value })}
                />
              )}
            </div>
          </div>

          <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 max-w-xl">
              <label htmlFor="docker-update-reg" className="block text-sm font-medium">
                Update Check Registry
              </label>
              <p className="mt-0.5 text-xs text-subtle">
                Registry preference when checking whether container images have a newer digest. Auto
                follows the registry each image was pulled from.
              </p>
            </div>
            <select
              id="docker-update-reg"
              className="input w-full sm:w-72"
              value={general.updateCheckRegistry}
              disabled={!admin}
              onChange={(e) =>
                setGeneral({
                  ...general,
                  updateCheckRegistry: e.target.value as UpdateRegistryMode,
                })
              }
            >
              <option value="auto">Auto</option>
              <option value="default">Default Docker Registry</option>
              <option value="dockerhub">Docker Hub</option>
              <option value="ghcr">GitHub (ghcr.io)</option>
            </select>
          </div>

          <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 max-w-xl">
              <label htmlFor="docker-base-url" className="block text-sm font-medium">
                Base Server URL
              </label>
              <p className="mt-0.5 text-xs text-subtle">
                The base URL for your Docker host. Used when opening containers from service links.
                Leave empty to use the detected Unraid host IP.
              </p>
            </div>
            <input
              id="docker-base-url"
              type="url"
              className="input w-full sm:w-72 font-mono text-sm"
              value={general.baseServerUrl}
              disabled={!admin}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="http://localhost"
              onChange={(e) => setGeneral({ ...general, baseServerUrl: e.target.value })}
            />
          </div>

          <div className="py-4">
            <Switch
              checked={general.autoInjectEnv}
              onChange={(v) => setGeneral({ ...general, autoInjectEnv: v })}
              disabled={!admin}
              label="Auto Inject Env Variables"
              description="Automatically inject Halo shared stack variables into managed Docker Compose runs."
            />
          </div>

          {/* Saved & Authenticated Container Registries */}
          <div className="pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 max-w-xl">
                <p className="text-sm font-medium">Container Registries</p>
                <p className="mt-0.5 text-xs text-subtle">
                  Add private or custom registries with credentials. Used automatically for image
                  pulls, digest checks, Compose stacks, and image builds/pushes.
                </p>
              </div>
              {admin && (
                <Button
                  size="sm"
                  icon={<Plus />}
                  onClick={() => setRegModal({ open: true, editing: null })}
                >
                  Add registry
                </Button>
              )}
            </div>

            {registries.length > 0 && (
              <ul className="mt-3 divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface-2/40">
                {registries.map((reg) => (
                  <li
                    key={reg.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span
                        className="grid size-8 flex-none place-items-center rounded-lg border border-line bg-surface-2 text-accent"
                        aria-hidden
                      >
                        <Globe className="size-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-medium text-ink">{reg.name}</span>
                          {reg.isDefault && <Badge tone="accent">Default</Badge>}
                          {reg.insecure && <Badge tone="warn">HTTP</Badge>}
                        </div>
                        <p className="truncate font-mono text-xs text-subtle">
                          {reg.url}
                          {reg.username ? ` · ${reg.username}` : ''}
                          {reg.passwordSet ? ` · token ${reg.passwordHint}` : ' · anonymous'}
                        </p>
                      </div>
                    </div>
                    {admin && (
                      <div className="flex flex-wrap items-center gap-1">
                        {!reg.isDefault && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Check />}
                            disabled={saving}
                            onClick={() => void setDefaultFromRow(reg)}
                          >
                            Set default
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={testingId === reg.id}
                          onClick={() => void testSavedRegistry(reg)}
                        >
                          Test
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          iconOnly
                          icon={<Pencil />}
                          onClick={() => setRegModal({ open: true, editing: reg })}
                        >
                          Edit {reg.name}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          iconOnly
                          icon={<Trash2 />}
                          onClick={() => void removeRegistry(reg)}
                        >
                          Remove {reg.name}
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Card>

      <RegistryModal
        open={regModal.open}
        editing={regModal.editing}
        onClose={() => setRegModal({ open: false, editing: null })}
        onSaved={(updated) => {
          setGeneral({ ...updated.general });
          setCustomRegMode(false);
          setRegModal({ open: false, editing: null });
          void refresh();
        }}
      />

      {/* Prune Options (matching Arcane Settings -> Docker -> Prune Options) */}
      <Card>
        <CardHeader
          title="Prune Options"
          icon={<Trash2 />}
          actions={
            admin && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  icon={<Trash2 />}
                  loading={pruning}
                  onClick={() => void runPruneNow()}
                >
                  Prune now
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Save />}
                  loading={saving}
                  disabled={!dirty}
                  onClick={() => void save()}
                >
                  Save
                </Button>
              </div>
            )
          }
        />
        <p className="-mt-2 mb-4 text-sm text-muted">
          These options define the default prune behavior. Scheduled Prune uses them, and Prune Now
          applies them immediately.
        </p>

        <div className="divide-y divide-line">
          {/* Containers */}
          <div className="space-y-3 py-4 first:pt-0">
            <div>
              <p className="text-sm font-medium">Containers</p>
              <p className="text-xs text-subtle">
                Choose whether to skip, prune stopped containers, or prune containers older than a
                threshold.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Segmented<ContainerPruneMode>
                label="Container prune mode"
                value={prune.containers.mode}
                onChange={(mode) => {
                  if (admin) setPrune({ ...prune, containers: { ...prune.containers, mode } });
                }}
                options={[
                  { value: 'none', label: 'None' },
                  { value: 'stopped', label: 'Stopped Containers' },
                  { value: 'older', label: 'Older Than' },
                ]}
              />
              {prune.containers.mode === 'older' && (
                <input
                  aria-label="Containers older than"
                  className="input !min-h-8 w-28 !py-1 font-mono text-xs"
                  value={prune.containers.olderThan}
                  disabled={!admin}
                  placeholder="24h"
                  onChange={(e) =>
                    setPrune({
                      ...prune,
                      containers: { ...prune.containers, olderThan: e.target.value },
                    })
                  }
                />
              )}
            </div>
          </div>

          {/* Images */}
          <div className="space-y-3 py-4">
            <div>
              <p className="text-sm font-medium">Images</p>
              <p className="text-xs text-subtle">
                Choose whether to prune dangling images, all unused images, or only older unused
                images.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Segmented<ImagePruneMode>
                label="Image prune mode"
                value={prune.images.mode}
                onChange={(mode) => {
                  if (admin) setPrune({ ...prune, images: { ...prune.images, mode } });
                }}
                options={[
                  { value: 'none', label: 'None' },
                  { value: 'dangling', label: 'Dangling Only' },
                  { value: 'unused', label: 'All Unused' },
                  { value: 'older', label: 'Older Than' },
                ]}
              />
              {prune.images.mode === 'older' && (
                <input
                  aria-label="Images older than"
                  className="input !min-h-8 w-28 !py-1 font-mono text-xs"
                  value={prune.images.olderThan}
                  disabled={!admin}
                  placeholder="168h"
                  onChange={(e) =>
                    setPrune({
                      ...prune,
                      images: { ...prune.images, olderThan: e.target.value },
                    })
                  }
                />
              )}
            </div>
          </div>

          {/* Volumes */}
          <div className="space-y-3 py-4">
            <div>
              <p className="text-sm font-medium">Volumes</p>
              <p className="text-xs text-subtle">
                Choose whether to prune only anonymous volumes or all unused volumes.
              </p>
            </div>
            <Segmented<VolumePruneMode>
              label="Volume prune mode"
              value={prune.volumes.mode}
              onChange={(mode) => {
                if (admin) setPrune({ ...prune, volumes: { mode } });
              }}
              options={[
                { value: 'none', label: 'None' },
                { value: 'anonymous', label: 'Anonymous Only' },
                { value: 'all', label: 'All Unused' },
              ]}
            />
          </div>

          {/* Networks */}
          <div className="space-y-3 py-4">
            <div>
              <p className="text-sm font-medium">Networks</p>
              <p className="text-xs text-subtle">
                Choose whether to prune unused networks immediately or only older unused networks.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Segmented<NetworkPruneMode>
                label="Network prune mode"
                value={prune.networks.mode}
                onChange={(mode) => {
                  if (admin) setPrune({ ...prune, networks: { ...prune.networks, mode } });
                }}
                options={[
                  { value: 'none', label: 'None' },
                  { value: 'unused', label: 'Unused Networks' },
                  { value: 'older', label: 'Older Than' },
                ]}
              />
              {prune.networks.mode === 'older' && (
                <input
                  aria-label="Networks older than"
                  className="input !min-h-8 w-28 !py-1 font-mono text-xs"
                  value={prune.networks.olderThan}
                  disabled={!admin}
                  placeholder="24h"
                  onChange={(e) =>
                    setPrune({
                      ...prune,
                      networks: { ...prune.networks, olderThan: e.target.value },
                    })
                  }
                />
              )}
            </div>
          </div>

          {/* Build Cache */}
          <div className="space-y-3 py-4 last:pb-0">
            <div>
              <p className="text-sm font-medium">Build Cache</p>
              <p className="text-xs text-subtle">
                Choose whether to prune unused build cache, all build cache, or only older cache
                entries.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Segmented<BuildCachePruneMode>
                label="Build cache prune mode"
                value={prune.buildCache.mode}
                onChange={(mode) => {
                  if (admin) setPrune({ ...prune, buildCache: { ...prune.buildCache, mode } });
                }}
                options={[
                  { value: 'none', label: 'None' },
                  { value: 'unused', label: 'Unused' },
                  { value: 'all', label: 'All Cache' },
                  { value: 'older', label: 'Older Than' },
                ]}
              />
              {prune.buildCache.mode === 'older' && (
                <input
                  aria-label="Build cache older than"
                  className="input !min-h-8 w-28 !py-1 font-mono text-xs"
                  value={prune.buildCache.olderThan}
                  disabled={!admin}
                  placeholder="168h"
                  onChange={(e) =>
                    setPrune({
                      ...prune,
                      buildCache: { ...prune.buildCache, olderThan: e.target.value },
                    })
                  }
                />
              )}
            </div>
          </div>
        </div>

        {/* Last Prune Summary */}
        {data.lastPrune && (
          <div className="mt-5 rounded-xl border border-line bg-surface-2/60 p-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-ink">
                Last prune · {dateTime(data.lastPrune.at)} ({data.lastPrune.trigger})
              </span>
              <Badge tone="ok">{bytes(data.lastPrune.reclaimedBytes)} reclaimed</Badge>
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-subtle">
              <span>Containers: {data.lastPrune.containers.deleted}</span>
              <span>Images: {data.lastPrune.images.deleted}</span>
              <span>Volumes: {data.lastPrune.volumes.deleted}</span>
              <span>Networks: {data.lastPrune.networks.deleted}</span>
              <span>Build cache: {data.lastPrune.buildCache.deleted}</span>
            </div>
          </div>
        )}

        {!admin && (
          <p className="mt-4 text-xs text-subtle">Only admins can change Docker settings or run prunes.</p>
        )}
      </Card>
    </div>
  );
}

/* ================================================ Section 2: Automations */
function AutomationsSection({
  admin,
  operator,
}: {
  admin: boolean;
  operator: boolean;
}) {
  const settingsRes = useResource('docker-settings', api.dockerSettings, { interval: 30_000 });
  const autoUpdRes = useResource('autoupdate', api.autoUpdate, { interval: 30_000 });
  const toast = useToast();

  const [draft, setDraft] = useState<{
    watchEnabled: boolean;
    watchCron: string;
    eventDriven: boolean;
    autoUpdEnabled: boolean;
    autoUpdCron: string;
    autoUpdMode: 'all' | 'labels' | 'list';
    autoUpdLabels: string;
    autoUpdNames: string;
    githubToken: string;
    clearGithubToken: boolean;
    pruneEnabled: boolean;
    pruneCron: string;
    vulnEnabled: boolean;
    vulnCron: string;
    healEnabled: boolean;
    healCron: string;
    healMode: 'all' | 'labels';
    healLabels: string;
    healCooldown: string;
  } | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningKey, setRunningKey] = useState<string | null>(null);

  useEffect(() => {
    if (settingsRes.data && autoUpdRes.data && !draft) {
      const a = settingsRes.data.automations;
      setDraft({
        watchEnabled: a.updateWatcher.enabled,
        watchCron: a.updateWatcher.cron,
        eventDriven: a.updateWatcher.eventDriven,
        autoUpdEnabled: autoUpdRes.data.enabled,
        autoUpdCron: autoUpdRes.data.cron,
        autoUpdMode: autoUpdRes.data.mode,
        autoUpdLabels: autoUpdRes.data.labels.join(', '),
        autoUpdNames: autoUpdRes.data.names.join(', '),
        githubToken: '',
        clearGithubToken: false,
        pruneEnabled: a.scheduledPrune.enabled,
        pruneCron: a.scheduledPrune.cron,
        vulnEnabled: a.vulnScan.enabled,
        vulnCron: a.vulnScan.cron,
        healEnabled: a.autoHeal.enabled,
        healCron: a.autoHeal.cron,
        healMode: a.autoHeal.mode,
        healLabels: a.autoHeal.labels.join(', '),
        healCooldown: String(a.autoHeal.cooldownMin),
      });
    }
  }, [settingsRes.data, autoUpdRes.data, draft]);

  if (settingsRes.error && !settingsRes.data) {
    return <ErrorState error={settingsRes.error} onRetry={settingsRes.refresh} />;
  }
  if (!settingsRes.data || !autoUpdRes.data || !draft) {
    return (
      <Card>
        <div className="p-6">
          <Skeleton className="h-64" />
        </div>
      </Card>
    );
  }

  const a = settingsRes.data.automations;
  const au: AutoUpdateConfig = autoUpdRes.data;

  const autoUpdDirty =
    draft.autoUpdEnabled !== au.enabled ||
    draft.autoUpdCron !== au.cron ||
    draft.autoUpdMode !== au.mode ||
    draft.autoUpdLabels !== au.labels.join(', ') ||
    draft.autoUpdNames !== au.names.join(', ');

  const dirty =
    autoUpdDirty ||
    draft.watchEnabled !== a.updateWatcher.enabled ||
    draft.watchCron !== a.updateWatcher.cron ||
    draft.eventDriven !== a.updateWatcher.eventDriven ||
    draft.githubToken.trim() !== '' ||
    draft.clearGithubToken ||
    draft.pruneEnabled !== a.scheduledPrune.enabled ||
    draft.pruneCron !== a.scheduledPrune.cron ||
    draft.vulnEnabled !== a.vulnScan.enabled ||
    draft.vulnCron !== a.vulnScan.cron ||
    draft.healEnabled !== a.autoHeal.enabled ||
    draft.healCron !== a.autoHeal.cron ||
    draft.healMode !== a.autoHeal.mode ||
    draft.healLabels !== a.autoHeal.labels.join(', ') ||
    Number(draft.healCooldown) !== a.autoHeal.cooldownMin;

  const save = async () => {
    setSaving(true);
    try {
      const calls: Promise<unknown>[] = [
        api.dockerSettingsSave({
          automations: {
            updateWatcher: {
              enabled: draft.watchEnabled,
              cron: draft.watchCron,
              eventDriven: draft.eventDriven,
            },
            scheduledPrune: {
              enabled: draft.pruneEnabled,
              cron: draft.pruneCron,
            },
            vulnScan: {
              enabled: draft.vulnEnabled,
              cron: draft.vulnCron,
            },
            autoHeal: {
              enabled: draft.healEnabled,
              cron: draft.healCron,
              mode: draft.healMode,
              labels: draft.healLabels
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              cooldownMin: Math.max(1, Number(draft.healCooldown) || 15),
            },
            ...(draft.clearGithubToken
              ? { clearGithubToken: true }
              : draft.githubToken.trim()
                ? { githubToken: draft.githubToken.trim() }
                : {}),
          },
        }),
      ];
      if (autoUpdDirty) {
        calls.push(
          api.autoUpdateSave({
            enabled: draft.autoUpdEnabled,
            cron: draft.autoUpdCron,
            mode: draft.autoUpdMode,
            labels: draft.autoUpdLabels
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            names: draft.autoUpdNames
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          }),
        );
      }
      await toast.promise(Promise.all(calls), {
        loading: 'Saving automations…',
        success: 'Automations saved',
        error: 'Couldn’t save automations',
      });
      setDraft((prev) => (prev ? { ...prev, githubToken: '', clearGithubToken: false } : prev));
      await Promise.all([settingsRes.refresh(), autoUpdRes.refresh()]);
    } catch {
      // Toast displayed
    } finally {
      setSaving(false);
    }
  };

  const runJobNow = async (key: 'watch' | 'autoupdate' | 'heal' | 'scan') => {
    setRunningKey(key);
    try {
      if (key === 'watch') {
        const r = await toast.promise(api.dockerRunUpdateWatch(), {
          loading: 'Checking image registries…',
          success: (res) =>
            res.updates.length
              ? `${res.updates.length} image updates available`
              : `All ${res.total} containers are up to date`,
          error: 'Update check failed',
        });
        if (r) await settingsRes.refresh();
      } else if (key === 'autoupdate') {
        const r = await api.autoUpdateRun();
        if (r.started) {
          toast.info(
            'Auto-update started',
            'Containers are being pulled and recreated one at a time.',
          );
          await autoUpdRes.refresh();
        } else {
          toast.warning('Auto-update already running');
        }
      } else if (key === 'heal') {
        const r = await toast.promise(api.dockerRunAutoHeal(), {
          loading: 'Checking unhealthy containers…',
          success: (res) =>
            res.healed.length
              ? `Restarted ${res.healed.join(', ')}`
              : 'No unhealthy containers needed healing',
          error: 'Auto-Heal check failed',
        });
        if (r) await settingsRes.refresh();
      } else {
        await toast.promise(api.dockerRunVulnScan(), {
          loading: 'Running Trivy vulnerability scan…',
          success: (res) => `Scanned ${res.scanned} images`,
          error: 'Vulnerability scan failed',
        });
        await settingsRes.refresh();
      }
    } catch (e) {
      if (key === 'autoupdate') toast.error('Couldn’t start auto-update', (e as Error).message);
    } finally {
      setRunningKey(null);
    }
  };

  return (
    <div className="space-y-5">
      {admin && (
        <div className="flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant="primary"
            icon={<Save />}
            loading={saving}
            disabled={!dirty}
            onClick={() => void save()}
          >
            Save automations
          </Button>
        </div>
      )}

      {/* Updates group */}
      <Card>
        <CardHeader title="Updates" icon={<RefreshCw />} />
        <div className="divide-y divide-line">
          {/* Image Update Watcher + nested Event-driven checks */}
          <div className="space-y-3 py-4 first:pt-0">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium">Image Update Watcher</p>
                  {operator && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="!min-h-6 !px-2 text-[11px]"
                      loading={runningKey === 'watch' || a.updateWatcher.running}
                      onClick={() => void runJobNow('watch')}
                    >
                      Check now
                    </Button>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-subtle">
                  Checks container registries on a schedule and after Docker image changes.
                </p>
                <CronInline
                  value={draft.watchCron}
                  description={a.updateWatcher.cronDescription}
                  next={a.updateWatcher.next}
                  disabled={!admin}
                  onChange={(watchCron) => setDraft({ ...draft, watchCron })}
                />
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draft.watchEnabled}
                aria-label="Enable Image Update Watcher"
                disabled={!admin}
                className="switch mt-0.5"
                onClick={() => setDraft({ ...draft, watchEnabled: !draft.watchEnabled })}
              />
            </div>

            {/* Indented event-driven option + amber rate-limit warning */}
            <div className="ml-3 border-l-2 border-line pl-4">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">Enable event-driven image checks</p>
                  <p className="mt-0.5 text-xs text-subtle">
                    Check image registries immediately after Docker image pull or tag events.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draft.eventDriven}
                  aria-label="Enable event-driven image checks"
                  disabled={!admin || !draft.watchEnabled}
                  className="switch mt-0.5"
                  onClick={() => setDraft({ ...draft, eventDriven: !draft.eventDriven })}
                />
              </div>
              <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-warn/35 bg-warn/10 px-3 py-2 text-xs text-warn">
                <TriangleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
                <span>
                  Warning: event-driven checks make immediate registry manifest requests. Registry
                  providers may count both GET and HEAD requests toward rate limits.
                </span>
              </div>
            </div>
          </div>

          {/* Auto Update (full schedule, scope, Run now, and last run) */}
          <div className="space-y-4 py-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium">Auto Update</p>
                  {operator && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="!min-h-6 !px-2 text-[11px]"
                      loading={runningKey === 'autoupdate' || au.running}
                      onClick={() => void runJobNow('autoupdate')}
                    >
                      Run now
                    </Button>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-subtle">
                  Automatically pulls newer images and recreates matching containers on schedule.
                </p>
                <CronInline
                  value={draft.autoUpdCron}
                  description={au.cronDescription}
                  next={au.next}
                  disabled={!admin}
                  onChange={(autoUpdCron) => setDraft({ ...draft, autoUpdCron })}
                />
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draft.autoUpdEnabled}
                aria-label="Enable Auto Update"
                disabled={!admin}
                className="switch mt-0.5"
                onClick={() => setDraft({ ...draft, autoUpdEnabled: !draft.autoUpdEnabled })}
              />
            </div>

            <div className="ml-3 grid grid-cols-1 gap-3 border-l-2 border-line pl-4 sm:grid-cols-2">
              <div>
                <p className="field-label mb-1.5">Which containers</p>
                <Segmented<'all' | 'labels' | 'list'>
                  label="Auto-update scope"
                  value={draft.autoUpdMode}
                  onChange={(autoUpdMode) => {
                    if (admin) setDraft({ ...draft, autoUpdMode });
                  }}
                  options={[
                    { value: 'all', label: 'All' },
                    { value: 'labels', label: 'By label' },
                    { value: 'list', label: 'Specific' },
                  ]}
                />
              </div>
              {draft.autoUpdMode === 'labels' && (
                <Field
                  label="Labels"
                  hint='Comma-separated labels set to "true".'
                >
                  <input
                    className="input font-mono text-xs"
                    value={draft.autoUpdLabels}
                    disabled={!admin}
                    placeholder="auto-update"
                    onChange={(e) => setDraft({ ...draft, autoUpdLabels: e.target.value })}
                  />
                </Field>
              )}
              {draft.autoUpdMode === 'list' && (
                <Field label="Container names" hint="Comma-separated list of containers.">
                  <input
                    className="input font-mono text-xs"
                    value={draft.autoUpdNames}
                    disabled={!admin}
                    placeholder="jellyfin, sonarr"
                    onChange={(e) => setDraft({ ...draft, autoUpdNames: e.target.value })}
                  />
                </Field>
              )}
            </div>

            {au.running && (
              <p className="ml-3 flex items-center gap-2 rounded-xl border border-accent/30 bg-accent/5 px-3 py-2 text-xs text-muted">
                <RefreshCw className="size-3.5 animate-spin" aria-hidden />
                An auto-update pass is running…
              </p>
            )}

            {au.lastRun && (
              <div className="ml-3 rounded-xl border border-line bg-surface-2/40 p-3 text-xs">
                <p className="mb-1.5 font-medium text-ink">
                  Last run · {dateTime(au.lastRun.at)} ({au.lastRun.trigger})
                </p>
                {au.lastRun.results.length === 0 ? (
                  <p className="text-subtle">Nothing to update.</p>
                ) : (
                  <ul className="divide-y divide-line/60">
                    {au.lastRun.results.map((r) => (
                      <li key={r.id} className="flex items-center gap-2.5 py-1.5">
                        {r.ok && r.unchanged ? (
                          <Badge tone="muted">Up to date</Badge>
                        ) : (
                          <StatusBadge status={r.ok ? 'success' : 'failed'} />
                        )}
                        <span className="min-w-0 flex-1 truncate font-medium text-ink">
                          {r.name}
                        </span>
                        <span className="truncate text-subtle">
                          {r.ok ? (r.unchanged ? 'already current' : 'updated') : r.error}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {/* GitHub Token */}
          <div className="flex flex-col gap-3 py-4 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 max-w-xl">
              <label htmlFor="docker-gh-token" className="block text-sm font-medium">
                GitHub Token
              </label>
              <p className="mt-0.5 text-xs text-subtle">
                Optional token used for GitHub / GHCR metadata queries. Raises the GitHub API rate
                limit from 60 to 5,000 requests per hour. Stored encrypted on the server.
              </p>
              {a.githubTokenSet && !draft.clearGithubToken && (
                <p className="mt-1 text-xs text-ok">
                  Saved token: <code className="font-mono">{a.githubTokenHint}</code>
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <input
                  id="docker-gh-token"
                  name="githubToken"
                  type={showToken ? 'text' : 'password'}
                  className="input w-64 pr-9 font-mono text-xs"
                  value={draft.githubToken}
                  disabled={!admin}
                  autoComplete="section-docker-gh new-password"
                  placeholder={a.githubTokenSet ? 'Enter new token to replace' : 'ghp_…'}
                  onChange={(e) =>
                    setDraft({ ...draft, githubToken: e.target.value, clearGithubToken: false })
                  }
                />
                <button
                  type="button"
                  aria-pressed={showToken}
                  aria-label="Show token"
                  onClick={() => setShowToken((v) => !v)}
                  className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
                >
                  {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {admin && a.githubTokenSet && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      githubToken: '',
                      clearGithubToken: !draft.clearGithubToken,
                    })
                  }
                >
                  {draft.clearGithubToken ? 'Keep saved' : 'Clear'}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* Maintenance group */}
      <Card>
        <CardHeader title="Maintenance" icon={<Timer />} />
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">Scheduled Prune</p>
            <p className="mt-0.5 text-xs text-subtle">
              Removes unused containers, images, volumes, networks, and build cache on a schedule
              using your configured Prune Options.
            </p>
            <CronInline
              value={draft.pruneCron}
              description={a.scheduledPrune.cronDescription}
              next={a.scheduledPrune.next}
              disabled={!admin}
              onChange={(pruneCron) => setDraft({ ...draft, pruneCron })}
            />
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={draft.pruneEnabled}
            aria-label="Enable Scheduled Prune"
            disabled={!admin}
            className="switch mt-0.5"
            onClick={() => setDraft({ ...draft, pruneEnabled: !draft.pruneEnabled })}
          />
        </div>
      </Card>

      {/* Security group */}
      <Card>
        <CardHeader title="Security" icon={<ShieldCheck />} />
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium">Vulnerability Scan</p>
                {operator && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="!min-h-6 !px-2 text-[11px]"
                    loading={runningKey === 'scan' || a.vulnScan.running}
                    onClick={() => void runJobNow('scan')}
                  >
                    Scan now
                  </Button>
                )}
              </div>
              <p className="mt-0.5 text-xs text-subtle">
                Scans running Docker images for known CVEs using Trivy.
              </p>
              <CronInline
                value={draft.vulnCron}
                description={a.vulnScan.cronDescription}
                next={a.vulnScan.next}
                disabled={!admin}
                onChange={(vulnCron) => setDraft({ ...draft, vulnCron })}
              />
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.vulnEnabled}
              aria-label="Enable Vulnerability Scan"
              disabled={!admin}
              className="switch mt-0.5"
              onClick={() => setDraft({ ...draft, vulnEnabled: !draft.vulnEnabled })}
            />
          </div>

          {settingsRes.data.lastVulnScan && (
            <div className="rounded-xl border border-line bg-surface-2/40 p-3 text-xs">
              <p className="mb-2 font-medium text-ink">
                Last scan · {dateTime(settingsRes.data.lastVulnScan.at)} (
                {settingsRes.data.lastVulnScan.scanned}{' '}
                {settingsRes.data.lastVulnScan.scanned === 1 ? 'image' : 'images'})
              </p>
              <ul className="divide-y divide-line/60">
                {settingsRes.data.lastVulnScan.results.map((r) => (
                  <li key={r.image} className="flex flex-wrap items-center gap-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-ink">{r.image}</span>
                    {r.error ? (
                      <span className="text-danger">{r.error}</span>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        {r.critical > 0 && <Badge tone="danger">{r.critical} crit</Badge>}
                        {r.high > 0 && <Badge tone="warn">{r.high} high</Badge>}
                        {r.medium > 0 && <Badge tone="info">{r.medium} med</Badge>}
                        {r.low > 0 && <Badge tone="muted">{r.low} low</Badge>}
                        {r.critical === 0 && r.high === 0 && r.medium === 0 && r.low === 0 && (
                          <Badge tone="ok">Clean</Badge>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Card>

      {/* Monitoring group */}
      <Card>
        <CardHeader title="Monitoring" icon={<HeartPulse />} />
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium">Auto-Heal</p>
                {operator && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="!min-h-6 !px-2 text-[11px]"
                    loading={runningKey === 'heal' || a.autoHeal.running}
                    onClick={() => void runJobNow('heal')}
                  >
                    Check now
                  </Button>
                )}
              </div>
              <p className="mt-0.5 text-xs text-subtle">
                Watches running containers with Docker healthchecks and automatically restarts any
                reporting <code className="font-mono">unhealthy</code>.
              </p>
              <CronInline
                value={draft.healCron}
                description={a.autoHeal.cronDescription}
                next={a.autoHeal.next}
                disabled={!admin}
                onChange={(healCron) => setDraft({ ...draft, healCron })}
              />
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.healEnabled}
              aria-label="Enable Auto-Heal"
              disabled={!admin}
              className="switch mt-0.5"
              onClick={() => setDraft({ ...draft, healEnabled: !draft.healEnabled })}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 border-t border-line pt-4 sm:grid-cols-3">
            <div>
              <p className="field-label mb-1.5">Scope</p>
              <Segmented<'labels' | 'all'>
                label="Auto-Heal scope"
                value={draft.healMode}
                onChange={(healMode) => {
                  if (admin) setDraft({ ...draft, healMode });
                }}
                options={[
                  { value: 'labels', label: 'By label' },
                  { value: 'all', label: 'All containers' },
                ]}
              />
            </div>
            {draft.healMode === 'labels' && (
              <Field label="Opt-in labels" hint='Label value must be "true"'>
                <input
                  className="input font-mono text-xs"
                  value={draft.healLabels}
                  disabled={!admin}
                  placeholder="autoheal"
                  onChange={(e) => setDraft({ ...draft, healLabels: e.target.value })}
                />
              </Field>
            )}
            <Field label="Restart cooldown (min)" hint="Min gap between restarts">
              <input
                className="input font-mono text-xs"
                inputMode="numeric"
                value={draft.healCooldown}
                disabled={!admin}
                onChange={(e) => setDraft({ ...draft, healCooldown: e.target.value })}
              />
            </Field>
          </div>

          {settingsRes.data.lastAutoHeal && (
            <p className="text-xs text-subtle">
              Last Auto-Heal check {ago(settingsRes.data.lastAutoHeal.at)}:{' '}
              {settingsRes.data.lastAutoHeal.healed.length
                ? `restarted ${settingsRes.data.lastAutoHeal.healed.join(', ')}`
                : 'all checked containers healthy'}
              .
            </p>
          )}
        </div>
      </Card>
    </div>
  );
}

/* ================================================= Section 3: Diagnostics */
function DiagnosticsSection() {
  const [paused, setPaused] = useState(false);
  const [sub, setSub] = useState<'overview' | 'storage' | 'logs'>('overview');
  const { data, error, refresh } = useResource<DockerDiagnostics>(
    'docker-diagnostics',
    api.dockerDiagnostics,
    { interval: paused ? 0 : 5000 },
  );

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  if (!data) {
    return (
      <Card>
        <div className="p-6">
          <Skeleton className="h-64" />
        </div>
      </Card>
    );
  }

  const heapUsedPct =
    data.memory.heapLimit > 0
      ? Math.min(100, Math.max(1, (data.memory.heapUsed / data.memory.heapLimit) * 100))
      : 0;
  const heapIdleBytes = Math.max(0, data.memory.heapTotal - data.memory.heapUsed);
  const heapIdlePct =
    data.memory.heapLimit > 0 ? Math.min(100 - heapUsedPct, (heapIdleBytes / data.memory.heapLimit) * 100) : 0;

  const samples = data.eventLoop.samples;
  const maxSample = Math.max(1, ...samples.map((s) => s.p99Ms || s.maxMs || 0.1));

  return (
    <div className="space-y-5">
      {/* Header matching Arcane Diagnostics */}
      <Card className="!py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-base font-semibold tracking-tight">Runtime &amp; Docker Diagnostics</p>
            <p className="text-xs text-subtle">
              Live Node.js runtime, V8 memory/heap telemetry, Docker Engine storage, and backend logs.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
              <Badge tone="info" icon={<Activity />}>
                {data.runtime.activeResources} Active handles
              </Badge>
              <Badge tone="accent" icon={<Cpu />}>
                {bytes(data.memory.heapUsed)} Heap Alloc
              </Badge>
              <Badge tone="ok" icon={<Clock />}>
                {duration(data.runtime.uptimeSec)} Uptime
              </Badge>
              {data.docker?.serverVersion && (
                <Badge icon={<ContainerIcon />}>Docker {data.docker.serverVersion}</Badge>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              icon={paused ? <Play /> : <Pause />}
              onClick={() => setPaused((v) => !v)}
            >
              {paused ? 'Resume' : 'Pause'}
            </Button>
            <Button size="sm" variant="ghost" iconOnly icon={<RefreshCw />} onClick={() => void refresh()}>
              Refresh diagnostics
            </Button>
          </div>
        </div>

        <div className="mt-4 border-t border-line pt-3">
          <Segmented<'overview' | 'storage' | 'logs'>
            label="Diagnostics view"
            value={sub}
            onChange={setSub}
            options={[
              { value: 'overview', label: 'Overview', icon: <Stethoscope /> },
              { value: 'storage', label: 'Docker Storage', icon: <HardDrive /> },
              { value: 'logs', label: 'Logs', icon: <ScrollText /> },
            ]}
          />
        </div>
      </Card>

      {sub === 'overview' && (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
          {/* Runtime table */}
          <Card>
            <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-subtle">Runtime</p>
            <dl className="divide-y divide-line/60 text-sm">
              {[
                ['Node.js version', data.runtime.nodeVersion],
                ['Platform', data.runtime.platform],
                ['Logical CPUs', String(data.runtime.cpus)],
                ['Active handles', String(data.runtime.activeResources)],
                ['Process PID', String(data.runtime.pid)],
                ['Docker socket', data.runtime.dockerSocket ? 'Connected' : 'Unavailable'],
                ...(data.docker
                  ? [
                      ['Docker Engine', data.docker.serverVersion ?? '—'],
                      ['Storage driver', data.docker.storageDriver ?? '—'],
                      [
                        'Cgroup',
                        [data.docker.cgroupDriver, data.docker.cgroupVersion && `v${data.docker.cgroupVersion}`]
                          .filter(Boolean)
                          .join(' · ') || '—',
                      ],
                    ]
                  : []),
                ['Uptime', duration(data.runtime.uptimeSec)],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted">{k}</dt>
                  <dd className="font-mono text-xs font-medium text-ink">{v}</dd>
                </div>
              ))}
            </dl>
          </Card>

          {/* Memory / Heap segmented bar + breakdown */}
          <Card>
            <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-subtle">
              Memory / Heap
            </p>
            <div
              className="mb-2 flex h-2.5 overflow-hidden rounded-full bg-surface-2"
              role="meter"
              aria-label="Heap memory used"
              aria-valuemin={0}
              aria-valuemax={Math.max(1, data.memory.heapLimit)}
              aria-valuenow={data.memory.heapUsed}
              aria-valuetext={`${bytes(data.memory.heapUsed)} of ${bytes(data.memory.heapLimit)}`}
            >
              <div
                className="bg-accent transition-all"
                style={{ width: `${heapUsedPct}%` }}
                title={`Heap used: ${bytes(data.memory.heapUsed)}`}
              />
              <div
                className="bg-muted/40 transition-all"
                style={{ width: `${heapIdlePct}%` }}
                title={`Heap idle: ${bytes(heapIdleBytes)}`}
              />
            </div>
            <div className="mb-4 flex flex-wrap items-center gap-4 text-[11px] text-subtle">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-accent" />
                In use {bytes(data.memory.heapUsed)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-muted/50" />
                Idle {bytes(heapIdleBytes)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-surface-2 ring-1 ring-line-strong" />
                Limit {bytes(data.memory.heapLimit)}
              </span>
            </div>

            <dl className="divide-y divide-line/60 text-sm">
              {[
                ['Heap alloc', bytes(data.memory.heapUsed)],
                ['Heap total', bytes(data.memory.heapTotal)],
                ['RSS (resident)', bytes(data.memory.rss)],
                ['External', bytes(data.memory.external)],
                ['ArrayBuffers', bytes(data.memory.arrayBuffers)],
                ['Malloced', bytes(data.memory.malloced)],
                ['Heap limit', bytes(data.memory.heapLimit)],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted">{k}</dt>
                  <dd className="font-mono text-xs font-medium tabular text-ink">{v}</dd>
                </div>
              ))}
            </dl>
          </Card>

          {/* Event Loop Latency / Recent pauses bar chart (Arcane GC visual style) */}
          <Card className="xl:col-span-2">
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.4fr] lg:items-end">
              <div>
                <p className="mb-3 text-sm font-semibold">Event Loop &amp; Scheduler</p>
                <dl className="divide-y divide-line/60 text-sm">
                  <div className="flex items-center justify-between py-2">
                    <dt className="text-muted">Mean delay</dt>
                    <dd className="font-mono text-xs font-medium tabular">{data.eventLoop.meanMs} ms</dd>
                  </div>
                  <div className="flex items-center justify-between py-2">
                    <dt className="text-muted">p99 delay</dt>
                    <dd className="font-mono text-xs font-medium tabular">{data.eventLoop.p99Ms} ms</dd>
                  </div>
                  <div className="flex items-center justify-between py-2">
                    <dt className="text-muted">Max delay</dt>
                    <dd className="font-mono text-xs font-medium tabular">{data.eventLoop.maxMs} ms</dd>
                  </div>
                  <div className="flex items-center justify-between py-2">
                    <dt className="text-muted">Last capture</dt>
                    <dd className="font-mono text-xs font-medium tabular">{dateTime(data.capturedAt)}</dd>
                  </div>
                </dl>
              </div>

              <div>
                <p className="mb-2 text-xs text-subtle">Recent event-loop p99 samples (newest left)</p>
                {samples.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-line py-8 text-center text-xs text-subtle">
                    Collecting samples every 5 seconds…
                  </p>
                ) : (
                  <div
                    role="img"
                    aria-label={`Recent event-loop p99 samples: mean ${data.eventLoop.meanMs} ms, p99 ${data.eventLoop.p99Ms} ms, max ${data.eventLoop.maxMs} ms`}
                    className="grid h-20 grid-cols-12 items-end gap-1.5 rounded-xl border border-line bg-surface-2/40 p-2.5"
                  >
                    {samples.slice(0, 12).map((s, idx) => {
                      const val = s.p99Ms || s.maxMs || 0.1;
                      const h = Math.max(10, Math.round((val / maxSample) * 100));
                      return (
                        <div
                          key={`${s.at}-${idx}`}
                          className="h-full flex items-end"
                        >
                          <div
                            className="w-full rounded-t-md bg-warn/80 transition-all hover:bg-warn"
                            style={{ height: `${h}%` }}
                            title={`${dateTime(s.at)} · mean ${s.meanMs}ms · p99 ${s.p99Ms}ms · max ${s.maxMs}ms`}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>
      )}

      {sub === 'storage' && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {!data.diskUsage ? (
            <Card className="sm:col-span-2">
              <p className="text-sm text-subtle">
                Docker Engine storage metrics require the Docker socket (/var/run/docker.sock).
              </p>
            </Card>
          ) : (
            (
              [
                ['Images', data.diskUsage.images],
                ['Containers', data.diskUsage.containers],
                ['Volumes', data.diskUsage.volumes],
                ['Build Cache', data.diskUsage.buildCache],
              ] as const
            ).map(([label, item]) => {
              const reclaimPct = item.size > 0 ? Math.round((item.reclaimable / item.size) * 100) : 0;
              return (
                <Card key={label}>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold">{label}</p>
                    <StatusBadge
                      status={item.reclaimable > 0 ? 'warn' : 'ok'}
                      label={`${item.active}/${item.count} active`}
                    />
                  </div>
                  <p className="mt-2 font-mono text-2xl font-semibold tabular">{bytes(item.size)}</p>
                  <p className="mt-0.5 text-xs text-subtle">
                    Reclaimable: <span className="font-mono text-ink">{bytes(item.reclaimable)}</span> ({reclaimPct}%)
                  </p>
                  <div
                    className="mt-3 h-2 overflow-hidden rounded-full bg-surface-2"
                    role="meter"
                    aria-label={`${label} active storage share`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.max(0, 100 - reclaimPct)}
                    aria-valuetext={`${100 - reclaimPct}% active, ${reclaimPct}% reclaimable`}
                  >
                    <div
                      className="h-full rounded-full bg-accent transition-all"
                      style={{ width: `${Math.max(item.size > 0 ? 4 : 0, 100 - reclaimPct)}%` }}
                    />
                  </div>
                </Card>
              );
            })
          )}
        </div>
      )}

      {sub === 'logs' && (
        <Card className="!p-0 overflow-hidden">
          <div className="flex items-center justify-between border-b border-line px-4 py-3 text-xs text-muted">
            <span>Recent Halo backend logs ({data.logs.length} entries)</span>
            <span className={cn('font-mono', paused ? 'text-warn' : 'text-ok')}>
              {paused ? 'Paused' : 'Live (5s)'}
            </span>
          </div>
          <div
            tabIndex={0}
            role="log"
            aria-label="Recent Halo backend logs"
            className="max-h-[460px] overflow-auto bg-[var(--code-bg)] p-3 font-mono text-xs leading-relaxed"
          >
            {data.logs.length === 0 ? (
              <p className="py-6 text-center text-subtle">No recent log lines yet.</p>
            ) : (
              data.logs.map((entry, idx) => (
                <div key={`${entry.ts}-${idx}`} className="flex gap-3 border-b border-line/30 py-1">
                  <span className="flex-none text-subtle">{entry.ts.slice(11, 19)}</span>
                  <span className="min-w-0 break-all text-ink/90">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

/* ============================================ Add / Edit Registry Modal */
function RegistryModal({
  open,
  editing,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: DockerRegistry | null;
  onClose: () => void;
  onSaved: (settings: DockerSettings) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [showPass, setShowPass] = useState(false);
  const [insecure, setInsecure] = useState(false);
  const [setAsDefault, setSetAsDefault] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<DockerRegistryTestResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setUrl(editing.url);
      setUsername(editing.username);
      setPassword('');
      setClearPassword(false);
      setInsecure(editing.insecure);
      setSetAsDefault(editing.isDefault);
    } else {
      setName('');
      setUrl('');
      setUsername('');
      setPassword('');
      setClearPassword(false);
      setInsecure(false);
      setSetAsDefault(false);
    }
    setShowPass(false);
    setTestRes(null);
    setErr(null);
  }, [open, editing]);

  const runTest = async () => {
    if (!url.trim()) {
      setErr('Enter a registry host first.');
      return;
    }
    setTesting(true);
    setErr(null);
    setTestRes(null);
    try {
      const res = await api.dockerRegistryTest({
        id: editing?.id,
        url: url.trim(),
        username: username.trim(),
        password: password || undefined,
        insecure,
      });
      setTestRes(res);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  const submit = async () => {
    if (!url.trim()) {
      setErr('Registry host is required.');
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      const payload = {
        name: name.trim() || url.trim(),
        url: url.trim(),
        username: username.trim(),
        ...(clearPassword
          ? { clearPassword: true }
          : password
            ? { password }
            : {}),
        insecure,
        setAsDefault,
      };
      const updated = editing
        ? await api.dockerRegistryUpdate(editing.id, payload)
        : await api.dockerRegistryCreate(payload);
      toast.success(editing ? 'Registry updated' : 'Registry added', payload.url);
      onSaved(updated);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      icon={<KeyRound />}
      title={editing ? `Edit ${editing.name}` : 'Add Docker registry'}
      description="Configure a container registry host and optional credentials. Secrets are stored encrypted on the server."
      footer={
        <>
          <Button
            variant="ghost"
            loading={testing}
            disabled={!url.trim() || saving}
            onClick={() => void runTest()}
          >
            Test connection
          </Button>
          <div className="flex-1" />
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            form="docker-registry-form"
            variant="primary"
            icon={<Save />}
            loading={saving}
            disabled={!url.trim() || saving}
          >
            {editing ? 'Save registry' : 'Add registry'}
          </Button>
        </>
      }
    >
      <form
        id="docker-registry-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {!editing && (
          <div>
            <p className="field-label mb-1.5">Quick presets</p>
            <div className="flex flex-wrap gap-1.5">
              {REGISTRY_PRESETS.map((p) => (
                <button
                  key={p.url}
                  type="button"
                  aria-pressed={url.toLowerCase() === p.url}
                  onClick={() => {
                    setName(p.name);
                    setUrl(p.url);
                    setInsecure(false);
                    setTestRes(null);
                    setErr(null);
                  }}
                  className={cn(
                    'rounded-lg border px-2.5 py-1 text-xs font-medium transition',
                    url.toLowerCase() === p.url
                      ? 'border-accent/40 bg-accent/15 text-ink'
                      : 'border-line text-muted hover:bg-surface-2 hover:text-ink',
                  )}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Registry host" hint="e.g. ghcr.io, docker.io, or registry.local:5000">
            <input
              className="input font-mono text-sm"
              value={url}
              autoFocus
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="ghcr.io"
              required
              onChange={(e) => {
                setUrl(e.target.value);
                if (err) setErr(null);
              }}
            />
          </Field>
          <Field label="Display name" optional hint="Friendly label shown in Halo">
            <input
              className="input text-sm"
              value={name}
              placeholder="GitHub (GHCR)"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Username" optional>
            <input
              className="input text-sm"
              value={username}
              autoComplete="section-registry username"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="my-user"
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          <Field
            label="Password / Access token"
            optional
            hint={
              editing?.passwordSet && !clearPassword
                ? `Saved: ${editing.passwordHint}`
                : 'Stored encrypted with AES-256-GCM'
            }
          >
            <div className="relative">
              <input
                type={showPass ? 'text' : 'password'}
                className="input w-full pr-9 font-mono text-xs"
                value={password}
                autoComplete="section-registry new-password"
                placeholder={editing?.passwordSet ? 'Leave blank to keep saved' : 'Token or password'}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setClearPassword(false);
                }}
              />
              <button
                type="button"
                aria-pressed={showPass}
                aria-label="Show password"
                onClick={() => setShowPass((v) => !v)}
                className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
              >
                {showPass ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
          </Field>
        </div>

        {editing?.passwordSet && (
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPassword('');
                setClearPassword((v) => !v);
              }}
            >
              {clearPassword ? 'Keep saved password' : 'Clear saved password'}
            </Button>
          </div>
        )}

        <div className="space-y-3 border-t border-line pt-3">
          <Switch
            checked={setAsDefault}
            onChange={setSetAsDefault}
            label="Set as default Docker registry"
            description="Used for unqualified image pulls, builds, and new containers."
          />
          <Switch
            checked={insecure}
            onChange={setInsecure}
            label="Use plain HTTP (insecure LAN registry)"
            description="Enable for self-hosted local registries without HTTPS."
          />
        </div>

        {testRes && (
          <p
            role="status"
            aria-live="polite"
            className={cn(
              'rounded-xl border px-3 py-2 text-xs',
              testRes.ok
                ? 'border-ok/35 bg-ok/10 text-ok'
                : 'border-danger/35 bg-danger/10 text-danger',
            )}
          >
            {testRes.message}
          </p>
        )}

        {err && (
          <p
            role="alert"
            className="rounded-xl border border-danger/35 bg-danger/10 px-3 py-2 text-xs text-danger"
          >
            {err}
          </p>
        )}
      </form>
    </Modal>
  );
}

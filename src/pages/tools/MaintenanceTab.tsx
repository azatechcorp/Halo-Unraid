import { useState } from 'react';
import { api, type ToolsOverview, type UnraidSettingsResponse } from '@/api';
import { useAuth } from '@/lib/auth';
import { bytes, cn, duration } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Meter } from '@/components/ui/Meter';
import { Switch } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  CircuitBoard,
  Cpu,
  Download,
  FileArchive,
  FileCode,
  FolderSync,
  HardDrive,
  Moon,
  Play,
  Power,
  PowerOff,
  RefreshCw,
  RotateCw,
  Server,
  ShieldCheck,
  Square,
  Terminal,
  Zap,
} from '@/components/icons';

type ToolAction = Parameters<typeof api.toolsRunAction>[0];

export function MaintenanceTab({
  overview,
  settings,
  onRefresh,
  onOpenSsh,
}: {
  overview: ToolsOverview;
  settings?: UnraidSettingsResponse;
  onRefresh: () => void;
  onOpenSsh: () => void;
}) {
  const { can } = useAuth();
  const admin = can('admin');
  const toast = useToast();
  const confirm = useConfirm();

  const [busy, setBusy] = useState<string | null>(null);
  const [anonymize, setAnonymize] = useState(true);
  const [trimOutput, setTrimOutput] = useState<string | null>(null);
  const [scriptResult, setScriptResult] = useState<{
    name: string;
    ok: boolean;
    output: string;
  } | null>(null);

  const { identity, flash, hardware, services, capabilities } = overview;

  const runAction = async (
    action: ToolAction,
    label: string,
    extra?: { governor?: string; script?: string },
  ) => {
    setBusy(action);
    try {
      const res = await api.toolsRunAction(action, extra);
      toast.success(res.message || label);
      onRefresh();
      return res;
    } catch (e) {
      toast.error(`${label} failed`, (e as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const confirmPower = async (kind: 'reboot' | 'shutdown') => {
    const isReboot = kind === 'reboot';
    const ok = await confirm({
      tone: 'danger',
      title: isReboot ? 'Reboot unRAID server?' : 'Shut down unRAID server?',
      confirmText: isReboot ? 'Reboot server' : 'Shut down',
      typeToConfirm: identity.name,
      body: isReboot ? (
        <>
          The array will stop cleanly, all containers and VMs will terminate, and{' '}
          <b>{identity.name}</b> will restart.
        </>
      ) : (
        <>
          The array will stop cleanly, all containers and VMs will terminate, and{' '}
          <b>{identity.name}</b> will power off. You will need physical access or IPMI/WoL to turn
          it back on.
        </>
      ),
    });
    if (!ok) return;
    await runAction(kind, isReboot ? 'Reboot' : 'Shutdown');
  };

  const runTrim = async () => {
    setTrimOutput(null);
    const res = await runAction('fstrim', 'SSD Trim');
    if (res?.output) setTrimOutput(res.output);
  };

  const changeGovernor = async (gov: string) => {
    if (!gov || gov === hardware.governor) return;
    await runAction('cpu-governor', `Set governor to ${gov}`, { governor: gov });
  };

  const runScript = async (id: string, name: string) => {
    setBusy(`script:${id}`);
    try {
      const res = await api.toolsRunAction('user-script', { script: id });
      setScriptResult({ name, ok: res.ok, output: res.output || '(no output)' });
      if (res.ok) toast.success(res.message || `Finished ${name}`);
      else toast.warning(res.message || `${name} exited with errors`);
    } catch (e) {
      toast.error(`Couldn’t run ${name}`, (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const flashPct = flash && flash.fsSizeBytes ? (flash.usedBytes / flash.fsSizeBytes) * 100 : 0;
  const canPower = capabilities.hasEmhttpd || capabilities.hasSavedSsh;

  return (
    <div className="stagger space-y-4">
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2" aria-labelledby="id-h">
          <CardHeader
            id="id-h"
            icon={<Server />}
            eyebrow="Server identity & registration"
            title={identity.name}
            actions={
              <div className="flex flex-wrap items-center gap-1.5">
                {identity.licenseType !== '—' && (
                  <Badge tone="accent" icon={<ShieldCheck />}>
                    {identity.licenseType}
                  </Badge>
                )}
                <Badge tone="info">unRAID {identity.version}</Badge>
                <Badge tone="muted">{identity.bootMode}</Badge>
              </div>
            }
          />
          {identity.comment && <p className="mb-3 text-sm text-muted">{identity.comment}</p>}
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {[
              ['Model', identity.model || hardware.sysProduct || '—'],
              ['Kernel', identity.kernel],
              ['Uptime', identity.uptime ? duration(identity.uptime, 2) : '—'],
              ['Registered to', identity.registeredTo || '—'],
              ['Flash GUID', identity.flashGuidMasked],
              ['Timezone', identity.timezone || '—'],
            ].map(([k, v]) => (
              <div key={k} className="rounded-xl border border-line bg-surface-2 p-3">
                <dt className="text-[11px] text-subtle">{k}</dt>
                <dd className="mt-0.5 truncate font-mono text-xs font-medium" title={v}>
                  {v}
                </dd>
              </div>
            ))}
          </dl>

          <div className="mt-4 flex flex-wrap gap-2">
            <StatusBadge
              status={services.arrayState === 'STARTED' ? 'ok' : 'warn'}
              label={`Array ${services.arrayState.toLowerCase()}`}
            />
            <Badge tone={services.dockerEnabled ? 'ok' : 'muted'}>
              Docker: {services.dockerEnabled ? 'On' : 'Off'}
            </Badge>
            <Badge tone={services.vmEnabled ? 'ok' : 'muted'}>
              VMs: {services.vmEnabled ? 'On' : 'Off'}
            </Badge>
            <Badge tone={services.sshEnabled ? 'ok' : 'muted'}>
              SSH: {services.sshEnabled ? `Port ${services.sshPort}` : 'Off'}
            </Badge>
            <Badge tone={services.smbEnabled ? 'ok' : 'muted'}>
              SMB: {services.smbEnabled ? 'On' : 'Off'}
            </Badge>
            <Badge tone={services.nfsEnabled ? 'info' : 'muted'}>
              NFS: {services.nfsEnabled ? 'On' : 'Off'}
            </Badge>
          </div>
        </Card>

        <Card aria-labelledby="flash-h">
          <CardHeader
            id="flash-h"
            icon={<HardDrive />}
            eyebrow="Boot device"
            title={flash ? `Flash (${flash.device})` : 'USB Flash'}
          />
          {flash ? (
            <div className="space-y-3">
              <p className="truncate text-xs text-muted" title={flash.model}>
                {flash.model}
              </p>
              <div>
                <div className="mb-1.5 flex items-baseline justify-between">
                  <span className="text-2xl font-semibold tabular">{bytes(flash.usedBytes, 1)}</span>
                  <span className="text-xs text-subtle tabular">
                    of {bytes(flash.fsSizeBytes || flash.sizeBytes, 1)}
                  </span>
                </div>
                <Meter
                  value={flashPct}
                  label="Flash drive usage"
                  tone={flashPct > 85 ? 'warn' : undefined}
                />
              </div>
              <p className="text-xs text-subtle">
                Filesystem: <span className="font-mono text-muted">{flash.fs}</span>
              </p>
              {admin && (
                <a
                  href={capabilities.hasBootConfig ? api.toolsFlashBackupUrl() : undefined}
                  aria-disabled={!capabilities.hasBootConfig || undefined}
                  tabIndex={!capabilities.hasBootConfig ? -1 : undefined}
                  className={cn(
                    'btn btn-sm w-full',
                    !capabilities.hasBootConfig && 'pointer-events-none opacity-50',
                  )}
                >
                  <FileArchive />
                  Backup flash config (.zip)
                </a>
              )}
              <p className="text-[11px] text-subtle">
                Backs up configs, container templates, plugins &amp; share settings (excludes
                passwords, license &amp; SSH keys).
              </p>
            </div>
          ) : (
            <p className="text-sm text-subtle">
              Mount <code className="font-mono">/var/local/emhttp</code> to inspect the unRAID boot
              device.
            </p>
          )}
        </Card>
      </div>

      <Card aria-labelledby="hw-h">
        <CardHeader
          id="hw-h"
          icon={<CircuitBoard />}
          eyebrow="System profiler"
          title="Hardware & CPU scaling"
          actions={
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={hardware.virtSupported ? 'ok' : 'warn'}>
                {hardware.virtSupported ? 'VT-x / AMD-V' : 'No HVM'}
              </Badge>
              <Badge tone={hardware.iommuEnabled ? 'ok' : 'muted'}>
                {hardware.iommuEnabled
                  ? `IOMMU (${hardware.iommuGroupCount} groups)`
                  : 'IOMMU off'}
              </Badge>
            </div>
          }
        />
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-xl border border-line bg-surface-2 p-3">
            <p className="text-[11px] text-subtle">Processor</p>
            <p className="mt-0.5 text-sm font-medium">{hardware.cpuModel || '—'}</p>
            <p className="mt-1 text-xs text-subtle tabular">
              {hardware.cores}c / {hardware.threads}t
              {hardware.curFreqMhz ? ` · ${(hardware.curFreqMhz / 1000).toFixed(2)} GHz` : ''}
            </p>
          </div>
          <div className="rounded-xl border border-line bg-surface-2 p-3">
            <p className="text-[11px] text-subtle">Motherboard</p>
            <p className="mt-0.5 text-sm font-medium">
              {[hardware.boardVendor, hardware.boardName].filter(Boolean).join(' ') || '—'}
            </p>
            {hardware.boardVersion && (
              <p className="mt-1 text-xs text-subtle">Rev {hardware.boardVersion}</p>
            )}
          </div>
          <div className="rounded-xl border border-line bg-surface-2 p-3">
            <p className="text-[11px] text-subtle">BIOS / Firmware</p>
            <p className="mt-0.5 text-sm font-medium">{hardware.biosVendor || '—'}</p>
            <p className="mt-1 text-xs text-subtle">
              {[hardware.biosVersion, hardware.biosDate].filter(Boolean).join(' · ') || '—'}
            </p>
          </div>
          <div className="rounded-xl border border-line bg-surface-2 p-3">
            <p className="text-[11px] text-subtle">CPU scaling governor</p>
            {admin && hardware.availableGovernors.length > 0 && capabilities.hasSavedSsh ? (
              <select
                id="cpu-governor"
                name="cpuGovernor"
                aria-label="CPU scaling governor"
                className="input mt-1 !h-8 text-xs"
                value={hardware.governor}
                disabled={busy === 'cpu-governor'}
                onChange={(e) => void changeGovernor(e.target.value)}
              >
                {hardware.availableGovernors.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            ) : (
              <p className="mt-0.5 font-mono text-sm font-medium">{hardware.governor || '—'}</p>
            )}
            {hardware.minFreqMhz && hardware.maxFreqMhz && (
              <p className="mt-1 text-xs text-subtle tabular">
                {hardware.minFreqMhz}–{hardware.maxFreqMhz} MHz
              </p>
            )}
          </div>
        </div>
        {hardware.cmdline && (
          <div className="mt-3 rounded-xl border border-line bg-surface-2 px-3 py-2">
            <p className="text-[11px] text-subtle">
              Kernel boot parameters (<code className="font-mono">/proc/cmdline</code>)
            </p>
            <p className="mt-0.5 break-all font-mono text-[11px] text-muted">{hardware.cmdline}</p>
          </div>
        )}
      </Card>

      {admin && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card aria-labelledby="ops-h">
            <CardHeader
              id="ops-h"
              icon={<FolderSync />}
              eyebrow="Storage maintenance"
              title="Mover, disk spin & SSD trim"
              actions={
                <Badge
                  tone={services.moverRunning ? 'accent' : 'muted'}
                  live={services.moverRunning}
                >
                  {services.moverRunning ? 'Mover running' : 'Mover idle'}
                </Badge>
              }
            />
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2 p-3.5">
                <div className="min-w-0">
                  <p className="text-sm font-medium">Cache Mover</p>
                  <p className="text-xs text-subtle">Schedule: {services.moverScheduleLabel}</p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Play />}
                    loading={busy === 'mover-start'}
                    disabled={
                      services.moverRunning ||
                      (!capabilities.hasEmhttpd && !capabilities.hasSavedSsh)
                    }
                    onClick={() => void runAction('mover-start', 'Start Mover')}
                  >
                    Move now
                  </Button>
                  {services.moverRunning && capabilities.hasSavedSsh && (
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<Square />}
                      loading={busy === 'mover-stop'}
                      onClick={() => void runAction('mover-stop', 'Stop Mover')}
                    >
                      Stop
                    </Button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2 p-3.5">
                <div className="min-w-0">
                  <p className="text-sm font-medium">All array disks</p>
                  <p className="text-xs text-subtle">
                    Spin every array drive up or down at once via emhttpd.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    icon={<Zap />}
                    loading={busy === 'spin-all-up'}
                    disabled={!capabilities.hasEmhttpd}
                    onClick={() => void runAction('spin-all-up', 'Spin all up')}
                  >
                    Spin up
                  </Button>
                  <Button
                    size="sm"
                    icon={<Moon />}
                    loading={busy === 'spin-all-down'}
                    disabled={!capabilities.hasEmhttpd}
                    onClick={() => void runAction('spin-all-down', 'Spin all down')}
                  >
                    Spin down
                  </Button>
                </div>
              </div>

              <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      SSD Trim (<code className="font-mono text-xs">fstrim -av</code>)
                    </p>
                    <p className="text-xs text-subtle">
                      Discard unused blocks on mounted SSD/NVMe pools via SSH.
                    </p>
                  </div>
                  {capabilities.hasSavedSsh ? (
                    <Button
                      size="sm"
                      icon={<RefreshCw />}
                      loading={busy === 'fstrim'}
                      onClick={() => void runTrim()}
                    >
                      Run trim
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" icon={<Terminal />} onClick={onOpenSsh}>
                      Save SSH first
                    </Button>
                  )}
                </div>
                {trimOutput && (
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label="SSD trim output"
                    className="mt-3 max-h-40 overflow-auto rounded-xl border border-line bg-raised p-2.5 font-mono text-[11px] text-muted"
                  >
                    {trimOutput}
                  </pre>
                )}
              </div>
            </div>
          </Card>

          <div className="space-y-4">
            <Card aria-labelledby="diag-h">
              <CardHeader
                id="diag-h"
                icon={<Download />}
                eyebrow="Tools → Diagnostics"
                title="System diagnostics bundle"
              />
              <p className="text-sm text-muted">
                Download a zip archive with system summary, PCI/IOMMU/USB map, SMART reports,
                sanitized configs, installed plugins, and recent syslog.
              </p>
              <div className="mt-3 rounded-2xl border border-line bg-surface-2 p-3">
                <Switch
                  checked={anonymize}
                  onChange={setAnonymize}
                  label="Anonymize diagnostics"
                  description="Masks IP addresses, MAC addresses, and disk serial numbers before packaging."
                />
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <a href={api.toolsDiagnosticsUrl(anonymize)} className="btn btn-primary btn-sm">
                  <Download />
                  Download diagnostics (.zip)
                </a>
                {capabilities.hasBootConfig && (
                  <a href={api.toolsFlashBackupUrl()} className="btn btn-sm">
                    <FileArchive />
                    Flash config backup (.zip)
                  </a>
                )}
              </div>
            </Card>

            <Card aria-labelledby="pwr-h">
              <CardHeader
                id="pwr-h"
                icon={<Power />}
                eyebrow="Power control"
                title="Reboot or shut down"
              />
              <p className="text-sm text-muted">
                Cleanly stops the array, Docker containers, and VMs before rebooting or powering off{' '}
                <b className="text-ink">{identity.name}</b>.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  variant="danger"
                  icon={<RotateCw />}
                  loading={busy === 'reboot'}
                  disabled={!canPower}
                  onClick={() => void confirmPower('reboot')}
                >
                  Reboot server
                </Button>
                <Button
                  variant="danger"
                  icon={<PowerOff />}
                  loading={busy === 'shutdown'}
                  disabled={!canPower}
                  onClick={() => void confirmPower('shutdown')}
                >
                  Shut down
                </Button>
              </div>
              {!canPower && (
                <p className="mt-2 text-xs text-subtle">
                  Mount <code className="font-mono">/var/run/emhttpd.socket</code> or save SSH
                  credentials to enable power control.
                </p>
              )}
            </Card>
          </div>
        </div>
      )}

      {admin && settings && settings.userScripts.length > 0 && (
        <Card aria-labelledby="us-h">
          <CardHeader
            id="us-h"
            icon={<FileCode />}
            eyebrow="CA User Scripts"
            title={`${settings.userScripts.length} ${settings.userScripts.length === 1 ? 'script' : 'scripts'} found`}
            actions={
              !capabilities.hasSavedSsh ? (
                <Button size="sm" variant="ghost" icon={<Terminal />} onClick={onOpenSsh}>
                  Save SSH to run scripts
                </Button>
              ) : undefined
            }
          />
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {settings.userScripts.map((s) => (
              <li
                key={s.id}
                className="flex flex-col justify-between gap-3 rounded-2xl border border-line bg-surface-2 p-3.5"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-medium">{s.name}</p>
                    <Badge tone={s.schedule !== 'disabled' ? 'accent' : 'muted'}>
                      {s.schedule === 'custom' && s.customCron ? s.customCron : s.schedule}
                    </Badge>
                  </div>
                  {s.description && <p className="mt-1 text-xs text-muted">{s.description}</p>}
                  <p className="mt-1 text-[11px] text-subtle">
                    {s.lines} lines · <code className="font-mono">{s.id}</code>
                  </p>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button
                    size="sm"
                    icon={<Play />}
                    loading={busy === `script:${s.id}`}
                    disabled={!capabilities.hasSavedSsh}
                    onClick={() => void runScript(s.id, s.name)}
                  >
                    Run script
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Modal
        open={Boolean(scriptResult)}
        onClose={() => setScriptResult(null)}
        size="lg"
        icon={<Cpu />}
        title={scriptResult ? scriptResult.name : 'Script output'}
        description={
          scriptResult?.ok
            ? 'Completed with exit code 0.'
            : 'Completed with a non-zero exit code.'
        }
        footer={<Button onClick={() => setScriptResult(null)}>Close</Button>}
      >
        {scriptResult && (
          <pre
            tabIndex={0}
            role="region"
            aria-label={`${scriptResult.name} output`}
            className="max-h-[55vh] overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-[#0b0e14] p-3.5 font-mono text-xs text-[#d6deeb]"
          >
            {scriptResult.output}
          </pre>
        )}
      </Modal>
    </div>
  );
}

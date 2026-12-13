import { useEffect, useState } from 'react';
import { api, type UnraidSettingsResponse } from '@/api';
import { copyText } from '@/lib/clipboard';
import { cn } from '@/lib/format';
import { safeSameOriginPath } from '@/lib/webui';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import {
  Calendar,
  Container,
  Copy,
  ExternalLink,
  FileCode,
  HardDrive,
  MonitorPlay,
  Network,
  Save,
  Server,
  Shield,
  SlidersHorizontal,
  Terminal,
  Wifi,
} from '@/components/icons';

const SPINDOWN_OPTIONS = [
  { value: 0, label: 'Never' },
  { value: 15, label: '15 minutes' },
  { value: 30, label: '30 minutes' },
  { value: 45, label: '45 minutes' },
  { value: 60, label: '1 hour' },
  { value: 120, label: '2 hours' },
  { value: 240, label: '4 hours' },
  { value: 480, label: '8 hours' },
];

type SettingsPatch = Parameters<typeof api.toolsUpdateSettings>[0];

export function SettingsTab({
  settings,
  loading,
  error,
  onRetry,
  onUpdated,
  onOpenSsh,
}: {
  settings?: UnraidSettingsResponse;
  loading: boolean;
  error?: Error | null;
  onRetry?: () => void;
  onUpdated: (s: UnraidSettingsResponse) => void;
  onOpenSsh: () => void;
}) {
  const toast = useToast();

  const [startArray, setStartArray] = useState(false);
  const [spindownDelay, setSpindownDelay] = useState(0);
  const [mdWriteMethod, setMdWriteMethod] = useState('auto');
  const [shutdownTimeout, setShutdownTimeout] = useState('90');

  const [comment, setComment] = useState('');
  const [model, setModel] = useState('');
  const [workgroup, setWorkgroup] = useState('WORKGROUP');
  const [localTld, setLocalTld] = useState('local');
  const [useNtp, setUseNtp] = useState(true);
  const [ntpList, setNtpList] = useState('');

  const [moverLogging, setMoverLogging] = useState(false);
  const [moverSchedule, setMoverSchedule] = useState('');

  const [cfgName, setCfgName] = useState<'go' | 'smb-extra.conf' | 'vfio-pci.cfg'>('go');
  const [cfgDraft, setCfgDraft] = useState('');
  const [cfgDirty, setCfgDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    setStartArray(settings.disk.startArray);
    setSpindownDelay(settings.disk.spindownDelay);
    setMdWriteMethod(settings.disk.mdWriteMethod);
    setShutdownTimeout(String(settings.disk.shutdownTimeout));
    setComment(settings.ident.comment);
    setModel(settings.ident.model);
    setWorkgroup(settings.ident.workgroup);
    setLocalTld(settings.ident.localTld);
    setUseNtp(settings.ident.useNtp);
    setNtpList(settings.ident.ntpServers.join(', '));
    setMoverLogging(settings.share.moverLogging);
    setMoverSchedule(settings.share.moverSchedule);
  }, [settings]);

  useEffect(() => {
    if (!settings) return;
    const f = settings.configFiles.find((x) => x.name === cfgName);
    setCfgDraft(f?.content ?? '');
    setCfgDirty(false);
  }, [settings, cfgName]);

  if (loading && !settings) {
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-64" />
        <Skeleton className="h-64" />
      </div>
    );
  }
  if (error && !settings) return <ErrorState error={error} onRetry={onRetry} />;
  if (!settings) return null;

  const { capabilities, ident, disk, share, docker, vm, network, schedules, configFiles } =
    settings;
  const canEditDisk =
    capabilities.canEditViaEmcmd || capabilities.canEditViaSsh || capabilities.canEditDirectly;
  const canEditBootCfg = capabilities.canEditViaSsh || capabilities.canEditDirectly;
  const unraidLink = (sub: string) => safeSameOriginPath(capabilities.unraidUrl, sub);

  const saveSection = async (
    key: 'disk' | 'ident' | 'share',
    body: SettingsPatch,
    label: string,
  ) => {
    setBusy(key);
    try {
      const res = await api.toolsUpdateSettings(body);
      onUpdated(res.settings);
      toast.success(`${label} saved`, `Applied via ${res.applied.join(', ')}`);
    } catch (e) {
      toast.error(`Couldn’t save ${label.toLowerCase()}`, (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveConfigFile = async () => {
    setBusy('cfg');
    try {
      const res = await api.toolsSaveConfigFile(cfgName, cfgDraft);
      setCfgDirty(false);
      toast.success(`/boot/config/${cfgName} saved`, `Written via ${res.via}`);
      const refreshed = await api.toolsSettings();
      onUpdated(refreshed);
    } catch (e) {
      toast.error(`Couldn’t save ${cfgName}`, (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const curFile = configFiles.find((f) => f.name === cfgName);

  return (
    <div className="stagger space-y-4">
      <div className="glass flex flex-wrap items-center justify-between gap-3 !rounded-2xl px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={canEditBootCfg ? 'ok' : canEditDisk ? 'info' : 'warn'}>
            {canEditBootCfg
              ? capabilities.canEditDirectly
                ? 'Direct write'
                : 'SSH write ready'
              : canEditDisk
                ? 'Disk edits via emhttpd'
                : 'Read-only mounts'}
          </Badge>
          <span className="text-muted">
            {canEditBootCfg
              ? 'Disk settings, identification, mover settings, and boot config files can be edited right here.'
              : 'Viewing real unRAID configs from /boot/config & emhttp. Save your SSH credentials to edit config files directly from Halo.'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {!canEditBootCfg && (
            <Button size="sm" variant="ghost" icon={<Terminal />} onClick={onOpenSsh}>
              Configure SSH
            </Button>
          )}
          {unraidLink('/Settings') && (
            <a
              href={unraidLink('/Settings')!}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
            >
              <ExternalLink />
              unRAID Settings
            </a>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card aria-labelledby="us-disk">
          <CardHeader
            id="us-disk"
            icon={<HardDrive />}
            eyebrow="Settings → Disk Settings"
            title="Array & disk behavior"
            actions={
              unraidLink('/Settings/DiskSettings') && (
                <a
                  href={unraidLink('/Settings/DiskSettings')!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost btn-sm"
                >
                  <ExternalLink />
                  unRAID
                </a>
              )
            }
          />
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void saveSection(
                'disk',
                {
                  disk: {
                    startArray,
                    spindownDelay: Number(spindownDelay),
                    mdWriteMethod,
                    shutdownTimeout: Number(shutdownTimeout) || 90,
                  },
                },
                'Disk settings',
              );
            }}
          >
            <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
              <Switch
                checked={startArray}
                onChange={setStartArray}
                disabled={!canEditDisk}
                label="Enable auto-start"
                description="Automatically start the array and pools when unRAID boots."
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Default spin-down delay">
                <select
                  className="input"
                  value={spindownDelay}
                  disabled={!canEditDisk}
                  onChange={(e) => setSpindownDelay(Number(e.target.value))}
                >
                  {SPINDOWN_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                  {!SPINDOWN_OPTIONS.some((o) => o.value === spindownDelay) && (
                    <option value={spindownDelay}>{spindownDelay} minutes (custom)</option>
                  )}
                </select>
              </Field>
              <Field
                label="Tunable (md_write_method)"
                hint="Reconstruct Write (Turbo Write) speeds up array writes while keeping all disks spun up."
              >
                <select
                  className="input"
                  value={mdWriteMethod}
                  disabled={!canEditDisk}
                  onChange={(e) => setMdWriteMethod(e.target.value)}
                >
                  <option value="auto">Auto</option>
                  <option value="0">Read / Modify / Write</option>
                  <option value="1">Reconstruct Write (Turbo)</option>
                </select>
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="Shutdown timeout (s)">
                <input
                  className="input tabular"
                  type="number"
                  inputMode="numeric"
                  min={15}
                  max={600}
                  disabled={!canEditDisk}
                  value={shutdownTimeout}
                  onChange={(e) => setShutdownTimeout(e.target.value)}
                />
              </Field>
              <div className="rounded-xl border border-line bg-surface-2 p-3">
                <p className="text-[11px] text-subtle">Default filesystem</p>
                <p className="mt-1 font-mono text-sm font-medium uppercase">
                  {disk.defaultFsType}
                </p>
              </div>
              <div className="rounded-xl border border-line bg-surface-2 p-3">
                <p className="text-[11px] text-subtle">Temp thresholds</p>
                <p className="mt-1 text-xs font-medium tabular">
                  HDD {disk.hotTemp}° / {disk.critTemp}° · NVMe {disk.nvmeHotTemp}° /{' '}
                  {disk.nvmeCritTemp}°
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end">
              <Button
                variant="primary"
                size="sm"
                type="submit"
                icon={<Save />}
                loading={busy === 'disk'}
                disabled={!canEditDisk}
              >
                Apply disk settings
              </Button>
            </div>
          </form>
        </Card>

        <Card aria-labelledby="us-ident">
          <CardHeader
            id="us-ident"
            icon={<Server />}
            eyebrow="Settings → Identification & Management"
            title="Identity, time & access"
            actions={
              unraidLink('/Settings/Identification') && (
                <a
                  href={unraidLink('/Settings/Identification')!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost btn-sm"
                >
                  <ExternalLink />
                  unRAID
                </a>
              )
            }
          />
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void saveSection(
                'ident',
                {
                  ident: {
                    comment,
                    model,
                    workgroup,
                    localTld,
                    useNtp,
                    ntpServers: ntpList
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  },
                },
                'Identification',
              );
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Description / comment">
                <input
                  className="input"
                  disabled={!canEditBootCfg}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="Media server"
                />
              </Field>
              <Field label="Model">
                <input
                  className="input"
                  disabled={!canEditBootCfg}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="Custom"
                />
              </Field>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Field label="SMB Workgroup">
                <input
                  className="input font-mono text-xs"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={!canEditBootCfg}
                  value={workgroup}
                  onChange={(e) => setWorkgroup(e.target.value)}
                />
              </Field>
              <Field label="Local TLD">
                <input
                  className="input font-mono text-xs"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={!canEditBootCfg}
                  value={localTld}
                  onChange={(e) => setLocalTld(e.target.value)}
                />
              </Field>
              <div className="rounded-xl border border-line bg-surface-2 p-2.5">
                <p className="text-[11px] text-subtle">Timezone</p>
                <p
                  className="mt-1 truncate font-mono text-xs font-medium"
                  title={ident.timezone}
                >
                  {ident.timezone || '—'}
                </p>
              </div>
            </div>

            <div className="rounded-2xl border border-line bg-surface-2 p-3">
              <Switch
                checked={useNtp}
                onChange={setUseNtp}
                disabled={!canEditBootCfg}
                label="Use NTP time sync"
                description="Keep server clock synchronized over the network."
              />
              {useNtp && (
                <input
                  id="unraid-ntp-servers"
                  name="ntpServers"
                  className="input mt-2.5 !h-9 font-mono text-xs"
                  aria-label="NTP servers (comma-separated)"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={!canEditBootCfg}
                  placeholder="pool.ntp.org, time.cloudflare.com"
                  value={ntpList}
                  onChange={(e) => setNtpList(e.target.value)}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Badge tone="muted">HTTP :{ident.port}</Badge>
              <Badge tone="muted">HTTPS :{ident.portSsl}</Badge>
              <Badge tone={ident.useSsl === 'no' ? 'warn' : 'ok'}>SSL: {ident.useSsl}</Badge>
              <Badge tone={ident.useSsh ? 'ok' : 'warn'}>
                SSH: {ident.useSsh ? `:${ident.portSsh}` : 'Off'}
              </Badge>
              {ident.useTelnet && <Badge tone="danger">Telnet enabled</Badge>}
            </div>

            <div className="flex items-center justify-end">
              <Button
                variant="primary"
                size="sm"
                type="submit"
                icon={<Save />}
                loading={busy === 'ident'}
                disabled={!canEditBootCfg}
              >
                Apply identification
              </Button>
            </div>
          </form>
        </Card>

        <Card aria-labelledby="us-share">
          <CardHeader
            id="us-share"
            icon={<SlidersHorizontal />}
            eyebrow="Settings → Global Share & Mover"
            title="Shares & Mover schedule"
          />
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void saveSection(
                'share',
                { share: { moverLogging, moverSchedule } },
                'Share & Mover settings',
              );
            }}
          >
            <div className="flex flex-wrap gap-2">
              <Badge tone={share.userShares ? 'ok' : 'warn'}>
                User Shares: {share.userShares ? 'Enabled' : 'Disabled'}
              </Badge>
              <Badge tone={share.smbEnabled ? 'ok' : 'muted'}>
                SMB: {share.smbEnabled ? 'On' : 'Off'}
              </Badge>
              <Badge tone={share.nfsEnabled ? 'info' : 'muted'}>
                NFS: {share.nfsEnabled ? 'On' : 'Off'}
              </Badge>
              <Badge tone={share.avahiEnabled ? 'ok' : 'muted'}>
                mDNS / Avahi: {share.avahiEnabled ? 'On' : 'Off'}
              </Badge>
            </div>
            {(share.globalInclude || share.globalExclude) && (
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-xl border border-line bg-surface-2 p-2.5">
                  <dt className="text-subtle">Included disks</dt>
                  <dd className="mt-0.5 font-mono">{share.globalInclude || 'All'}</dd>
                </div>
                <div className="rounded-xl border border-line bg-surface-2 p-2.5">
                  <dt className="text-subtle">Excluded disks</dt>
                  <dd className="mt-0.5 font-mono">{share.globalExclude || 'None'}</dd>
                </div>
              </dl>
            )}
            <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
              <Switch
                checked={moverLogging}
                onChange={setMoverLogging}
                disabled={!canEditBootCfg}
                label="Mover logging"
                description="Log moved files to syslog (can be noisy during large transfers)."
              />
            </div>
            <Field label="Mover cron schedule" hint={`Current: ${share.moverScheduleLabel}`}>
              <input
                className="input font-mono text-xs"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={!canEditBootCfg}
                placeholder="40 3 * * *"
                value={moverSchedule}
                onChange={(e) => setMoverSchedule(e.target.value)}
              />
            </Field>
            <div className="flex items-center justify-end">
              <Button
                variant="primary"
                size="sm"
                type="submit"
                icon={<Save />}
                loading={busy === 'share'}
                disabled={!canEditBootCfg}
              >
                Apply share settings
              </Button>
            </div>
          </form>
        </Card>

        <Card aria-labelledby="us-svc">
          <CardHeader
            id="us-svc"
            icon={<Container />}
            eyebrow="Settings → Docker & VM Manager"
            title="Service configuration"
          />
          <div className="space-y-3">
            <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <Container className="size-4 text-accent" aria-hidden />
                  Docker
                </p>
                <StatusBadge
                  status={docker.enabled ? 'ok' : 'exited'}
                  label={docker.enabled ? 'Enabled' : 'Disabled'}
                />
              </div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-subtle">vDisk / Directory</dt>
                  <dd className="truncate font-mono" title={docker.imageFile}>
                    {docker.imageFile || '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle">vDisk size</dt>
                  <dd className="font-mono">
                    {docker.imageSizeGb ? `${docker.imageSizeGb} GB` : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle">Custom network</dt>
                  <dd className="font-mono">{docker.customNetworks || 'default'}</dd>
                </div>
                <div>
                  <dt className="text-subtle">Host access</dt>
                  <dd>{docker.allowHostAccess ? 'Enabled' : 'Disabled'}</dd>
                </div>
                <div>
                  <dt className="text-subtle">Log rotation</dt>
                  <dd>
                    {docker.logRotation
                      ? `On (${docker.logMaxSize || '50m'} × ${docker.logMaxFiles || 1})`
                      : 'Off'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-sm font-medium">
                  <MonitorPlay className="size-4 text-accent" aria-hidden />
                  VM Manager (libvirt)
                </p>
                <StatusBadge
                  status={vm.enabled ? 'ok' : 'exited'}
                  label={vm.enabled ? 'Enabled' : 'Disabled'}
                />
              </div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-subtle">Libvirt storage</dt>
                  <dd className="truncate font-mono" title={vm.imageFile}>
                    {vm.imageFile || '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle">Default bridge</dt>
                  <dd className="font-mono">{vm.bridge || '—'}</dd>
                </div>
                <div>
                  <dt className="text-subtle">Domains path</dt>
                  <dd className="truncate font-mono" title={vm.mediaDir}>
                    {vm.mediaDir || '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle">ISO library</dt>
                  <dd className="truncate font-mono" title={vm.isoDir}>
                    {vm.isoDir || '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-subtle">PCIe ACS override</dt>
                  <dd className="font-mono">{vm.acsOverride}</dd>
                </div>
                <div>
                  <dt className="text-subtle">VFIO unsafe interrupts</dt>
                  <dd>{vm.vfioUnsafeInterrupts ? 'Allowed' : 'No'}</dd>
                </div>
              </dl>
            </div>
          </div>
        </Card>
      </div>

      <Card aria-labelledby="us-net">
        <CardHeader
          id="us-net"
          icon={<Network />}
          eyebrow="Settings → Network & VPN"
          title="Network interfaces & WireGuard"
          actions={
            unraidLink('/Settings/NetworkSettings') && (
              <a
                href={unraidLink('/Settings/NetworkSettings')!}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-ghost btn-sm"
              >
                <ExternalLink />
                unRAID Network
              </a>
            )
          }
        />
        {network.interfaces.length === 0 ? (
          <p className="text-sm text-subtle">No network interface configuration found.</p>
        ) : (
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label="Configured unRAID network interfaces"
          >
            <table className="table">
              <caption className="sr-only">Configured unRAID network interfaces</caption>
              <thead>
                <tr>
                  <th scope="col">Interface</th>
                  <th scope="col">Status</th>
                  <th scope="col">Address</th>
                  <th scope="col">Gateway / DNS</th>
                  <th scope="col">Mode</th>
                  <th scope="col">MTU / MAC</th>
                </tr>
              </thead>
              <tbody>
                {network.interfaces.map((n) => (
                  <tr key={n.name}>
                    <td className="font-mono font-medium">
                      {n.name}
                      {n.description && (
                        <span className="block font-sans text-[11px] font-normal text-subtle">
                          {n.description}
                        </span>
                      )}
                    </td>
                    <td>
                      <StatusBadge
                        status={n.up ? 'ok' : 'exited'}
                        label={
                          n.up
                            ? n.speedMbps
                              ? n.speedMbps >= 1000
                                ? `${n.speedMbps / 1000} GbE`
                                : `${n.speedMbps} MbE`
                              : 'Up'
                            : 'Down'
                        }
                      />
                    </td>
                    <td className="font-mono text-xs">
                      {n.ip || '—'}
                      {n.netmask && <span className="block text-subtle">{n.netmask}</span>}
                    </td>
                    <td className="font-mono text-xs">
                      {n.gateway || '—'}
                      {n.dns.length > 0 && (
                        <span className="block text-subtle">DNS {n.dns.join(', ')}</span>
                      )}
                    </td>
                    <td>
                      <div className="flex flex-wrap gap-1">
                        <Badge tone="muted">{n.dhcp ? 'DHCP' : 'Static'}</Badge>
                        {n.bonding && <Badge tone="info">Bond</Badge>}
                        {n.bridging && <Badge tone="accent">Bridge</Badge>}
                      </div>
                    </td>
                    <td className="font-mono text-xs text-muted">
                      MTU {n.mtu}
                      {n.mac && <span className="block text-subtle">{n.mac}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {network.wireguard.length > 0 && (
          <div className="mt-4 border-t border-line pt-4">
            <p className="eyebrow mb-2 flex items-center gap-1.5">
              <Shield className="size-3.5 text-accent" aria-hidden />
              WireGuard VPN Tunnels
            </p>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {network.wireguard.map((wg) => (
                <li
                  key={wg.name}
                  className="rounded-xl border border-line bg-surface-2 p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-mono font-semibold">
                      <Wifi className="size-3.5 text-accent" aria-hidden />
                      {wg.name}
                    </span>
                    <Badge tone="accent">
                      {wg.peers} {wg.peers === 1 ? 'peer' : 'peers'}
                    </Badge>
                  </div>
                  <p className="mt-1 font-mono text-muted">
                    {wg.address || '—'}
                    {wg.listenPort ? ` · :${wg.listenPort}` : ''}
                  </p>
                  {wg.endpoints.length > 0 && (
                    <p className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                      {wg.endpoints.join(', ')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <Card aria-labelledby="us-cron">
        <CardHeader
          id="us-cron"
          icon={<Calendar />}
          eyebrow="Settings → Scheduler"
          title={`Scheduled tasks (${schedules.length})`}
        />
        {schedules.length === 0 ? (
          <p className="text-sm text-subtle">
            No Dynamix <code className="font-mono">.cron</code> schedules found in{' '}
            <code className="font-mono">/boot/config/plugins/dynamix</code>.
          </p>
        ) : (
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label="Scheduled unRAID cron tasks"
          >
            <table className="table">
              <caption className="sr-only">Scheduled unRAID cron tasks</caption>
              <thead>
                <tr>
                  <th scope="col">Task</th>
                  <th scope="col">Schedule</th>
                  <th scope="col">Cron</th>
                  <th scope="col">Command</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((j, idx) => (
                  <tr key={`${j.file}-${idx}`}>
                    <td className="font-medium">{j.description}</td>
                    <td>
                      <Badge tone="info">{j.scheduleLabel}</Badge>
                    </td>
                    <td className="font-mono text-xs text-muted">{j.schedule}</td>
                    <td
                      className="max-w-md truncate font-mono text-xs text-subtle"
                      title={j.command}
                    >
                      {j.command}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card aria-labelledby="us-cfg">
        <CardHeader
          id="us-cfg"
          icon={<FileCode />}
          eyebrow="Flash boot configs"
          title={curFile?.path ?? `/boot/config/${cfgName}`}
          actions={
            <Segmented
              label="Boot config file"
              value={cfgName}
              onChange={(v) => setCfgName(v)}
              options={[
                { value: 'go', label: 'go' },
                { value: 'smb-extra.conf', label: 'smb-extra.conf' },
                { value: 'vfio-pci.cfg', label: 'vfio-pci.cfg' },
              ]}
            />
          }
        />
        {curFile && <p className="mb-3 text-xs text-muted">{curFile.description}</p>}
        <textarea
          aria-label={`Contents of ${cfgName}`}
          className={cn(
            'input min-h-[12rem] font-mono text-xs leading-relaxed',
            !canEditBootCfg && 'opacity-85',
          )}
          spellCheck={false}
          readOnly={!canEditBootCfg}
          value={cfgDraft}
          placeholder={curFile?.exists ? '' : `# /boot/config/${cfgName} does not exist yet`}
          onChange={(e) => {
            setCfgDraft(e.target.value);
            setCfgDirty(true);
          }}
        />
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<Copy />}
            onClick={() => void copyText(cfgDraft).then(() => toast.info(`Copied ${cfgName}`))}
          >
            Copy
          </Button>
          <div className="flex items-center gap-2">
            {!canEditBootCfg && (
              <span className="text-xs text-subtle">
                Save SSH credentials in SSH Terminal to edit &amp; write back to flash.
              </span>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={<Save />}
              loading={busy === 'cfg'}
              disabled={!canEditBootCfg || !cfgDirty}
              onClick={() => void saveConfigFile()}
            >
              Save {cfgName}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

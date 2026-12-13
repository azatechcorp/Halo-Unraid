import { useMemo, useState } from 'react';
import { api } from '@/api';
import { useResource } from '@/hooks/useResource';
import { cn } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import {
  Container,
  Cpu,
  Microchip,
  MonitorPlay,
  RefreshCw,
  Search,
  ShieldCheck,
  Usb,
  X,
} from '@/components/icons';

export function DevicesTab() {
  const devices = useResource('tools-devices', api.toolsDevices);
  const pinning = useResource('tools-cpu-pinning', api.toolsCpuPinning);
  const [q, setQ] = useState('');
  const [vfioOnly, setVfioOnly] = useState(false);

  const needle = q.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (!devices.data) return [];
    return devices.data.iommuGroups
      .map((g) => ({
        ...g,
        devices: g.devices.filter((d) => {
          if (vfioOnly && !d.vfioBound && !d.vfioConfigured) return false;
          if (!needle) return true;
          const hay =
            `${g.group} ${d.address} ${d.vendorId}:${d.deviceId} ${d.vendorName} ${d.className} ${d.model} ${d.driver}`.toLowerCase();
          return hay.includes(needle);
        }),
      }))
      .filter((g) => g.devices.length > 0);
  }, [devices.data, needle, vfioOnly]);

  const filteredUngrouped = useMemo(() => {
    if (!devices.data) return [];
    return devices.data.ungroupedPci.filter((d) => {
      if (vfioOnly && !d.vfioBound && !d.vfioConfigured) return false;
      if (!needle) return true;
      const hay =
        `${d.address} ${d.vendorId}:${d.deviceId} ${d.vendorName} ${d.className} ${d.model} ${d.driver}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [devices.data, needle, vfioOnly]);

  const filteredUsb = useMemo(() => {
    if (!devices.data) return [];
    if (!needle) return devices.data.usb;
    return devices.data.usb.filter((u) =>
      `${u.vendorId}:${u.productId} ${u.manufacturer} ${u.product}`
        .toLowerCase()
        .includes(needle),
    );
  }, [devices.data, needle]);

  const totalPci =
    (devices.data?.iommuGroups.reduce((s, g) => s + g.devices.length, 0) ?? 0) +
    (devices.data?.ungroupedPci.length ?? 0);
  const vfioCount = (devices.data?.iommuGroups.flatMap((g) => g.devices) ?? [])
    .concat(devices.data?.ungroupedPci ?? [])
    .filter((d) => d.vfioBound || d.vfioConfigured).length;

  const pin = pinning.data;
  const isoSet = useMemo(() => new Set(pin?.isolated ?? []), [pin]);

  return (
    <div className="stagger space-y-4">
      <Card aria-labelledby="cpu-pin-h">
        <CardHeader
          id="cpu-pin-h"
          icon={<Cpu />}
          eyebrow="Settings → CPU Pinning"
          title={
            pin
              ? `${pin.pairs.length} physical cores · ${pin.totalThreads} threads`
              : 'CPU topology & pinning'
          }
          actions={
            <div className="flex flex-wrap items-center gap-1.5">
              {pin && pin.isolated.length > 0 && (
                <Badge tone="warn">{pin.isolated.length} isolated</Badge>
              )}
              {pin && pin.vms.length > 0 && (
                <Badge tone="accent">
                  {pin.vms.length} pinned {pin.vms.length === 1 ? 'VM' : 'VMs'}
                </Badge>
              )}
              {pin && pin.containers.length > 0 && (
                <Badge tone="info">
                  {pin.containers.length} pinned{' '}
                  {pin.containers.length === 1 ? 'container' : 'containers'}
                </Badge>
              )}
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw />}
                loading={pinning.refreshing}
                onClick={() => void pinning.refresh()}
              >
                Refresh
              </Button>
            </div>
          }
        />

        {pinning.error && !pin ? (
          <ErrorState error={pinning.error} onRetry={pinning.refresh} />
        ) : !pin ? (
          <Skeleton className="h-32" />
        ) : pin.pairs.length === 0 ? (
          <p className="text-sm text-subtle">
            Mount <code className="font-mono">/proc</code> to inspect CPU core topology and pinning.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
              {pin.pairs.map((core) => {
                const threadIds = core.threads;
                const isIso = threadIds.some((t) => isoSet.has(t));
                const pinnedVms = pin.vms.filter((v) =>
                  threadIds.some((t) => v.vcpus.includes(t) || v.emulator.includes(t)),
                );
                const pinnedCtrs = pin.containers.filter((c) =>
                  threadIds.some((t) => c.cpus.includes(t)),
                );
                return (
                  <div
                    key={`${core.physicalId}-${core.coreId}`}
                    className={cn(
                      'rounded-xl border p-2.5 text-xs',
                      isIso
                        ? 'border-warn/40 bg-warn/5'
                        : pinnedVms.length
                          ? 'border-accent/40 bg-accent/5'
                          : pinnedCtrs.length
                            ? 'border-info/40 bg-info/5'
                            : 'border-line bg-surface-2',
                    )}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono font-semibold text-ink">
                        CPU {threadIds.join(' / ')}
                      </span>
                      {isIso && (
                        <span className="rounded bg-warn/20 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                          ISO
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {pinnedVms.map((v) => (
                        <span
                          key={v.name}
                          className="inline-flex max-w-full items-center gap-1 truncate rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent"
                          title={`VM: ${v.name}`}
                        >
                          <MonitorPlay className="size-2.5 flex-none" aria-hidden />
                          <span className="truncate">{v.name}</span>
                        </span>
                      ))}
                      {pinnedCtrs.map((c) => (
                        <span
                          key={c.name}
                          className="inline-flex max-w-full items-center gap-1 truncate rounded-md bg-info/15 px-1.5 py-0.5 text-[10px] font-medium text-info"
                          title={`Container: ${c.name}`}
                        >
                          <Container className="size-2.5 flex-none" aria-hidden />
                          <span className="truncate">{c.name}</span>
                        </span>
                      ))}
                      {!isIso && !pinnedVms.length && !pinnedCtrs.length && (
                        <span className="text-[11px] text-subtle">Host / shared</span>
                      )}
                      {isIso && !pinnedVms.length && !pinnedCtrs.length && (
                        <span className="text-[11px] text-warn/80">Isolated from host</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="text-[11px] text-subtle">
              Shows physical core + HT/SMT sibling pairs, kernel{' '}
              <code className="font-mono">isolcpus</code> isolation, libvirt VM vCPU pins, and
              Docker <code className="font-mono">--cpuset-cpus</code> assignments.
            </p>
          </div>
        )}
      </Card>

      <Card aria-labelledby="pci-h">
        <CardHeader
          id="pci-h"
          icon={<Microchip />}
          eyebrow="Tools → System Devices"
          title={`PCI devices & IOMMU groups (${totalPci})`}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={devices.data?.iommuEnabled ? 'ok' : 'muted'}>
                {devices.data?.iommuEnabled
                  ? `${devices.data.iommuGroups.length} IOMMU groups`
                  : 'IOMMU inactive'}
              </Badge>
              {vfioCount > 0 && <Badge tone="accent">{vfioCount} VFIO</Badge>}
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw />}
                loading={devices.refreshing}
                onClick={() => void devices.refresh()}
              >
                Refresh
              </Button>
            </div>
          }
        />

        <search aria-label="Filter PCI and USB devices" className="mb-4 flex flex-wrap items-center gap-2">
          <div className="input-group min-w-[14rem] flex-1">
            <Search aria-hidden />
            <input
              id="tools-devices-search"
              name="devicesSearch"
              type="search"
              className="input !h-9 pr-9"
              aria-label="Search PCI and USB devices"
              placeholder="Search PCI address, vendor, class, driver, USB…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {q && (
              <button
                type="button"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-subtle hover:text-ink"
                onClick={() => setQ('')}
              >
                <X className="size-4" />
                <span className="sr-only">Clear search</span>
              </button>
            )}
          </div>
          <button
            type="button"
            className="chip"
            aria-pressed={vfioOnly}
            onClick={() => setVfioOnly((v) => !v)}
          >
            <ShieldCheck className="size-3.5" aria-hidden />
            VFIO / Passthrough only
            <span className="count">{vfioCount}</span>
          </button>
        </search>

        {devices.error && !devices.data ? (
          <ErrorState error={devices.error} onRetry={devices.refresh} />
        ) : !devices.data ? (
          <Skeleton className="h-48" />
        ) : !devices.data.hasSys ? (
          <p className="text-sm text-subtle">
            Mount <code className="font-mono">/sys</code> into Halo to inspect PCI devices, IOMMU
            groups and USB controllers.
          </p>
        ) : filteredGroups.length === 0 && filteredUngrouped.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
            {needle || vfioOnly ? 'No PCI devices match your filter.' : 'No PCI devices detected.'}
          </p>
        ) : (
          <div className="space-y-2.5">
            {filteredGroups.map((g) => (
              <div
                key={g.group}
                className="overflow-hidden rounded-2xl border border-line bg-surface-2"
              >
                <div className="flex items-center justify-between border-b border-line px-3.5 py-2 text-xs">
                  <span className="font-semibold text-ink">IOMMU group {g.group}</span>
                  <span className="text-subtle">
                    {g.devices.length} {g.devices.length === 1 ? 'device' : 'devices'}
                  </span>
                </div>
                <ul className="divide-y divide-line">
                  {g.devices.map((d) => (
                    <li
                      key={d.address}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-xs"
                    >
                      <span className="w-24 flex-none font-mono text-muted">
                        {d.shortAddress}
                      </span>
                      <span className="w-24 flex-none font-mono text-subtle">
                        [{d.vendorId}:{d.deviceId}]
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="font-medium text-ink">
                          {d.model || `${d.vendorName} · ${d.className}`}
                        </span>
                        {d.model && <span className="ml-2 text-subtle">{d.className}</span>}
                      </span>
                      <div className="flex flex-none items-center gap-1.5">
                        {d.vfioBound && <Badge tone="accent">VFIO bound</Badge>}
                        {!d.vfioBound && d.vfioConfigured && (
                          <Badge tone="warn">VFIO at boot</Badge>
                        )}
                        {d.driver && !d.vfioBound && <Badge tone="muted">{d.driver}</Badge>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}

            {filteredUngrouped.length > 0 && (
              <div className="overflow-hidden rounded-2xl border border-line bg-surface-2">
                <div className="border-b border-line px-3.5 py-2 text-xs font-semibold text-ink">
                  PCI Devices (no IOMMU group)
                </div>
                <ul className="divide-y divide-line">
                  {filteredUngrouped.map((d) => (
                    <li
                      key={d.address}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-xs"
                    >
                      <span className="w-24 flex-none font-mono text-muted">
                        {d.shortAddress}
                      </span>
                      <span className="w-24 flex-none font-mono text-subtle">
                        [{d.vendorId}:{d.deviceId}]
                      </span>
                      <span className="min-w-0 flex-1 font-medium text-ink">
                        {d.model || `${d.vendorName} · ${d.className}`}
                      </span>
                      {d.driver && (
                        <Badge tone={d.vfioBound ? 'accent' : 'muted'}>{d.driver}</Badge>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </Card>

      <Card aria-labelledby="usb-h">
        <CardHeader
          id="usb-h"
          icon={<Usb />}
          eyebrow="USB bus"
          title={`USB devices (${filteredUsb.length})`}
        />
        {devices.error && !devices.data ? (
          <ErrorState error={devices.error} onRetry={devices.refresh} />
        ) : filteredUsb.length === 0 ? (
          <p className="text-sm text-subtle">
            {needle
              ? 'No USB devices match your search.'
              : 'No USB devices reported in /sys/bus/usb/devices.'}
          </p>
        ) : (
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label="Connected USB devices"
          >
            <table className="table">
              <caption className="sr-only">Connected USB devices</caption>
              <thead>
                <tr>
                  <th scope="col">Bus / Dev</th>
                  <th scope="col">ID</th>
                  <th scope="col">Product</th>
                  <th scope="col">Manufacturer</th>
                  <th scope="col">Speed</th>
                </tr>
              </thead>
              <tbody>
                {filteredUsb.map((u) => (
                  <tr key={u.id}>
                    <td className="font-mono text-xs tabular">
                      Bus {String(u.bus).padStart(3, '0')} · Dev{' '}
                      {String(u.device).padStart(3, '0')}
                    </td>
                    <td className="font-mono text-xs text-muted">
                      {u.vendorId}:{u.productId}
                    </td>
                    <td className="font-medium">{u.product}</td>
                    <td className="text-muted">{u.manufacturer || '—'}</td>
                    <td className="font-mono text-xs text-subtle">
                      {u.speedMbps
                        ? u.speedMbps >= 1000
                          ? `${u.speedMbps / 1000} Gbps`
                          : `${u.speedMbps} Mbps`
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

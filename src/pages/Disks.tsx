import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, type Disk } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { ago, bytes, cn, tempTone } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { DataTable, type Column, type FilterDef } from '@/components/ui/DataTable';
import { Modal } from '@/components/ui/Modal';
import { Meter } from '@/components/ui/Meter';
import { Sparkline } from '@/components/charts/Sparkline';
import { ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import {
  Check,
  ChevronRight,
  CircleCheck,
  Download,
  FileText,
  HardDrive,
  RotateCcw,
  Thermometer,
  TriangleAlert,
} from '@/components/icons';

const HINT: Record<number, string> = {
  5: 'Sectors remapped to spare area. A rising count means the surface is degrading.',
  187: 'Errors the drive could not recover with ECC.',
  197: 'Sectors waiting to be remapped. Non-zero values often precede reallocations.',
  199: 'Interface transfer errors — almost always a cable or backplane issue, not the disk.',
};

export function DisksPage() {
  const { data: a, error, refresh } = useResource('array', api.array, { interval: 10_000 });
  const [sel, setSel] = useState<string | null>(null);
  const disk = a?.disks.find((d) => d.id === sel) ?? null;
  const attention = a?.disks.filter((d) => d.health !== 'ok') ?? [];

  const filters = useMemo<FilterDef<Disk>[]>(
    () => [
      {
        key: 'health',
        label: 'Health',
        options: [
          { value: 'ok', label: 'Healthy' },
          { value: 'warn', label: 'Warnings' },
          { value: 'danger', label: 'Failing' },
        ],
        match: (d, v) => d.health === v,
      },
      {
        key: 'kind',
        label: 'Type',
        options: [
          { value: 'HDD', label: 'HDD' },
          { value: 'SSD', label: 'SSD' },
          { value: 'NVMe', label: 'NVMe' },
        ],
        match: (d, v) => d.kind === v,
      },
    ],
    [],
  );

  const columns: Column<Disk>[] = [
    {
      key: 'name',
      header: 'Device',
      sort: (d) => d.name,
      cell: (d) => (
        <div className="flex items-center gap-3">
          <span
            className={cn(
              'grid size-9 flex-none place-items-center rounded-xl border bg-surface-2 [&>svg]:size-4',
              d.health === 'ok' ? 'border-line text-accent' : 'border-warn/50 text-warn',
            )}
            aria-hidden
          >
            {d.health === 'ok' ? <HardDrive /> : <TriangleAlert />}
          </span>
          <div className="min-w-0">
            <p className="font-medium">
              {d.name} <span className="font-mono text-[11px] text-subtle">{d.device}</span>
            </p>
            <p className="truncate text-xs text-subtle">{d.model}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'health',
      header: 'SMART',
      sort: (d) => d.health,
      cell: (d) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge status={d.health} />
          {d.health === 'ok' && d.acked && <Badge icon={<Check />}>Ack</Badge>}
        </div>
      ),
    },
    {
      key: 'temp',
      header: 'Temp',
      sort: (d) => d.temp ?? -1,
      cell: (d) => (
        <span
          className={cn(
            'tabular',
            d.temp === null ? 'text-subtle' : `text-${tempTone(d.temp, d.warnTemp, d.critTemp)}`,
          )}
        >
          {d.temp === null ? 'Standby' : `${d.temp} °C`}
        </span>
      ),
    },
    {
      key: 'trend',
      header: 'Temp trend',
      hideBelow: 'xl',
      cell: (d) => (
        <div className="w-24">
          <Sparkline
            data={d.tempHistory}
            height={22}
            label={`${d.name} temperature trend`}
            color="var(--accent-2)"
          />
        </div>
      ),
    },
    {
      key: 'size',
      header: 'Size',
      sort: (d) => d.sizeBytes,
      hideBelow: 'lg',
      cell: (d) => <span className="tabular">{bytes(d.sizeBytes, 0)}</span>,
    },
    {
      key: 'poh',
      header: 'Power-on',
      sort: (d) => d.powerOnHours,
      hideBelow: 'lg',
      cell: (d) => (
        <span className="tabular text-muted">{(d.powerOnHours / 8766).toFixed(1)} yrs</span>
      ),
    },
    {
      key: 'err',
      header: 'Errors',
      sort: (d) => d.errors,
      align: 'right',
      cell: (d) => (
        <span
          className={cn(
            'tabular',
            d.errors && !d.errorsAcked ? 'font-medium text-danger' : 'text-subtle',
          )}
        >
          {d.errors}
        </span>
      ),
    },
    {
      key: 'go',
      header: '',
      align: 'right',
      cell: () => <ChevronRight className="ml-auto size-4 text-subtle" aria-hidden />,
    },
  ];

  if (error && !a) return <ErrorState error={error} onRetry={refresh} />;

  return (
    <>
      <PageHeader
        title="Disks & Health"
        description="SMART status, temperatures and error counters for every device."
      />

      {attention.length > 0 && (
        <div
          role="alert"
          className="glass mb-4 flex flex-col gap-3 border-warn/40 p-4 sm:flex-row sm:items-center"
        >
          <span
            className="grid size-10 flex-none place-items-center rounded-xl bg-warn/15 text-warn"
            aria-hidden
          >
            <TriangleAlert className="size-5" />
          </span>
          <div className="flex-1">
            <p className="font-medium">
              {attention.length} {attention.length === 1 ? 'disk needs' : 'disks need'} attention
            </p>
            <p className="text-sm text-muted">
              {attention.map((d) => d.name).join(', ')} — review SMART attributes before the next
              parity check.
            </p>
          </div>
          <Button size="sm" onClick={() => setSel(attention[0].id)}>
            Review {attention[0].name}
          </Button>
        </div>
      )}

      <DataTable
        label="disks"
        rows={a?.disks}
        columns={columns}
        rowKey={(d) => d.id}
        search={(d) => `${d.name} ${d.device} ${d.model} ${d.serial}`}
        searchPlaceholder="Search by name, model, serial…"
        filters={filters}
        initialSort={{ key: 'health', dir: 'desc' }}
        onRowClick={(d) => setSel(d.id)}
        pageSize={50}
        mobileCard={(d) => (
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {d.name} <span className="font-mono text-[11px] text-subtle">{d.device}</span>
              </p>
              <p className="truncate text-xs text-subtle">{d.model}</p>
            </div>
            <span className="text-sm tabular text-muted">
              {d.temp === null ? '—' : `${d.temp}°`}
            </span>
            <StatusBadge status={d.health} />
          </div>
        )}
      />

      <DiskDetail disk={disk} onClose={() => setSel(null)} onChanged={refresh} />
    </>
  );
}

function DiskDetail({
  disk: d,
  onClose,
  onChanged,
}: {
  disk: Disk | null;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const { can } = useAuth();
  const operator = can('operator');
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [rawSmart, setRawSmart] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(false);

  useEffect(() => {
    setRawSmart(null);
    setRawOpen(false);
  }, [d?.id]);

  const unackedAttrs = d?.smart.filter((s) => s.critical && s.raw > 0 && !s.acked) ?? [];
  const hasUnacked = Boolean(d && (unackedAttrs.length > 0 || (d.errors > 0 && !d.errorsAcked)));
  const hasAnyAck = Boolean(
    d?.acked && (Object.keys(d.acked.attrs ?? {}).length > 0 || Boolean(d.acked.errors)),
  );

  const ack = async (attrId?: number) => {
    if (!d) return;
    const key = attrId === undefined ? 'all' : `ack:${attrId}`;
    setBusy(key);
    try {
      await toast.promise(api.ackDisk(d.id, attrId), {
        loading: 'Acknowledging…',
        success:
          attrId === undefined
            ? `${d.name} warnings acknowledged`
            : 'SMART attribute acknowledged',
        error: 'Could not acknowledge warning',
      });
      await onChanged();
    } catch {
      // Toast displayed
    } finally {
      setBusy(null);
    }
  };

  const clearAck = async (attrId?: number) => {
    if (!d) return;
    const key = attrId === undefined ? 'clear-all' : `clear:${attrId}`;
    setBusy(key);
    try {
      await toast.promise(api.clearDiskAck(d.id, attrId), {
        loading: 'Clearing acknowledgment…',
        success: 'Acknowledgment cleared',
        error: 'Could not clear acknowledgment',
      });
      await onChanged();
    } catch {
      // Toast displayed
    } finally {
      setBusy(null);
    }
  };

  const toggleRawSmart = async () => {
    if (!d) return;
    if (rawOpen) {
      setRawOpen(false);
      return;
    }
    if (rawSmart === null) {
      setBusy('raw');
      try {
        const res = await api.diskSmart(d.id);
        setRawSmart(res.raw ?? '');
      } catch (e) {
        toast.error('Could not load raw SMART report', (e as Error).message);
        return;
      } finally {
        setBusy(null);
      }
    }
    setRawOpen(true);
  };

  const downloadRawSmart = () => {
    if (!d || !rawSmart) return;
    const url = URL.createObjectURL(new Blob([rawSmart], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `smart-${d.id}-${d.device || 'disk'}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <Modal
      open={Boolean(d)}
      onClose={onClose}
      size="lg"
      icon={<HardDrive />}
      title={d ? `${d.name} · ${d.device}` : ''}
      description={d ? `${d.model}${d.serial !== '—' ? ` · S/N ${d.serial}` : ''}` : undefined}
      footer={
        d && (
          <>
            <Button
              variant="ghost"
              icon={<FileText />}
              loading={busy === 'raw'}
              className="sm:mr-auto"
              onClick={() => void toggleRawSmart()}
            >
              {rawOpen ? 'Hide raw SMART' : 'Raw SMART'}
            </Button>
            {rawOpen && rawSmart && (
              <Button variant="ghost" icon={<Download />} onClick={downloadRawSmart}>
                Download .txt
              </Button>
            )}
            {operator && hasAnyAck && (
              <Button
                variant="ghost"
                icon={<RotateCcw />}
                loading={busy === 'clear-all'}
                disabled={Boolean(busy)}
                onClick={() => void clearAck()}
              >
                Clear acknowledgment
              </Button>
            )}
            {operator && hasUnacked && (
              <Button
                variant="primary"
                icon={<Check />}
                loading={busy === 'all'}
                disabled={Boolean(busy)}
                onClick={() => void ack()}
              >
                Acknowledge{' '}
                {unackedAttrs.length + (d.errors > 0 && !d.errorsAcked ? 1 : 0) === 1
                  ? 'warning'
                  : 'warnings'}
              </Button>
            )}
          </>
        )
      }
    >
      {d && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile k="Health" v={<StatusBadge status={d.health} />} />
            <Tile k="State" v={<StatusBadge status={d.status} />} />
            <Tile k="Capacity" v={bytes(d.sizeBytes, 0)} />
            <Tile
              k="Power-on"
              v={d.powerOnHours ? `${d.powerOnHours.toLocaleString()} h` : '—'}
            />
            <Tile k="Reads" v={d.reads.toLocaleString()} />
            <Tile k="Writes" v={d.writes.toLocaleString()} />
            <Tile
              k="Errors"
              v={
                <span className={d.errors && !d.errorsAcked ? 'text-danger' : ''}>
                  {d.errors}
                  {d.errorsAcked ? ' (ack)' : ''}
                </span>
              }
            />
            <Tile
              k="Status code"
              v={<span className="font-mono text-xs">{d.rawStatus || '—'}</span>}
            />
          </div>

          {hasUnacked && (
            <div className="rounded-xl border border-warn/35 bg-warn/5 p-3.5 text-sm">
              <p className="font-medium text-ink">Unacknowledged SMART or disk warning</p>
              <p className="mt-0.5 text-xs text-muted">
                Acknowledging sets the current error count as your baseline so warnings clear. Halo
                automatically warns again if any count rises.
              </p>
            </div>
          )}

          {!hasUnacked && hasAnyAck && d.acked && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ok/30 bg-ok/5 px-3.5 py-2.5 text-xs text-muted">
              <span className="flex items-center gap-2">
                <CircleCheck className="size-4 flex-none text-ok" aria-hidden />
                Warnings acknowledged {ago(d.acked.at)}
                {d.acked.by ? ` by ${d.acked.by}` : ''} — Halo will warn again automatically if any
                count rises.
              </span>
              {operator && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<RotateCcw />}
                  loading={busy === 'clear-all'}
                  disabled={Boolean(busy)}
                  onClick={() => void clearAck()}
                >
                  Undo
                </Button>
              )}
            </div>
          )}

          {d.role !== 'parity' && d.fsSizeBytes > 0 && (
            <div>
              <div className="mb-2 flex justify-between text-sm">
                <span className="text-muted">Used ({d.fs})</span>
                <span className="tabular">
                  {bytes(d.usedBytes)} of {bytes(d.fsSizeBytes, 0)}
                </span>
              </div>
              <Meter value={d.usedBytes} max={d.fsSizeBytes} label="Space used" />
            </div>
          )}

          {d.tempHistory.length > 1 && (
            <div>
              <p className="mb-2 flex items-center gap-2 text-sm text-muted">
                <Thermometer className="size-4" aria-hidden />
                Temperature since Halo started{' '}
                <span className="ml-auto tabular text-ink">{d.temp ?? '—'} °C</span>
              </p>
              <Sparkline
                data={d.tempHistory}
                height={56}
                label="Temperature trend"
                color="var(--accent-2)"
              />
            </div>
          )}

          {rawOpen && (
            <div>
              <p className="mb-2 text-sm font-medium">Raw smartctl report</p>
              <pre
                className="max-h-64 overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[11px] leading-relaxed text-ink/90"
                tabIndex={0}
                role="region"
                aria-label={`Raw smartctl report for ${d.name}`}
              >
                {rawSmart || 'No raw SMART output cached on the host yet.'}
              </pre>
            </div>
          )}

          {d.smart.length > 0 ? (
            <div>
              <p className="mb-2 text-sm font-medium">SMART attributes</p>
              <div
                className="overflow-x-auto rounded-xl border border-line"
                tabIndex={0}
                role="region"
                aria-label={`SMART attributes for ${d.name}`}
              >
                <table className="table text-[13px]">
                  <caption className="sr-only">SMART attributes for {d.name}</caption>
                  <thead>
                    <tr>
                      <th scope="col">ID</th>
                      <th scope="col">Attribute</th>
                      <th scope="col" className="text-right">
                        Value
                      </th>
                      <th scope="col" className="text-right">
                        Thresh
                      </th>
                      <th scope="col" className="text-right">
                        Raw
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.smart.map((s) => {
                      const flagged = Boolean(s.critical && s.raw > 0);
                      const acked = flagged && Boolean(s.acked);
                      const bad = flagged && !acked;
                      return (
                        <tr
                          key={s.id}
                          className={cn(bad && 'bg-warn/[0.06]', acked && 'bg-ok/[0.04]')}
                        >
                          <td className="font-mono text-subtle">{s.id}</td>
                          <td>
                            <span className="flex flex-wrap items-center gap-1.5">
                              {bad && (
                                <TriangleAlert
                                  role="img"
                                  className="size-3.5 flex-none text-warn"
                                  aria-label="Attention"
                                />
                              )}
                              {acked && (
                                <CircleCheck
                                  role="img"
                                  className="size-3.5 flex-none text-ok"
                                  aria-label="Acknowledged"
                                />
                              )}
                              <span>{s.name.replace(/_/g, ' ')}</span>
                              {acked && <Badge tone="ok">Acknowledged</Badge>}
                            </span>
                            {bad && HINT[s.id] && (
                              <span className="block text-[11px] text-muted">{HINT[s.id]}</span>
                            )}
                            {acked && (
                              <span className="block text-[11px] text-subtle">
                                Baseline {s.ackedRaw?.toLocaleString()} — warns again if count
                                rises.
                              </span>
                            )}
                          </td>
                          <td className="text-right tabular">{s.value}</td>
                          <td className="text-right tabular text-subtle">{s.thresh}</td>
                          <td
                            className={cn(
                              'text-right font-medium tabular',
                              bad && 'text-warn',
                              acked && 'text-ok',
                            )}
                          >
                            <div className="inline-flex items-center justify-end gap-2">
                              <span>{s.raw.toLocaleString()}</span>
                              {operator && bad && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon={<Check />}
                                  loading={busy === `ack:${s.id}`}
                                  disabled={Boolean(busy)}
                                  onClick={() => void ack(s.id)}
                                >
                                  Ack
                                </Button>
                              )}
                              {operator && acked && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  iconOnly
                                  icon={<RotateCcw />}
                                  loading={busy === `clear:${s.id}`}
                                  disabled={Boolean(busy)}
                                  onClick={() => void clearAck(s.id)}
                                >
                                  Clear acknowledgment for {s.name}
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <p className="rounded-xl border border-dashed border-line p-3 text-sm text-subtle">
              No SMART attributes cached for this device yet. unRAID stores them in
              /var/local/emhttp/smart after it reads the disk (open the disk in unRAID’s Main page
              once, or wait for the next poll).
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}

function Tile({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2 p-3">
      <p className="text-[11px] text-subtle">{k}</p>
      <div className="mt-1 text-sm font-medium tabular">{v}</div>
    </div>
  );
}

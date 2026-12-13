import { useEffect, useState } from 'react';
import { api, type BackupJob, type Snapshot } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { ago, bytes, cn, dateTime, duration } from '@/lib/format';
import { Card, PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Meter } from '@/components/ui/Meter';
import { Modal } from '@/components/ui/Modal';
import { Field, Switch } from '@/components/ui/Field';
import { CardSkeleton, Skeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { Ring } from '@/components/charts/Ring';
import {
  Calendar,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock,
  DatabaseBackup,
  FolderSync,
  HardDrive,
  Layers,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
  Undo2,
} from '@/components/icons';

const PRESETS = [
  { cron: '0 3 * * *', label: 'Daily at 03:00' },
  { cron: '0 */6 * * *', label: 'Every 6 hours' },
  { cron: '0 4 * * 0', label: 'Weekly · Sunday 04:00' },
  { cron: '0 2 1 * *', label: 'Monthly · day 1 at 02:00' },
];

export function BackupsPage() {
  const [hasRunning, setHasRunning] = useState(false);
  const { data, error, refresh, mutate } = useResource('backups', api.backups, {
    interval: hasRunning ? 1500 : 15_000,
  });
  const runningJobs = data?.filter((j) => j.status === 'running').length ?? 0;
  useEffect(() => {
    setHasRunning(runningJobs > 0);
  }, [runningJobs]);

  const [editing, setEditing] = useState<BackupJob | 'new' | null>(null);
  const [restoring, setRestoring] = useState<BackupJob | null>(null);
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const admin = can('admin');
  const operator = can('operator');

  const run = async (j: BackupJob) => {
    try {
      setHasRunning(true);
      mutate((xs) =>
        (xs ?? []).map((x) => (x.id === j.id ? { ...x, status: 'running', progress: 0 } : x)),
      );
      await api.runBackup(j.id);
      toast.info(`${j.name} started`, 'You’ll get a notification when it finishes.');
    } catch (e) {
      toast.error('Could not start backup', (e as Error).message);
    } finally {
      void refresh();
    }
  };

  const cancel = async (j: BackupJob) => {
    if (
      !(await confirm({
        title: `Cancel ${j.name}?`,
        body: 'The partial snapshot is discarded. Earlier snapshots are untouched.',
        confirmText: 'Cancel backup',
        cancelText: 'Keep running',
        tone: 'danger',
      }))
    ) {
      return;
    }
    try {
      await api.cancelBackup(j.id);
      toast.info('Cancelling…');
    } catch (e) {
      toast.error('Could not cancel', (e as Error).message);
    }
  };

  const toggle = async (j: BackupJob, enabled: boolean) => {
    mutate((xs) => (xs ?? []).map((x) => (x.id === j.id ? { ...x, enabled } : x)));
    try {
      await api.toggleBackup(j.id, enabled);
      toast.success(`${j.name} ${enabled ? 'scheduled' : 'paused'}`);
    } catch (e) {
      toast.error('Could not change schedule', (e as Error).message);
      void refresh();
    }
  };

  const remove = async (j: BackupJob) => {
    if (
      !(await confirm({
        tone: 'danger',
        title: `Delete “${j.name}”?`,
        body: `The schedule is removed. Snapshots already in ${j.destination} are kept on disk.`,
        confirmText: 'Delete job',
      }))
    ) {
      return;
    }
    try {
      await api.deleteBackup(j.id);
      mutate((xs) => (xs ?? []).filter((x) => x.id !== j.id));
      toast.success('Backup job deleted');
    } catch (e) {
      toast.error('Could not delete job', (e as Error).message);
    }
  };

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  const ok = data?.filter((j) => j.status === 'success').length ?? 0;
  const failed = data?.filter((j) => j.status === 'failed').length ?? 0;

  return (
    <>
      <PageHeader
        title="Backups"
        description="Incremental snapshots of your shares. Unchanged files are hard-linked, so every snapshot is a full copy that only uses the space of what changed."
        actions={
          admin && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New backup job
            </Button>
          )
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        {(
          [
            ['Jobs', data?.length ?? '—', <DatabaseBackup key="i" />],
            ['Running', runningJobs, <FolderSync key="i" />],
            ['Last run OK', ok, <CircleCheck key="i" className="text-ok" />],
            ['Failed', failed, <CircleX key="i" className={failed ? 'text-danger' : ''} />],
          ] as const
        ).map(([k, v, icon]) => (
          <div key={k} className="glass flex items-center gap-3 p-4">
            <span
              className="grid size-9 place-items-center rounded-xl border border-line bg-surface-2 text-accent [&>svg]:size-4"
              aria-hidden
            >
              {icon}
            </span>
            <div>
              <p className="text-xs text-subtle">{k}</p>
              <p className="text-xl font-semibold tabular">{v}</p>
            </div>
          </div>
        ))}
      </div>

      {!data ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {Array.from({ length: 2 }, (_, i) => (
            <CardSkeleton key={i} lines={4} />
          ))}
        </div>
      ) : data.length === 0 ? (
        <div className="glass">
          <EmptyState
            icon={<DatabaseBackup />}
            title="No backup jobs yet"
            body="Protect appdata, photos and documents on a schedule. Point the destination at another disk, a pool, or a remote share mounted with Unassigned Devices."
            action={
              admin && (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                  Create your first job
                </Button>
              )
            }
          />
        </div>
      ) : (
        <div className="stagger grid gap-4 lg:grid-cols-2">
          {data.map((j) => (
            <Card
              key={j.id}
              as="article"
              aria-labelledby={`bj-${j.id}`}
              className={cn(!j.enabled && 'opacity-80', j.status === 'failed' && 'border-danger/40')}
            >
              <div className="flex items-start gap-4">
                {j.status === 'running' ? (
                  <Ring value={j.progress} size={64} stroke={6} label={`${j.name} progress`}>
                    <span className="text-sm font-semibold tabular">{Math.floor(j.progress)}%</span>
                  </Ring>
                ) : (
                  <span
                    className="grid size-16 flex-none place-items-center rounded-2xl border border-line bg-surface-2 text-accent [&>svg]:size-6"
                    aria-hidden
                  >
                    <HardDrive />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <h2 id={`bj-${j.id}`} className="font-semibold tracking-tight">
                    {j.name}
                  </h2>
                  <p
                    className="mt-0.5 truncate font-mono text-xs text-subtle"
                    title={`${j.source} → ${j.destination}`}
                  >
                    {j.source} → {j.destination}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <StatusBadge
                      status={j.status}
                      live={j.status === 'running'}
                      label={
                        j.status === 'running'
                          ? `Running${j.speedMBs ? ` · ${j.speedMBs.toFixed(1)} MB/s` : ''}`
                          : j.status === 'idle' && !j.lastRun
                            ? 'Never run'
                            : undefined
                      }
                    />
                    <Badge icon={<Calendar />}>{j.scheduleLabel}</Badge>
                  </div>
                </div>
                {operator && (
                  <Switch
                    checked={j.enabled}
                    onChange={(v) => void toggle(j, v)}
                    label={<span className="sr-only">Schedule {j.name}</span>}
                  />
                )}
              </div>

              {j.status === 'running' && (
                <div className="mt-4">
                  <Meter value={j.progress} striped label={`${j.name} progress`} />
                  {j.currentFile && (
                    <p
                      className="mt-1.5 truncate font-mono text-[11px] text-subtle"
                      title={j.currentFile}
                    >
                      {j.currentFile}
                    </p>
                  )}
                </div>
              )}
              {j.status === 'failed' && j.lastError && (
                <p
                  className="mt-3 flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/5 p-2.5 text-xs text-muted"
                  role="alert"
                >
                  <CircleAlert className="mt-px size-3.5 flex-none text-danger" aria-hidden />
                  {j.lastError}
                </p>
              )}

              <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
                <div>
                  <dt className="text-[11px] text-subtle">Last run</dt>
                  <dd className="font-medium">{ago(j.lastRun)}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-subtle">Next run</dt>
                  <dd className="font-medium">
                    {j.enabled && j.nextRun ? ago(j.nextRun) : 'Paused'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-subtle">Keep</dt>
                  <dd className="font-medium">{j.retention} snapshots</dd>
                </div>
              </dl>

              <div className="mt-4">
                <p className="mb-1.5 text-[11px] text-subtle">
                  {j.history.length ? `Last ${Math.min(14, j.history.length)} runs` : 'No runs yet'}
                </p>
                <div
                  role="img"
                  aria-label={`Recent runs: ${
                    j.history.filter((h) => h.status === 'success').length
                  } succeeded, ${j.history.filter((h) => h.status === 'failed').length} failed`}
                >
                  <ol className="flex gap-1" aria-hidden="true">
                    {j.history
                      .slice(0, 14)
                      .toReversed()
                      .map((h) => (
                        <li
                          key={h.at}
                          title={`${dateTime(h.at)} — ${h.status}, ${duration(h.durationSec)}${
                            h.sizeBytes ? `, ${bytes(h.sizeBytes)}` : ''
                          }${h.error ? `: ${h.error}` : ''}`}
                          className={cn(
                            'h-6 flex-1 rounded-[4px]',
                            h.status === 'success'
                              ? 'bg-ok/70'
                              : h.status === 'cancelled'
                                ? 'bg-subtle/40'
                                : 'bg-danger/80 [background-image:repeating-linear-gradient(45deg,transparent_0_3px,rgb(0_0_0/0.25)_3px_6px)]',
                          )}
                        />
                      ))}
                    {Array.from({ length: Math.max(0, 14 - j.history.length) }, (_, i) => (
                      <li
                        key={`e-${i}`}
                        className="h-6 flex-1 rounded-[4px] bg-surface-2"
                      />
                    ))}
                  </ol>
                </div>
              </div>

              {operator && (
                <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4">
                  {j.status === 'running' ? (
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<Square />}
                      onClick={() => void cancel(j)}
                    >
                      Cancel
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<Play />}
                      onClick={() => void run(j)}
                    >
                      Run now
                    </Button>
                  )}
                  {admin && (
                    <Button
                      size="sm"
                      icon={<Undo2 />}
                      disabled={j.status === 'running'}
                      onClick={() => setRestoring(j)}
                    >
                      Restore
                    </Button>
                  )}
                  {admin && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Pencil />}
                      disabled={j.status === 'running'}
                      onClick={() => setEditing(j)}
                    >
                      Edit
                    </Button>
                  )}
                  {admin && (
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={<Trash2 />}
                      className="ml-auto"
                      disabled={j.status === 'running'}
                      onClick={() => void remove(j)}
                    >
                      Delete {j.name}
                    </Button>
                  )}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      <JobForm
        open={editing !== null}
        job={editing === 'new' ? null : editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void refresh();
        }}
      />
      <RestoreDialog job={restoring} onClose={() => setRestoring(null)} />
    </>
  );
}

function JobForm({
  open,
  job,
  onClose,
  onSaved,
}: {
  open: boolean;
  job: BackupJob | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const init = () => ({
    name: '',
    source: '/mnt/user/appdata',
    destination: '/mnt/user/backups/appdata',
    schedule: PRESETS[0].cron,
    retention: 14,
    exclude: '*.tmp\n.Recycle.Bin',
    enabled: true,
  });
  const [f, setF] = useState(init);
  const [custom, setCustom] = useState(false);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTouched(false);
    setServerError('');
    if (job) {
      setF({
        name: job.name,
        source: job.source,
        destination: job.destination,
        schedule: job.schedule,
        retention: job.retention,
        exclude: job.exclude.join('\n'),
        enabled: job.enabled,
      });
      setCustom(!PRESETS.some((p) => p.cron === job.schedule));
    } else {
      setF(init());
      setCustom(false);
    }
  }, [open, job]);

  const isAbsPath = (p: string) => p.startsWith('/') || /^[A-Za-z]:[/\\]/.test(p);
  const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const srcNorm = normPath(f.source);
  const dstNorm = normPath(f.destination);
  const errors = {
    name: !f.name.trim() ? 'Give the job a name' : undefined,
    source: !isAbsPath(f.source) ? 'Use an absolute path, e.g. /mnt/user/appdata' : undefined,
    destination: !isAbsPath(f.destination)
      ? 'Use an absolute path, e.g. /mnt/disks/backup/appdata'
      : dstNorm === srcNorm || dstNorm.startsWith(`${srcNorm}/`)
        ? 'Destination can’t be inside the source'
        : undefined,
    schedule:
      f.schedule.trim().split(/\s+/).length !== 5
        ? 'Use 5 fields: minute hour day month weekday'
        : undefined,
  };
  const valid = !Object.values(errors).some(Boolean);
  const errOf = (k: keyof typeof errors) => (touched ? errors[k] : undefined);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setTouched(true);
    setServerError('');
    if (!valid) return;
    setSaving(true);
    try {
      const payload = {
        name: f.name,
        source: f.source,
        destination: f.destination,
        schedule: f.schedule.trim(),
        retention: f.retention,
        exclude: f.exclude
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        enabled: f.enabled,
      };
      const saved = job
        ? await api.updateBackup(job.id, payload)
        : await api.createBackup(payload);
      toast.success(
        job ? 'Backup job updated' : 'Backup job created',
        `${saved.name} · ${saved.scheduleLabel}`,
      );
      onSaved();
    } catch (err) {
      setServerError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<DatabaseBackup />}
      title={job ? `Edit ${job.name}` : 'New backup job'}
      description="Paths are as seen on the server (/mnt/user/…, /mnt/disks/…, /mnt/remotes/…)."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="job-form" loading={saving}>
            {job ? 'Save changes' : 'Create job'}
          </Button>
        </>
      }
    >
      <form id="job-form" noValidate onSubmit={submit} className="space-y-4">
        {serverError && (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm text-danger"
          >
            <CircleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
            {serverError}
          </p>
        )}
        <Field label="Name" error={errOf('name')}>
          <input
            className="input"
            name="name"
            value={f.name}
            onChange={(x) => setF((cur) => ({ ...cur, name: x.target.value }))}
            placeholder="e.g. Appdata nightly"
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Source folder" error={errOf('source')}>
            <input
              className="input font-mono text-[13px]"
              name="source"
              value={f.source}
              onChange={(x) => setF((cur) => ({ ...cur, source: x.target.value }))}
              spellCheck={false}
            />
          </Field>
          <Field
            label="Destination folder"
            error={errOf('destination')}
            hint="Snapshots are created inside it"
          >
            <input
              className="input font-mono text-[13px]"
              name="destination"
              value={f.destination}
              onChange={(x) => setF((cur) => ({ ...cur, destination: x.target.value }))}
              spellCheck={false}
            />
          </Field>
        </div>
        <div>
          <p className="field-label">Schedule</p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Schedule presets">
            {PRESETS.map((p) => (
              <button
                key={p.cron}
                type="button"
                className="chip"
                aria-pressed={!custom && f.schedule === p.cron}
                onClick={() => {
                  setCustom(false);
                  setF((cur) => ({ ...cur, schedule: p.cron }));
                }}
              >
                <Clock className="size-3.5" />
                {p.label}
              </button>
            ))}
            <button
              type="button"
              className="chip"
              aria-pressed={custom}
              onClick={() => setCustom(true)}
            >
              Custom cron
            </button>
          </div>
          {custom && (
            <Field
              className="mt-3"
              label="Cron expression"
              error={errOf('schedule')}
              hint="minute hour day month weekday — e.g. 30 2 * * 1-5"
            >
              <input
                className="input font-mono"
                name="cron"
                value={f.schedule}
                onChange={(x) => setF((cur) => ({ ...cur, schedule: x.target.value }))}
                spellCheck={false}
              />
            </Field>
          )}
        </div>
        <div>
          <label className="field-label" htmlFor="ret">
            Keep the newest <span className="tabular text-accent">{f.retention}</span> snapshots
          </label>
          <input
            id="ret"
            type="range"
            min={1}
            max={90}
            value={f.retention}
            onChange={(x) => setF((cur) => ({ ...cur, retention: Number(x.target.value) }))}
            className="h-7 w-full accent-[var(--accent)]"
          />
        </div>
        <Field
          label="Exclude"
          optional
          hint="One pattern per line. * matches within a folder, ** across folders."
        >
          <textarea
            className="input font-mono text-[13px]"
            name="exclude"
            rows={3}
            value={f.exclude}
            onChange={(x) => setF((cur) => ({ ...cur, exclude: x.target.value }))}
            spellCheck={false}
          />
        </Field>
        <Switch
          checked={f.enabled}
          onChange={(v) => setF((cur) => ({ ...cur, enabled: v }))}
          label="Run on schedule"
          description="Turn off to only run manually"
        />
      </form>
    </Modal>
  );
}

function RestoreDialog({ job, onClose }: { job: BackupJob | null; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [snaps, setSnaps] = useState<Snapshot[] | null>(null);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState('');
  const [inPlace, setInPlace] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!job) return;
    setSnaps(null);
    setErr('');
    setInPlace(false);
    api
      .snapshots(job.id)
      .then((s) => {
        setSnaps(s);
        setPick(s[0]?.name ?? '');
      })
      .catch((e) => setErr((e as Error).message));
  }, [job]);

  const runRestore = async () => {
    if (!job || !pick) return;
    if (
      inPlace &&
      !(await confirm({
        tone: 'danger',
        title: 'Overwrite live files?',
        body: `Files in ${job.source} are replaced with their versions from ${pick}. Files created since then are kept.`,
        confirmText: 'Restore in place',
        typeToConfirm: 'restore',
      }))
    ) {
      return;
    }
    setBusy(true);
    try {
      await toast.promise(api.restore(job.id, pick, inPlace), {
        loading: 'Restoring snapshot…',
        success: (x) => `Restored ${x.files.toLocaleString()} files to ${x.target}`,
      });
      onClose();
    } catch {
      // Toast displayed
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(job)}
      onClose={onClose}
      icon={<Undo2 />}
      title={`Restore ${job?.name ?? ''}`}
      description="By default files are restored next to the original folder — nothing is overwritten."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant={inPlace ? 'danger-solid' : 'primary'}
            loading={busy}
            disabled={!pick}
            onClick={() => void runRestore()}
          >
            {inPlace ? 'Restore in place' : 'Restore copy'}
          </Button>
        </>
      }
    >
      {err ? (
        <p role="alert" className="text-sm text-danger">
          {err}
        </p>
      ) : !snaps ? (
        <Skeleton className="h-40" />
      ) : !snaps.length ? (
        <EmptyState
          icon={<Layers />}
          title="No snapshots yet"
          body="Run the job once to create the first snapshot."
        />
      ) : (
        <fieldset>
          <legend className="field-label">Snapshot</legend>
          <ul className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
            {snaps.map((s) => (
              <li key={s.name}>
                <label
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition',
                    pick === s.name
                      ? 'border-accent/60 bg-accent/10'
                      : 'border-line hover:border-line-strong',
                  )}
                >
                  <input
                    type="radio"
                    name="snap"
                    className="accent-[var(--accent)]"
                    checked={pick === s.name}
                    onChange={() => setPick(s.name)}
                  />
                  <span className="flex-1 text-sm">
                    {s.createdAt ? dateTime(s.createdAt) : s.name}
                  </span>
                  <span className="text-xs tabular text-subtle">
                    {s.files !== undefined ? `${s.files.toLocaleString()} files · ` : ''}
                    {s.bytes !== undefined ? bytes(s.bytes) : ''}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-subtle">
            Restores to{' '}
            <code className="font-mono">
              {inPlace ? job?.source : `${job?.source}.restore-${pick}`}
            </code>
          </p>
        </fieldset>
      )}
      <div className="mt-4">
        <Switch
          checked={inPlace}
          onChange={setInPlace}
          label="Overwrite original files"
          description="Dangerous — requires confirmation"
        />
      </div>
    </Modal>
  );
}

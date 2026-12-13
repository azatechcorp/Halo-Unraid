import { api } from '@/api';
import { useResource } from './useResource';

export interface NavBadge {
  text: string;
  label: string;
  tone?: 'warn' | 'danger';
}

export function useNavBadges(): Record<string, NavBadge | undefined> {
  const ctr = useResource('containers', api.containers, { interval: 20_000 });
  const vms = useResource('vms', api.vms, { interval: 30_000 });
  const arr = useResource('array', api.array, { interval: 20_000 });
  const alerts = useResource('alerts', api.alerts, { interval: 45_000 });
  const backups = useResource('backups', api.backups, { interval: 60_000 });

  const out: Record<string, NavBadge | undefined> = {};

  if (ctr.data?.length) {
    const running = ctr.data.filter((c) => c.state === 'running').length;
    out['/docker'] = {
      text: `${running}/${ctr.data.length}`,
      label: `${running} of ${ctr.data.length} containers running`,
    };
  }
  if (vms.data?.vms.length) {
    const running = vms.data.vms.filter((v) => v.state === 'running').length;
    out['/vms'] = {
      text: `${running}/${vms.data.vms.length}`,
      label: `${running} of ${vms.data.vms.length} VMs running`,
    };
  }
  if (arr.data?.parity.running) {
    const pct = Math.floor(arr.data.parity.progress);
    out['/array'] = { text: `${pct}%`, label: `Parity check ${pct}% done` };
  } else if (arr.data && arr.data.state !== 'STARTED') {
    out['/array'] = { text: 'Off', label: 'Array stopped', tone: 'warn' };
  }

  const unhealthyDisks = arr.data?.disks.filter((d) => d.health !== 'ok').length ?? 0;
  if (unhealthyDisks > 0) {
    out['/disks'] = {
      text: String(unhealthyDisks),
      label: `${unhealthyDisks} ${unhealthyDisks === 1 ? 'disk needs' : 'disks need'} attention`,
      tone: arr.data?.disks.some((d) => d.health === 'danger') ? 'danger' : 'warn',
    };
  }

  const failedBackups = backups.data?.filter((b) => b.status === 'failed').length ?? 0;
  if (failedBackups > 0) {
    out['/backups'] = {
      text: String(failedBackups),
      label: `${failedBackups} failed backup ${failedBackups === 1 ? 'job' : 'jobs'}`,
      tone: 'danger',
    };
  }

  const unreadAlerts = alerts.data?.filter((a) => !a.read).length ?? 0;
  if (unreadAlerts > 0) {
    out['/logs'] = {
      text: String(unreadAlerts),
      label: `${unreadAlerts} unread notifications`,
      tone: alerts.data?.some((a) => !a.read && a.severity === 'alert') ? 'danger' : 'warn',
    };
  }

  return out;
}

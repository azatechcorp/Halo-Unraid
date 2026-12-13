import type { ReactNode } from 'react';
import { api } from '@/api';
import { useAuth } from '@/lib/auth';
import { useQueryParam } from '@/lib/router';
import { useResource } from '@/hooks/useResource';
import { safeHttpUrl } from '@/lib/webui';
import { PageHeader } from '@/components/ui/Card';
import { Tabs } from '@/components/ui/Tabs';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import {
  Activity,
  Cpu,
  ExternalLink,
  SlidersHorizontal,
  Terminal,
  Wrench,
} from '@/components/icons';
import { SshTab } from './tools/SshTab';
import { MaintenanceTab } from './tools/MaintenanceTab';
import { SettingsTab } from './tools/SettingsTab';
import { DevicesTab } from './tools/DevicesTab';
import { SystemTab } from './tools/SystemTab';

type Tab = 'ssh' | 'maintenance' | 'settings' | 'devices' | 'system';

const DESC: Record<Tab, string> = {
  ssh: 'Direct interactive SSH shell to your unRAID server, right inside Halo.',
  maintenance:
    'Server identity, hardware profiler, Mover, SSD trim, diagnostics zip, flash config backup & power control.',
  settings:
    'Ported unRAID settings — disk behavior, identification, shares, Docker/VM config, network, cron schedules & boot files.',
  devices: 'CPU core pinning & isolation map, PCI devices, IOMMU groups, VFIO bindings & USB bus.',
  system: 'Installed unRAID plugins and live host processes.',
};

export function ToolsPage() {
  const { can } = useAuth();
  const admin = can('admin');

  const tabs: { id: Tab; label: string; icon: ReactNode; show: boolean }[] = [
    { id: 'ssh', label: 'SSH Terminal', icon: <Terminal />, show: admin },
    { id: 'maintenance', label: 'Maintenance', icon: <Wrench />, show: true },
    { id: 'settings', label: 'unRAID Settings', icon: <SlidersHorizontal />, show: admin },
    { id: 'devices', label: 'Devices & CPU', icon: <Cpu />, show: true },
    { id: 'system', label: 'Plugins & Processes', icon: <Activity />, show: true },
  ];
  const visible = tabs.filter((t) => t.show);
  const fallbackTab: Tab = admin ? 'ssh' : 'maintenance';
  const [raw, setTab] = useQueryParam('tab', fallbackTab);
  const tab = (visible.find((t) => t.id === raw)?.id ?? fallbackTab) as Tab;

  const overview = useResource('tools-overview', api.toolsOverview, { interval: 15_000 });
  const settings = useResource('tools-settings', api.toolsSettings, {
    enabled: admin && (tab === 'settings' || tab === 'maintenance'),
  });

  const unraidUrl = safeHttpUrl(overview.data?.capabilities.unraidUrl) ?? '';

  return (
    <>
      <PageHeader
        title="Tools"
        description={DESC[tab]}
        actions={
          unraidUrl ? (
            <a
              href={unraidUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
            >
              <ExternalLink />
              unRAID WebUI
            </a>
          ) : undefined
        }
      />

      <Tabs
        label="Tools sections"
        items={visible}
        value={tab}
        onChange={setTab}
        idPrefix="ttab"
        panelId="tools-panel"
        className="mb-5"
      />

      <div
        id="tools-panel"
        role="tabpanel"
        aria-labelledby={`ttab-${tab}`}
        key={tab}
        className="page-enter"
      >
        {tab === 'ssh' && admin && <SshTab />}
        {tab === 'maintenance' &&
          (overview.data ? (
            <MaintenanceTab
              overview={overview.data}
              settings={settings.data}
              onRefresh={() => {
                void overview.refresh();
                if (admin) void settings.refresh();
              }}
              onOpenSsh={() => setTab('ssh')}
            />
          ) : overview.error ? (
            <ErrorState error={overview.error} onRetry={overview.refresh} />
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              <Skeleton className="h-56" />
              <Skeleton className="h-56" />
            </div>
          ))}
        {tab === 'settings' && admin && (
          <SettingsTab
            settings={settings.data}
            loading={!settings.data && !settings.error}
            error={settings.error}
            onRetry={() => void settings.refresh()}
            onUpdated={(s) => settings.mutate(s)}
            onOpenSsh={() => setTab('ssh')}
          />
        )}
        {tab === 'devices' && <DevicesTab />}
        {tab === 'system' && <SystemTab unraidUrl={unraidUrl} />}
      </div>
    </>
  );
}

import type { KeyboardEvent, ReactNode } from 'react';
import { api } from '@/api';
import { useTheme, type Accent } from '@/lib/theme';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/format';
import { Badge } from '@/components/ui/Badge';
import { Card, CardHeader, PageHeader } from '@/components/ui/Card';
import { Tabs } from '@/components/ui/Tabs';
import { Button } from '@/components/ui/Button';
import { Segmented, Switch } from '@/components/ui/Field';
import { ErrorState } from '@/components/ui/State';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  BellRing,
  Check,
  CircleAlert,
  CircleCheck,
  Contrast,
  Download,
  Fingerprint,
  Monitor,
  Moon,
  Palette,
  Plug,
  RefreshCw,
  RotateCw,
  Smartphone,
  Sparkles,
  Sun,
  Volume2,
} from '@/components/icons';
import { useQueryParam } from '@/lib/router';
import { useInstallPrompt } from '@/lib/pwa';
import { useResource } from '@/hooks/useResource';
import { SecurityTab } from './settings/Security';
import { NotificationsTab } from './settings/Notifications';

const ACCENTS: { id: Accent; name: string; desc: string; from: string; to: string }[] = [
  { id: 'opus', name: 'Opus', desc: 'Violet → cyan neon', from: '#a78bfa', to: '#22d3ee' },
  { id: 'aurora', name: 'Aurora', desc: 'Emerald → sky', from: '#34d399', to: '#38bdf8' },
  { id: 'solar', name: 'Solar', desc: 'Amber → rose', from: '#fb923c', to: '#f472b6' },
  { id: 'mono', name: 'Mono', desc: 'Quiet graphite', from: '#e4e4ef', to: '#71717a' },
];

type Tab = 'appearance' | 'security' | 'notifications' | 'system';

const DESC: Record<Tab, string> = {
  appearance: 'Make Halo yours. Appearance is saved on this device.',
  security: 'Two-factor authentication, where you’re signed in, and a record of every change.',
  notifications: 'Push alerts to your phone or chat when something on the server needs you.',
  system: 'Which data sources Halo can reach, and how to fix the ones it can’t.',
};

export function SettingsPage() {
  const { can } = useAuth();
  const { reset } = useTheme();
  const toast = useToast();
  const confirm = useConfirm();

  const tabs: { id: Tab; label: string; icon: ReactNode; show: boolean }[] = [
    { id: 'appearance', label: 'Appearance', icon: <Palette />, show: true },
    { id: 'security', label: 'Security', icon: <Fingerprint />, show: true },
    { id: 'notifications', label: 'Notifications', icon: <BellRing />, show: can('admin') },
    { id: 'system', label: 'System', icon: <Plug />, show: can('admin') },
  ];
  const visible = tabs.filter((t) => t.show);
  const [raw, setTab] = useQueryParam('tab', 'appearance');
  const tab = (visible.find((t) => t.id === raw)?.id ?? 'appearance') as Tab;

  return (
    <>
      <PageHeader
        title="Settings"
        description={DESC[tab]}
        actions={
          tab === 'appearance' && (
            <Button
              icon={<RotateCw />}
              onClick={() =>
                void (async () => {
                  if (
                    await confirm({
                      title: 'Reset appearance?',
                      body: 'Theme, accent, density and motion return to defaults.',
                      confirmText: 'Reset',
                    })
                  ) {
                    reset();
                    toast.success('Appearance reset');
                  }
                })()
              }
            >
              Reset to defaults
            </Button>
          )
        }
      />
      <Tabs
        label="Settings sections"
        items={visible}
        value={tab}
        onChange={setTab}
        idPrefix="stab"
        panelId="settings-panel"
        className="mb-5"
      />
      <div
        id="settings-panel"
        role="tabpanel"
        aria-labelledby={`stab-${tab}`}
        key={tab}
        className="page-enter"
      >
        {tab === 'appearance' && <AppearanceTab />}
        {tab === 'security' && <SecurityTab />}
        {tab === 'notifications' && <NotificationsTab />}
        {tab === 'system' && (
          <div className="grid gap-4">
            <DiagnosticsCard />
          </div>
        )}
      </div>
    </>
  );
}

const MODES = [
  ['light', 'Light', Sun],
  ['dark', 'Dark', Moon],
  ['system', 'System', Monitor],
] as const;

function moveRadio<T extends string>(
  e: KeyboardEvent<HTMLButtonElement>,
  values: readonly T[],
  current: T,
  onPick: (v: T) => void,
) {
  const idx = values.indexOf(current);
  let next = -1;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % values.length;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    next = (idx - 1 + values.length) % values.length;
  } else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = values.length - 1;
  if (next < 0) return;
  e.preventDefault();
  onPick(values[next]);
  const radios = e.currentTarget
    .closest('[role="radiogroup"]')
    ?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  radios?.[next]?.focus();
}

function AppearanceTab() {
  const { prefs, set, resolved } = useTheme();
  const toast = useToast();
  const modeIds = MODES.map(([m]) => m);
  const accentIds = ACCENTS.map((a) => a.id);

  return (
    <div className="stagger grid grid-cols-1 gap-4 xl:grid-cols-3">
      <Card className="xl:col-span-2" aria-labelledby="ap-h">
        <CardHeader id="ap-h" icon={<Palette />} eyebrow="Appearance" title="Theme" />
        <div className="space-y-6">
          <div>
            <p className="field-label">Mode</p>
            <div className="grid grid-cols-3 gap-3" role="radiogroup" aria-label="Color mode">
              {MODES.map(([m, label, Icon]) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={prefs.mode === m}
                  tabIndex={prefs.mode === m ? 0 : -1}
                  onClick={() => set('mode', m)}
                  onKeyDown={(e) => moveRadio(e, modeIds, prefs.mode, (v) => set('mode', v))}
                  className={cn(
                    'group rounded-2xl border p-2 text-left transition',
                    prefs.mode === m
                      ? 'border-accent shadow-[var(--glow)]'
                      : 'border-line hover:border-line-strong',
                  )}
                >
                  <div
                    className={cn(
                      'mb-2 h-16 overflow-hidden rounded-xl border border-line p-2',
                      m === 'light'
                        ? 'bg-[#f5f5fa]'
                        : m === 'dark'
                          ? 'bg-[#0b0b14]'
                          : 'bg-[linear-gradient(135deg,#f5f5fa_50%,#0b0b14_50%)]',
                    )}
                    aria-hidden
                  >
                    <div className="mb-1.5 h-2 w-10 rounded-full bg-gradient-to-r from-accent to-accent-2" />
                    <div
                      className={cn(
                        'h-1.5 w-16 rounded-full',
                        m === 'light' ? 'bg-black/15' : 'bg-white/15',
                      )}
                    />
                    <div
                      className={cn(
                        'mt-1 h-1.5 w-12 rounded-full',
                        m === 'light' ? 'bg-black/10' : 'bg-white/10',
                      )}
                    />
                  </div>
                  <span className="flex items-center gap-2 px-1 text-sm font-medium">
                    <Icon className="size-4" aria-hidden />
                    {label}
                    {prefs.mode === m && <Check className="ml-auto size-4 text-accent" aria-hidden />}
                  </span>
                </button>
              ))}
            </div>
            {prefs.mode === 'system' && (
              <p className="field-hint">Currently following your OS: {resolved}.</p>
            )}
          </div>

          <div>
            <p className="field-label">Accent</p>
            <div
              className="grid grid-cols-2 gap-3 2xl:grid-cols-4"
              role="radiogroup"
              aria-label="Accent color"
            >
              {ACCENTS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  role="radio"
                  aria-checked={prefs.accent === a.id}
                  tabIndex={prefs.accent === a.id ? 0 : -1}
                  onClick={() => set('accent', a.id)}
                  onKeyDown={(e) => moveRadio(e, accentIds, prefs.accent, (v) => set('accent', v))}
                  className={cn(
                    'flex items-center gap-3 rounded-2xl border p-3 text-left transition',
                    prefs.accent === a.id
                      ? 'border-accent bg-accent/10'
                      : 'border-line hover:border-line-strong',
                  )}
                >
                  <span
                    className="relative size-9 flex-none rounded-full"
                    style={{
                      background: `conic-gradient(from 200deg, ${a.from}, ${a.to}, ${a.from})`,
                      boxShadow: prefs.accent === a.id ? `0 0 18px -2px ${a.from}` : undefined,
                    }}
                    aria-hidden
                  >
                    {prefs.accent === a.id && (
                      <Check className="absolute inset-0 m-auto size-4 text-black/80" />
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">{a.name}</span>
                    <span className="block truncate text-[11px] text-subtle">{a.desc}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <p className="field-label">Density</p>
              <Segmented
                label="Density"
                value={prefs.density}
                onChange={(v) => set('density', v)}
                options={[
                  { value: 'comfortable', label: 'Comfortable' },
                  { value: 'compact', label: 'Compact' },
                ]}
              />
            </div>
            <div>
              <p className="field-label">Motion</p>
              <Segmented
                label="Motion"
                value={prefs.motion}
                onChange={(v) => set('motion', v)}
                options={[
                  { value: 'full', label: 'Full', icon: <Sparkles /> },
                  { value: 'reduce', label: 'Reduced' },
                ]}
              />
            </div>
          </div>

          <div className="space-y-4 rounded-2xl border border-line bg-surface-2 p-4">
            <Switch
              checked={prefs.glass}
              onChange={(v) => set('glass', v)}
              label="Glass surfaces"
              description="Translucent, blurred panels. Turn off for solid surfaces and better performance."
            />
            <div className="hairline" />
            <Switch
              checked={prefs.contrast === 'more'}
              onChange={(v) => set('contrast', v ? 'more' : 'normal')}
              label={
                <span className="inline-flex items-center gap-2">
                  <Contrast className="size-4" aria-hidden />
                  Increase contrast
                </span>
              }
              description="Stronger borders and full-strength secondary text."
            />
            <div className="hairline" />
            <Switch
              checked={prefs.shortcuts !== false}
              onChange={(v) => set('shortcuts', v)}
              label="Single-key shortcuts"
              description="Navigation chords (g then key), / to search, and ? for help. Ctrl/Cmd+K stays active."
            />
          </div>
        </div>
      </Card>

      <div className="grid gap-4">
        <Card aria-labelledby="nt-h">
          <CardHeader id="nt-h" icon={<Volume2 />} eyebrow="Notifications" title="Toasts & sounds" />
          <Switch
            checked={prefs.sounds}
            onChange={(v) => set('sounds', v)}
            label="Notification sounds"
            description="Soft synthesized chimes, no audio files"
          />
          <div className="mt-4 grid grid-cols-2 gap-2">
            <Button
              size="sm"
              onClick={() => toast.success('Backup complete', 'Appdata snapshot · 38.2 GB')}
            >
              Success
            </Button>
            <Button
              size="sm"
              onClick={() => toast.info('Mover started', 'Moving 214 files to the array')}
            >
              Info
            </Button>
            <Button
              size="sm"
              onClick={() => toast.warning('Disk 3 is warm', '46 °C — check airflow')}
            >
              Warning
            </Button>
            <Button
              size="sm"
              onClick={() =>
                toast({
                  title: 'Container crashed',
                  body: 'Duplicacy exited with code 137',
                  tone: 'error',
                  action: {
                    label: 'View logs',
                    onClick: () => {
                      window.location.hash = '#/logs?q=duplicacy';
                    },
                  },
                })
              }
            >
              Error
            </Button>
          </div>
        </Card>
      </div>

      <InstallCard />
    </div>
  );
}

function DiagnosticsCard() {
  const { data, error, refresh, refreshing } = useResource('diagnostics', api.diagnostics);
  const okCount = data?.checks.filter((c) => c.ok).length ?? 0;
  const pruned = data ? Object.entries(data.api.pruned).filter(([, v]) => v.length > 0) : [];

  if (error && !data) {
    return <ErrorState error={error} onRetry={refresh} />;
  }

  return (
    <Card className="xl:col-span-3" aria-labelledby="cn-h">
      <CardHeader
        id="cn-h"
        icon={<Plug />}
        eyebrow="Connection & diagnostics"
        title={
          data
            ? `${okCount} of ${data.checks.length} data sources available`
            : 'Checking data sources…'
        }
        actions={
          <Button
            size="sm"
            icon={<RefreshCw />}
            loading={refreshing}
            onClick={() => void refresh()}
          >
            Re-check
          </Button>
        }
      />
      {!data ? (
        <Skeleton className="h-48" />
      ) : (
        <>
          <ul className="grid gap-2 md:grid-cols-2">
            {data.checks.map((c) => (
              <li
                key={c.key}
                className={cn(
                  'rounded-xl border p-3',
                  c.ok ? 'border-line bg-surface-2' : 'border-warn/40 bg-warn/5',
                )}
              >
                <p className="flex items-center gap-2 text-sm font-medium">
                  {c.ok ? (
                    <CircleCheck className="size-4 flex-none text-ok" aria-hidden />
                  ) : (
                    <CircleAlert className="size-4 flex-none text-warn" aria-hidden />
                  )}
                  {c.label}
                  <span className="sr-only">{c.ok ? ': available' : ': not available'}</span>
                </p>
                <p className="mt-1 break-words text-xs text-muted">{c.detail}</p>
                {c.fix && (
                  <p className="mt-1.5 text-xs text-ink/80">
                    <span className="font-medium">Fix: </span>
                    {c.fix}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {data.api.lastError && (
            <p className="mt-3 break-words text-xs text-subtle">
              Last unRAID API message: {data.api.lastError}
            </p>
          )}
          {pruned.length > 0 && (
            <p className="mt-1 text-xs text-subtle">
              Fields this unRAID version doesn’t have (skipped automatically):{' '}
              {pruned.map(([k, v]) => `${k}: ${v.join(', ')}`).join(' · ')}
            </p>
          )}
          <p className="mt-1 text-xs text-subtle">
            Halo data folder: <code className="font-mono">{data.dataDir}</code>
          </p>
        </>
      )}
    </Card>
  );
}

function InstallCard() {
  const { canPrompt, installed, prompt, secure } = useInstallPrompt();
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad/.test(ua);
  const android = /Android/.test(ua);

  return (
    <Card aria-labelledby="pwa-h" className="xl:col-span-3">
      <CardHeader
        id="pwa-h"
        icon={<Smartphone />}
        eyebrow="App"
        title={installed ? 'Installed as an app' : 'Install Halo'}
        actions={!installed && !secure ? <Badge tone="warn">Needs HTTPS</Badge> : undefined}
      />
      {installed ? (
        <p className="text-sm text-muted">
          You’re using Halo as an installed app. It opens in its own window, with its own icon.
        </p>
      ) : secure ? (
        <>
          <p className="text-sm text-muted">
            Add Halo to your home screen or dock: full screen, its own icon, no browser bars.
          </p>
          {canPrompt ? (
            <Button
              className="mt-4 w-full"
              variant="primary"
              icon={<Download />}
              onClick={() => void prompt()}
            >
              Install app
            </Button>
          ) : (
            <p className="mt-3 rounded-xl border border-line bg-surface-2 p-3 text-xs text-muted">
              {ios
                ? 'In Safari, tap Share, then “Add to Home Screen”.'
                : 'Use your browser’s menu: “Install app” (or “Add to Home screen”).'}
            </p>
          )}
        </>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-muted">
            Browsers only install apps from an <b className="text-ink">https://</b> address. You
            opened Halo at <code className="break-all font-mono text-ink">{window.location.origin}</code>, so{' '}
            {android ? 'Chrome says it can’t be installed' : 'it can’t be installed as an app'}.
            Give Halo an HTTPS address once, then install from there:
          </p>
          <ol className="grid gap-3 lg:grid-cols-2">
            <li className="rounded-2xl border border-accent/40 bg-accent/5 p-4">
              <p className="font-medium">
                Tailscale{' '}
                <span className="ml-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent">
                  easiest · unRAID 7+
                </span>
              </p>
              <ol className="mt-2 list-decimal space-y-1 pl-4 text-xs text-muted">
                <li>
                  In the Tailscale admin console, turn on <b className="text-ink">MagicDNS</b> and{' '}
                  <b className="text-ink">HTTPS certificates</b> (DNS page).
                </li>
                <li>
                  unRAID → Docker → Halo → <b className="text-ink">Edit</b>: switch on{' '}
                  <b className="text-ink">Use Tailscale</b>, set a hostname (e.g.{' '}
                  <code className="font-mono">halo</code>), turn on <b className="text-ink">Serve</b>
                  , then Apply.
                </li>
                <li>Approve it with the link in the container’s log, if asked.</li>
                <li>
                  On your phone (with the Tailscale app connected), open{' '}
                  <code className="font-mono text-ink">https://halo.&lt;your-tailnet&gt;.ts.net</code>{' '}
                  and tap <b className="text-ink">Install</b>.
                </li>
              </ol>
              <p className="mt-2 text-[11px] text-subtle">
                Works away from home too, without opening any ports. The hostname appears in public
                certificate logs.
              </p>
            </li>
            <li className="rounded-2xl border border-line bg-surface-2 p-4">
              <p className="font-medium">Your own domain</p>
              <p className="mt-2 text-xs text-muted">
                Put Halo behind your reverse proxy (Nginx Proxy Manager, SWAG, Zoraxy, Cloudflare
                Tunnel…) with an HTTPS certificate, and set{' '}
                <code className="font-mono text-ink">TRUST_PROXY=true</code> on the container. Then
                open that address and install.
              </p>
            </li>
          </ol>
          <p className="rounded-xl border border-line bg-surface-2 p-3 text-xs text-muted">
            <b className="text-ink">Meanwhile:</b>{' '}
            {ios
              ? 'in Safari tap Share → “Add to Home Screen”'
              : android
                ? 'in Chrome tap ⋮ → “Add to Home screen” → “Create shortcut”'
                : 'use your browser’s “Create shortcut” option'}{' '}
            to get an icon now. It opens Halo in the browser rather than as an app.
          </p>
        </div>
      )}
    </Card>
  );
}

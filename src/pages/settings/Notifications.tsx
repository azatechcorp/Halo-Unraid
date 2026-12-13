import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import {
  api,
  type ChannelType,
  type NotifyChannel,
  type NotifyDelivery,
  type NotifyRules,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { ago, cn, dateTime } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  Bell,
  BellRing,
  CircleCheck,
  CircleX,
  Container,
  HardDrive,
  History,
  MessageSquare,
  Pencil,
  Plus,
  Send,
  ShieldCheck,
  Smartphone,
  Thermometer,
  Trash2,
  Webhook,
} from '@/components/icons';

type NotifySeverity = NotifyChannel['minSeverity'];

interface ChannelFormState {
  type: ChannelType;
  name: string;
  enabled: boolean;
  minSeverity: NotifySeverity;
  server: string;
  topic: string;
  url: string;
  chatId: string;
  token: string;
  clearToken: boolean;
}

const TYPES: { id: ChannelType; name: string; blurb: string; icon: ReactNode }[] = [
  {
    id: 'ntfy',
    name: 'ntfy',
    blurb: 'Free push to iOS/Android. Self-host or use ntfy.sh.',
    icon: <Smartphone />,
  },
  {
    id: 'discord',
    name: 'Discord',
    blurb: 'Post into a channel via a webhook.',
    icon: <MessageSquare />,
  },
  { id: 'gotify', name: 'Gotify', blurb: 'Self-hosted push server.', icon: <BellRing /> },
  { id: 'telegram', name: 'Telegram', blurb: 'Messages from your own bot.', icon: <Send /> },
  {
    id: 'webhook',
    name: 'Webhook',
    blurb: 'JSON POST to any URL (Home Assistant, n8n…).',
    icon: <Webhook />,
  },
];

const typeOf = (t: ChannelType) => TYPES.find((x) => x.id === t)!;

const SEV_LABEL: Record<NotifySeverity, string> = {
  info: 'Everything',
  warning: 'Warnings & critical',
  critical: 'Critical only',
};

const targetLabel = (c: NotifyChannel) =>
  c.type === 'ntfy'
    ? `${c.server}/${c.topic}`
    : c.type === 'telegram'
      ? `chat ${c.chatId}`
      : c.type === 'gotify'
        ? (c.server ?? '')
        : (c.url ?? '').replace(/\/[^/]{12,}$/, '/…');

export function NotificationsTab() {
  const cfg = useResource('notify', api.notify, { interval: 15_000 });
  const [editing, setEditing] = useState<NotifyChannel | 'new' | null>(null);

  if (cfg.error && !cfg.data) {
    return <ErrorState error={cfg.error} onRetry={cfg.refresh} />;
  }

  return (
    <div className="stagger grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
      <div className="grid content-start gap-4 xl:col-span-2">
        <ChannelsCard
          channels={cfg.data?.channels}
          loading={!cfg.data}
          onEdit={setEditing}
          onChanged={() => void cfg.refresh()}
        />
        <RecentCard recent={cfg.data?.recent} />
      </div>
      <RulesCard
        rules={cfg.data?.rules}
        onSaved={(rules) => cfg.mutate((prev) => (prev ? { ...prev, rules } : prev))}
      />
      <ChannelDialog
        open={editing !== null}
        channel={editing === 'new' ? null : editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void cfg.refresh();
        }}
      />
    </div>
  );
}

function ChannelsCard({
  channels,
  loading,
  onEdit,
  onChanged,
}: {
  channels?: NotifyChannel[];
  loading: boolean;
  onEdit: (c: NotifyChannel | 'new') => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [testing, setTesting] = useState<string | null>(null);

  const test = async (c: NotifyChannel) => {
    setTesting(c.id);
    try {
      await api.testChannel(c.id);
      toast.success('Test sent', `Check ${c.name} — it should arrive in a few seconds.`);
    } catch (e) {
      toast.error(`${c.name}: test failed`, (e as Error).message);
    } finally {
      setTesting(null);
      onChanged();
    }
  };

  const toggle = async (c: NotifyChannel, enabled: boolean) => {
    try {
      await api.updateChannel(c.id, { ...c, enabled, token: '' });
      onChanged();
    } catch (e) {
      toast.error('Couldn’t update channel', (e as Error).message);
    }
  };

  const remove = async (c: NotifyChannel) => {
    if (
      !(await confirm({
        tone: 'danger',
        title: `Delete ${c.name}?`,
        body: 'Alerts stop going to this channel.',
        confirmText: 'Delete',
      }))
    ) {
      return;
    }
    try {
      await api.deleteChannel(c.id);
      toast.success(`${c.name} deleted`);
      onChanged();
    } catch (e) {
      toast.error('Couldn’t delete', (e as Error).message);
    }
  };

  return (
    <Card aria-labelledby="ch-h">
      <CardHeader
        id="ch-h"
        icon={<BellRing />}
        eyebrow="Push notifications"
        title={
          channels
            ? channels.length
              ? `${channels.filter((c) => c.enabled).length} of ${channels.length} ${channels.length === 1 ? 'channel' : 'channels'} on`
              : 'No channels yet'
            : 'Channels'
        }
        actions={
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => onEdit('new')}>
            Add channel
          </Button>
        }
      />

      {loading ? (
        <Skeleton className="h-32" />
      ) : !channels?.length ? (
        <EmptyState
          icon={<Smartphone />}
          title="Get alerts on your phone"
          body="Add ntfy, Discord, Gotify, Telegram or a webhook. Halo watches your server and pushes when a disk fails, the array stops, a backup fails, and more."
          action={
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => onEdit('new')}>
              Add channel
            </Button>
          }
        />
      ) : (
        <ul className="divide-y divide-line">
          {channels.map((c) => {
            const tgt = targetLabel(c);
            return (
              <li
                key={c.id}
                className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0"
              >
                <span
                  className={cn(
                    'grid size-10 flex-none place-items-center rounded-xl border border-line bg-surface-2 [&>svg]:size-5',
                    c.enabled ? 'text-accent' : 'text-subtle',
                  )}
                  aria-hidden
                >
                  {typeOf(c.type).icon}
                </span>
                <div className="min-w-0 flex-1 basis-48">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {c.name}
                    <Badge>{typeOf(c.type).name}</Badge>
                    {!c.enabled && <Badge tone="warn">Paused</Badge>}
                  </p>
                  <p className="truncate text-xs text-subtle" title={tgt}>
                    {tgt} · {SEV_LABEL[c.minSeverity]}
                  </p>
                  {c.lastError ? (
                    <p
                      className="mt-0.5 flex items-center gap-1 truncate text-xs text-danger"
                      title={c.lastError}
                    >
                      <CircleX className="size-3.5 flex-none" aria-hidden />
                      Last delivery failed {ago(c.lastErrorAt)}: {c.lastError}
                    </p>
                  ) : c.lastOkAt ? (
                    <p className="mt-0.5 flex items-center gap-1 text-xs text-ok">
                      <CircleCheck className="size-3.5" aria-hidden />
                      Delivered {ago(c.lastOkAt)}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  <Switch
                    checked={c.enabled}
                    onChange={(v) => void toggle(c, v)}
                    label={<span className="sr-only">Send to {c.name}</span>}
                  />
                  <Button
                    size="sm"
                    icon={<Send />}
                    loading={testing === c.id}
                    onClick={() => void test(c)}
                  >
                    Test<span className="sr-only"> {c.name}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<Pencil />}
                    onClick={() => onEdit(c)}
                  >
                    Edit {c.name}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<Trash2 />}
                    onClick={() => void remove(c)}
                  >
                    Delete {c.name}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

type BooleanRuleKey = Exclude<keyof NotifyRules, 'cpuTempLimit'>;

const RULE_GROUPS: {
  title: string;
  icon: ReactNode;
  rules: { key: BooleanRuleKey; label: string; desc: string }[];
}[] = [
  {
    title: 'Storage',
    icon: <HardDrive />,
    rules: [
      {
        key: 'diskHealth',
        label: 'Disk problems',
        desc: 'SMART failures, read/write errors, disabled disks',
      },
      {
        key: 'diskTemp',
        label: 'Disk overheating',
        desc: 'Above the disk’s critical temperature',
      },
      { key: 'arrayStopped', label: 'Array stopped', desc: 'Not when you stop it from Halo' },
      { key: 'parityFinished', label: 'Parity check finished', desc: 'With the error count' },
    ],
  },
  {
    title: 'Services & backups',
    icon: <Container />,
    rules: [
      {
        key: 'containerStopped',
        label: 'Container stopped unexpectedly',
        desc: 'Crashes and exits — not stops you made in Halo',
      },
      { key: 'vmCrashed', label: 'VM crashed', desc: '' },
      { key: 'backupFailed', label: 'Backup failed', desc: '' },
      {
        key: 'backupSucceeded',
        label: 'Backup finished',
        desc: 'Sent as info — set a channel to “Everything” to get these',
      },
      {
        key: 'autoUpdate',
        label: 'Container auto-updates',
        desc: 'Summary when scheduled container updates complete or fail',
      },
    ],
  },
  {
    title: 'Hardware & unRAID',
    icon: <Thermometer />,
    rules: [
      { key: 'cpuTemp', label: 'CPU too hot', desc: '' },
      {
        key: 'upsOnBattery',
        label: 'Power outage',
        desc: 'UPS switched to battery, and when power returns',
      },
      {
        key: 'unraidNotifications',
        label: 'unRAID notifications',
        desc: 'Forward unRAID’s own warnings and alerts',
      },
    ],
  },
  {
    title: 'Security',
    icon: <ShieldCheck />,
    rules: [
      { key: 'newSignIn', label: 'New sign-in', desc: 'Every successful sign-in to Halo' },
      {
        key: 'securityChanges',
        label: 'Security changes',
        desc: 'Two-factor on/off, policy changes, brute-force lockouts',
      },
    ],
  },
];

function RulesCard({
  rules,
  onSaved,
}: {
  rules?: NotifyRules;
  onSaved: (r: NotifyRules) => void;
}) {
  const toast = useToast();
  const [limit, setLimit] = useState('');

  useEffect(() => {
    if (rules) setLimit(String(rules.cpuTempLimit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rules?.cpuTempLimit]);

  const save = async (patch: Partial<NotifyRules>) => {
    const prev = rules;
    if (rules) onSaved({ ...rules, ...patch });
    try {
      onSaved(await api.setNotifyRules(patch));
    } catch (e) {
      toast.error('Couldn’t save alert rule', (e as Error).message);
      if (prev) {
        onSaved(prev);
        setLimit(String(prev.cpuTempLimit));
      }
    }
  };

  return (
    <Card aria-labelledby="ru-h">
      <CardHeader id="ru-h" icon={<Bell />} eyebrow="Alert rules" title="What to send" />
      {!rules ? (
        <Skeleton className="h-96" />
      ) : (
        <div className="space-y-5">
          <p className="-mt-2 text-xs text-subtle">
            Halo checks every 30 seconds and alerts once per problem (repeats at most hourly), plus
            when it clears where that matters.
          </p>
          {RULE_GROUPS.map((g) => (
            <fieldset key={g.title}>
              <legend className="eyebrow mb-2 flex items-center gap-1.5 [&>svg]:size-3.5">
                {g.icon}
                {g.title}
              </legend>
              <div className="space-y-3 rounded-2xl border border-line bg-surface-2 p-3.5">
                {g.rules.map((r) => (
                  <div key={r.key}>
                    <Switch
                      checked={Boolean(rules[r.key])}
                      onChange={(v) => void save({ [r.key]: v })}
                      label={r.label}
                      description={r.desc || undefined}
                    />
                    {r.key === 'cpuTemp' && rules.cpuTemp && (
                      <div className="mt-2 flex items-center gap-2 pl-0.5">
                        <label htmlFor="cpu-limit" className="text-xs text-muted">
                          Alert at
                        </label>
                        <input
                          id="cpu-limit"
                          type="number"
                          min={50}
                          max={110}
                          inputMode="numeric"
                          className="input !h-8 !w-20 text-sm"
                          value={limit}
                          onChange={(e) => setLimit(e.target.value)}
                          onBlur={() => {
                            if (Number(limit) !== rules.cpuTempLimit) {
                              void save({ cpuTempLimit: Number(limit) });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (
                              !e.nativeEvent.isComposing &&
                              e.keyCode !== 229 &&
                              e.key === 'Enter'
                            ) {
                              (e.target as HTMLInputElement).blur();
                            }
                          }}
                        />
                        <span className="text-xs text-muted">°C</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      )}
    </Card>
  );
}

function RecentCard({ recent }: { recent?: NotifyDelivery[] }) {
  return (
    <Card aria-labelledby="rc-h">
      <CardHeader
        id="rc-h"
        icon={<History />}
        eyebrow="Recently sent"
        title={
          recent?.length
            ? `${recent.length} recent ${recent.length === 1 ? 'alert' : 'alerts'}`
            : 'Nothing sent yet'
        }
      />
      {!recent ? (
        <Skeleton className="h-24" />
      ) : !recent.length ? (
        <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
          Alerts and test messages appear here (since Halo last started).
        </p>
      ) : (
        <ul className="space-y-2">
          {recent.map((r, i) => (
            <li
              key={`${r.ts}-${i}`}
              className="rounded-xl border border-line bg-surface-2 px-3 py-2.5"
            >
              <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                <Badge
                  tone={
                    r.severity === 'critical'
                      ? 'danger'
                      : r.severity === 'warning'
                        ? 'warn'
                        : 'info'
                  }
                  className="capitalize"
                >
                  {r.severity}
                </Badge>
                {r.title}
                <span className="ml-auto text-xs font-normal text-subtle" title={dateTime(r.ts)}>
                  {ago(r.ts)}
                </span>
              </p>
              <p className="mt-0.5 text-xs text-muted">{r.message}</p>
              <p className="mt-1 text-[11px] text-subtle">
                {r.delivered.length > 0 && (
                  <span className="text-ok">Delivered to {r.delivered.join(', ')}</span>
                )}
                {r.delivered.length > 0 && r.failed.length > 0 && ' · '}
                {r.failed.length > 0 && (
                  <span className="text-danger">Failed: {r.failed.join('; ')}</span>
                )}
                {!r.delivered.length && !r.failed.length && 'No channel matched this severity'}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const blankForm = (type: ChannelType): ChannelFormState => ({
  type,
  name: typeOf(type).name,
  enabled: true,
  minSeverity: 'warning',
  server:
    type === 'ntfy' ? 'https://ntfy.sh' : type === 'telegram' ? 'https://api.telegram.org' : '',
  topic: '',
  url: '',
  chatId: '',
  token: '',
  clearToken: false,
});

function ChannelDialog({
  open,
  channel,
  onClose,
  onSaved,
}: {
  open: boolean;
  channel: NotifyChannel | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [f, setF] = useState<ChannelFormState>(() => blankForm('ntfy'));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErr('');
    setF(
      channel
        ? {
            type: channel.type,
            name: channel.name,
            enabled: channel.enabled,
            minSeverity: channel.minSeverity,
            server: channel.server ?? '',
            topic: channel.topic ?? '',
            url: channel.url ?? '',
            chatId: channel.chatId ?? '',
            token: '',
            clearToken: false,
          }
        : blankForm('ntfy'),
    );
  }, [open, channel]);

  const set = <K extends keyof ChannelFormState>(k: K, v: ChannelFormState[K]) =>
    setF((prev) => ({ ...prev, [k]: v }));

  const pickType = (t: ChannelType) =>
    setF((prev) => ({
      ...blankForm(t),
      name: prev.name && prev.name !== typeOf(prev.type).name ? prev.name : typeOf(t).name,
      minSeverity: prev.minSeverity,
    }));

  const randomTopic = () =>
    set(
      'topic',
      `halo-${crypto.getRandomValues(new Uint32Array(2)).reduce((acc, n) => acc + n.toString(36), '')}`,
    );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        type: f.type,
        name: f.name,
        enabled: f.enabled,
        minSeverity: f.minSeverity,
        server: f.server,
        topic: f.topic,
        url: f.url,
        chatId: f.chatId,
        token: f.clearToken ? '' : f.token,
        ...(f.clearToken ? { clearToken: true } : {}),
      };
      if (channel) await api.updateChannel(channel.id, payload);
      else await api.createChannel(payload);
      toast.success(
        channel ? 'Channel saved' : 'Channel added',
        'Use “Test” to make sure it arrives.',
      );
      onSaved();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const tokenHint = channel?.tokenSet
    ? f.clearToken
      ? 'Saved token will be removed when you save.'
      : `Saved (${channel.tokenHint}). Leave empty to keep it.`
    : undefined;
  const canClearOptionalToken =
    Boolean(channel?.tokenSet) && (f.type === 'ntfy' || f.type === 'webhook');

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<BellRing />}
      title={channel ? `Edit ${channel.name}` : 'Add a notification channel'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="ch-form" loading={busy}>
            {channel ? 'Save' : 'Add channel'}
          </Button>
        </>
      }
    >
      <form id="ch-form" onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
        {err && (
          <p
            role="alert"
            className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
          >
            {err}
          </p>
        )}

        {!channel && (
          <div
            role="radiogroup"
            aria-label="Channel type"
            className="grid grid-cols-2 gap-2 sm:grid-cols-5"
          >
            {TYPES.map((t, i) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={f.type === t.id}
                tabIndex={f.type === t.id ? 0 : -1}
                onClick={() => pickType(t.id)}
                onKeyDown={(e) => {
                  let next = -1;
                  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                    next = (i + 1) % TYPES.length;
                  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                    next = (i - 1 + TYPES.length) % TYPES.length;
                  } else if (e.key === 'Home') next = 0;
                  else if (e.key === 'End') next = TYPES.length - 1;
                  if (next < 0) return;
                  e.preventDefault();
                  pickType(TYPES[next].id);
                  const radios = e.currentTarget
                    .closest('[role="radiogroup"]')
                    ?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                  radios?.[next]?.focus();
                }}
                className={cn(
                  'flex flex-col items-start gap-1.5 rounded-2xl border p-3 text-left transition [&>svg]:size-5',
                  f.type === t.id
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-line text-muted hover:border-line-strong',
                )}
              >
                {t.icon}
                <span className="text-sm font-medium text-ink">{t.name}</span>
              </button>
            ))}
          </div>
        )}

        <p className="text-xs text-subtle">{typeOf(f.type).blurb}</p>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <input
              className="input"
              name="name"
              value={f.name}
              onChange={(e) => set('name', e.target.value)}
              maxLength={60}
            />
          </Field>
          <div>
            <p className="field-label">Send</p>
            <Segmented
              label="Minimum severity"
              value={f.minSeverity}
              onChange={(v) => set('minSeverity', v)}
              options={[
                { value: 'info', label: 'All' },
                { value: 'warning', label: 'Warnings' },
                { value: 'critical', label: 'Critical' },
              ]}
            />
          </div>
        </div>

        {f.type === 'ntfy' && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Server" hint="https://ntfy.sh or your own">
                <input
                  className="input"
                  name="server"
                  type="url"
                  inputMode="url"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={f.server}
                  onChange={(e) => set('server', e.target.value)}
                />
              </Field>
              <Field
                label="Topic"
                hint={
                  <>
                    Anyone who knows it can subscribe —{' '}
                    <button type="button" className="underline" onClick={randomTopic}>
                      generate one
                    </button>
                  </>
                }
              >
                <input
                  className="input font-mono"
                  name="topic"
                  value={f.topic}
                  onChange={(e) => set('topic', e.target.value)}
                />
              </Field>
            </div>
            <Field label="Access token" optional hint={tokenHint ?? 'Only for protected topics'}>
              <input
                className="input font-mono"
                name="token"
                type="password"
                autoComplete="section-notify new-password"
                disabled={f.clearToken}
                value={f.token}
                onChange={(e) => set('token', e.target.value)}
              />
            </Field>
            <p className="text-xs text-muted">
              In the ntfy app, tap <b>+</b> and subscribe to{' '}
              <code className="font-mono">{f.topic || 'your-topic'}</code>
              {f.server && f.server !== 'https://ntfy.sh' ? ` on ${f.server}` : ''}.
            </p>
          </>
        )}

        {f.type === 'discord' && (
          <Field
            label="Webhook URL"
            hint={
              channel
                ? 'Leave as is to keep the saved one'
                : 'Channel settings → Integrations → Webhooks → Copy Webhook URL'
            }
          >
            <input
              className="input font-mono"
              name="url"
              type="url"
              inputMode="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={f.url}
              onChange={(e) => set('url', e.target.value)}
              placeholder="https://discord.com/api/webhooks/…"
            />
          </Field>
        )}

        {f.type === 'gotify' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Server">
              <input
                className="input"
                name="server"
                type="url"
                inputMode="url"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={f.server}
                onChange={(e) => set('server', e.target.value)}
                placeholder="https://gotify.example.lan"
              />
            </Field>
            <Field label="Application token" hint={tokenHint ?? 'Gotify → Apps → Create application'}>
              <input
                className="input font-mono"
                name="token"
                type="password"
                autoComplete="section-notify new-password"
                value={f.token}
                onChange={(e) => set('token', e.target.value)}
              />
            </Field>
          </div>
        )}

        {f.type === 'telegram' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Bot token" hint={tokenHint ?? 'From @BotFather → /newbot'}>
              <input
                className="input font-mono"
                name="token"
                type="password"
                autoComplete="section-notify new-password"
                value={f.token}
                onChange={(e) => set('token', e.target.value)}
                placeholder="123456:ABC-DEF…"
              />
            </Field>
            <Field label="Chat ID" hint="Message your bot, then ask @userinfobot for your ID">
              <input
                className="input font-mono"
                name="chatId"
                value={f.chatId}
                onChange={(e) => set('chatId', e.target.value)}
                placeholder="123456789"
              />
            </Field>
          </div>
        )}

        {f.type === 'webhook' && (
          <>
            <Field label="URL" hint={'Receives JSON: { source, title, message, severity, ts }'}>
              <input
                className="input font-mono"
                name="url"
                type="url"
                inputMode="url"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={f.url}
                onChange={(e) => set('url', e.target.value)}
                placeholder="https://homeassistant.lan/api/webhook/…"
              />
            </Field>
            <Field label="Bearer token" optional hint={tokenHint ?? 'Sent as Authorization: Bearer …'}>
              <input
                className="input font-mono"
                name="token"
                type="password"
                autoComplete="section-notify new-password"
                disabled={f.clearToken}
                value={f.token}
                onChange={(e) => set('token', e.target.value)}
              />
            </Field>
          </>
        )}

        {canClearOptionalToken && (
          <Switch
            checked={f.clearToken}
            onChange={(v) => {
              set('clearToken', v);
              if (v) set('token', '');
            }}
            label="Remove saved token"
            description="Clears the stored bearer/access token when you save."
          />
        )}

        <Switch
          checked={f.enabled}
          onChange={(v) => set('enabled', v)}
          label="Enabled"
          description="Pause a channel without deleting it"
        />
      </form>
    </Modal>
  );
}

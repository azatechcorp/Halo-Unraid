import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, type AuditEntry, type SessionInfo } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { ago, cn, dateTime } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Field, Switch } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  CodeInput,
  codeOk,
  RecoveryCodes,
  TwoFactorEnrol,
} from '@/components/security/TwoFactor';
import { passwordProblem } from '@/lib/password';
import {
  CircleCheck,
  CircleX,
  Eye,
  EyeOff,
  Fingerprint,
  History,
  KeyRound,
  Laptop,
  LogOut,
  Monitor,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  TriangleAlert,
  User,
  X,
} from '@/components/icons';

export function SecurityTab() {
  const { can } = useAuth();
  return (
    <div className="stagger grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
      <TwoFactorCard />
      <AccountCard />
      <SessionsCard />
      {can('admin') && <AuditCard />}
    </div>
  );
}

function TwoFactorCard() {
  const { session, refresh: refreshAuth, can } = useAuth();
  const toast = useToast();
  const st = useResource('2fa', api.twoFactor);
  const policy = useResource('security', api.security, { enabled: can('admin') });
  const [dialog, setDialog] = useState<null | 'enrol' | 'disable' | 'recovery'>(null);
  const account = session?.source === 'unraid' ? 'root' : (session?.name ?? '');
  const on = st.data?.enabled;

  const done = async () => {
    setDialog(null);
    await Promise.all([
      st.refresh(),
      refreshAuth(),
      can('admin') ? policy.refresh() : Promise.resolve(),
    ]);
  };

  const togglePolicy = async (v: boolean) => {
    try {
      policy.mutate(await api.setSecurity({ require2faForAdmins: v }));
      toast.success(
        v ? 'Two-factor is now required for admins' : 'Two-factor is optional for admins',
      );
      void st.refresh();
    } catch (e) {
      toast.error('Couldn’t change the policy', (e as Error).message);
    }
  };

  return (
    <Card className="xl:col-span-2" aria-labelledby="tfa-h">
      <CardHeader
        id="tfa-h"
        icon={<Fingerprint />}
        eyebrow="Two-factor authentication"
        title={
          st.data
            ? on
              ? 'On — your account is protected'
              : 'Off — password only'
            : 'Two-factor authentication'
        }
        actions={
          st.data &&
          (on ? (
            <Badge tone="ok" icon={<ShieldCheck />}>
              Protected
            </Badge>
          ) : (
            <Badge tone="warn" icon={<ShieldAlert />}>
              Not set up
            </Badge>
          ))
        }
      />

      {st.error && !st.data ? (
        <ErrorState error={st.error} onRetry={st.refresh} />
      ) : !st.data ? (
        <Skeleton className="h-28" />
      ) : (
        <div className="space-y-4">
          <p className="max-w-2xl text-sm text-muted">
            After your password, Halo asks for a 6-digit code from an authenticator app on your
            phone — 2FAuth, Aegis, Google or Microsoft Authenticator, 1Password, Bitwarden and
            others. Someone who learns your password still can’t get in.
          </p>

          {on && (
            <div className="grid gap-3 sm:grid-cols-3">
              <Fact label="Turned on" value={ago(st.data.enabledAt)} />
              <Fact
                label="Recovery codes left"
                value={`${st.data.recoveryLeft} of 10`}
                tone={st.data.recoveryLeft <= 2 ? 'warn' : undefined}
              />
              <Fact label="Applies to" value={account} />
            </div>
          )}

          {on && st.data.recoveryLeft <= 2 && (
            <p className="flex items-center gap-2 text-sm text-warn">
              <TriangleAlert className="size-4 flex-none" aria-hidden />
              You’re running out of recovery codes. Generate a fresh set.
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {on ? (
              <>
                <Button icon={<KeyRound />} onClick={() => setDialog('recovery')}>
                  New recovery codes
                </Button>
                <Button
                  variant="danger"
                  icon={<ShieldOff />}
                  disabled={st.data.required}
                  onClick={() => setDialog('disable')}
                >
                  Turn off
                </Button>
                {st.data.required && (
                  <p className="self-center text-xs text-subtle">
                    Required for admins on this server.
                  </p>
                )}
              </>
            ) : (
              <Button variant="primary" icon={<Smartphone />} onClick={() => setDialog('enrol')}>
                Set up two-factor
              </Button>
            )}
          </div>

          {can('admin') && (
            <div className="rounded-2xl border border-line bg-surface-2 p-4">
              <Switch
                checked={Boolean(policy.data?.require2faForAdmins)}
                disabled={!policy.data || (!on && !policy.data.require2faForAdmins)}
                onChange={(v) => void togglePolicy(v)}
                label="Require two-factor for every admin"
                description={
                  !on
                    ? 'Turn on two-factor for your own account first, so you can’t lock yourself out.'
                    : 'Admins without it must set it up the next time they sign in before they can do anything else.'
                }
              />
            </div>
          )}
        </div>
      )}

      <Modal
        open={dialog === 'enrol'}
        onClose={() => setDialog(null)}
        size="lg"
        icon={<Smartphone />}
        title="Set up two-factor authentication"
        description="Takes about a minute. Keep this window open while you scan."
      >
        {dialog === 'enrol' && (
          <TwoFactorEnrol
            account={account}
            onCancel={() => setDialog(null)}
            onDone={() => void done()}
          />
        )}
      </Modal>

      <CodeDialog
        open={dialog === 'disable'}
        onClose={() => setDialog(null)}
        danger
        title="Turn off two-factor?"
        icon={<ShieldOff />}
        body="Your account goes back to password only. Enter a current code (or a recovery code) to confirm."
        confirmText="Turn off"
        run={async (code) => {
          await api.twoFactorDisable(code);
          toast.success('Two-factor turned off');
          await done();
          return null;
        }}
      />

      <CodeDialog
        open={dialog === 'recovery'}
        onClose={() => {
          setDialog(null);
          void st.refresh();
        }}
        title="New recovery codes"
        icon={<KeyRound />}
        body="Your old recovery codes stop working. Enter a current code from your app to continue."
        confirmText="Generate"
        run={async (code) => (await api.twoFactorRecovery(code)).recoveryCodes}
        account={account}
      />
    </Card>
  );
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: 'warn' }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
      <p className="eyebrow">{label}</p>
      <p className={cn('mt-1 truncate text-sm font-medium tabular', tone === 'warn' && 'text-warn')}>
        {value}
      </p>
    </div>
  );
}

function CodeDialog({
  open,
  onClose,
  title,
  body,
  icon,
  confirmText,
  run,
  danger,
  account = '',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  body: string;
  icon: ReactNode;
  confirmText: string;
  danger?: boolean;
  account?: string;
  run: (code: string) => Promise<string[] | null>;
}) {
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);

  useEffect(() => {
    if (open) {
      setCode('');
      setErr('');
      setCodes(null);
    }
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!codeOk(code, true)) {
      setErr('Enter the 6-digit code or a recovery code');
      return;
    }
    setBusy(true);
    try {
      const res = await run(code.trim());
      if (res) setCodes(res);
    } catch (x) {
      setErr((x as Error).message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={icon}
      title={title}
      description={codes ? 'Save these now — they won’t be shown again.' : body}
      footer={
        codes ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant={danger ? 'danger-solid' : 'primary'}
              type="submit"
              form="code-dlg"
              loading={busy}
            >
              {confirmText}
            </Button>
          </>
        )
      }
    >
      {codes ? (
        <RecoveryCodes codes={codes} account={account} />
      ) : (
        <form id="code-dlg" onSubmit={(e) => void submit(e)} noValidate>
          <CodeInput
            value={code}
            onChange={(v) => {
              setCode(v);
              setErr('');
            }}
            allowRecovery
            autoFocus
            error={err}
          />
        </form>
      )}
    </Modal>
  );
}

function AccountCard() {
  const { session, logout } = useAuth();
  const [open, setOpen] = useState(false);

  return (
    <Card aria-labelledby="ac-h">
      <CardHeader
        id="ac-h"
        icon={<User />}
        eyebrow="Account"
        title={session?.name ?? ''}
        actions={
          <Badge tone="accent" className="capitalize">
            {session?.role}
          </Badge>
        }
      />
      <p className="text-sm text-muted">
        {session?.source === 'unraid'
          ? 'Signed in with the unRAID root password (change it in unRAID → Users).'
          : 'Halo account.'}{' '}
        Signed in {ago(session?.since)}.
      </p>
      <div className="mt-4 grid gap-2">
        {session?.source === 'halo' && (
          <Button icon={<KeyRound />} onClick={() => setOpen(true)}>
            Change password
          </Button>
        )}
        <Button variant="danger" icon={<LogOut />} onClick={() => void logout()}>
          Sign out
        </Button>
      </div>
      <PasswordDialog open={open} onClose={() => setOpen(false)} />
    </Card>
  );
}

function PasswordDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [showCur, setShowCur] = useState(false);
  const [showNext, setShowNext] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setCur('');
    setNext('');
    setShowCur(false);
    setShowNext(false);
    setErr('');
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    const problem = passwordProblem(next);
    if (problem) {
      setErr(`New password: ${problem.toLowerCase()}`);
      return;
    }
    setBusy(true);
    try {
      await api.changePassword(cur, next);
      toast.success('Password changed', 'Your other sessions were signed out.');
      setCur('');
      setNext('');
      onClose();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<KeyRound />}
      title="Change password"
      description="Other devices signed in to this account will be signed out."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="pw-form" loading={busy}>
            Change password
          </Button>
        </>
      }
    >
      <form id="pw-form" onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
        {err && (
          <p role="alert" className="text-sm text-danger">
            {err}
          </p>
        )}
        <Field label="Current password">
          <div className="relative">
            <input
              className="input pr-11"
              type={showCur ? 'text' : 'password'}
              name="current"
              autoComplete="current-password"
              value={cur}
              onChange={(e) => setCur(e.target.value)}
              required
            />
            <button
              type="button"
              className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
              onClick={() => setShowCur((v) => !v)}
              aria-label="Show current password"
              aria-pressed={showCur}
            >
              {showCur ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </Field>
        <Field
          label="New password"
          hint="At least 10 characters, mixing cases, digits or symbols"
        >
          <div className="relative">
            <input
              className="input pr-11"
              type={showNext ? 'text' : 'password'}
              name="next"
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
              required
            />
            <button
              type="button"
              className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
              onClick={() => setShowNext((v) => !v)}
              aria-label="Show new password"
              aria-pressed={showNext}
            >
              {showNext ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </Field>
      </form>
    </Modal>
  );
}

export function describeUa(ua: string) {
  const os = /iPhone|iPad/.test(ua)
    ? /iPad/.test(ua)
      ? 'iPad'
      : 'iPhone'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /curl|node|python|undici/i.test(ua)
              ? 'Script / API'
              : '';
  const mobile = /iPhone|Android.*Mobile|Mobile Safari/.test(ua);
  return {
    label: [browser, os].filter(Boolean).join(' on ') || 'Unknown device',
    mobile,
    desktop: Boolean(os) && !mobile,
  };
}

function SessionsCard() {
  const { can, logout } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const [all, setAll] = useState(false);
  const list = useResource(`sessions:${all ? 'all' : 'me'}`, () => api.sessions(all), {
    interval: 30_000,
  });
  const myUser = list.data?.find((x) => x.current)?.user;
  const othersCount =
    list.data?.filter((s) => !s.current && (!all || s.user === myUser)).length ?? 0;

  const revoke = async (s: SessionInfo) => {
    if (s.current) {
      if (
        !(await confirm({
          title: 'Sign out this device?',
          body: 'You’ll go back to the sign-in screen.',
          confirmText: 'Sign out',
        }))
      ) {
        return;
      }
      await logout();
      return;
    }
    try {
      await api.revokeSession(s.id);
      toast.success('Session signed out', `${s.user} · ${describeUa(s.ua).label}`);
      void list.refresh();
    } catch (e) {
      toast.error('Couldn’t sign out that session', (e as Error).message);
    }
  };

  const revokeOthers = async () => {
    if (
      !(await confirm({
        title: 'Sign out everywhere else?',
        body: 'Every other browser and device signed in to your account is signed out now. This one stays signed in.',
        confirmText: 'Sign out others',
      }))
    ) {
      return;
    }
    try {
      await api.revokeOtherSessions();
      toast.success('Other sessions signed out');
      void list.refresh();
    } catch (e) {
      toast.error('Couldn’t sign out other sessions', (e as Error).message);
    }
  };

  return (
    <Card className="xl:col-span-3" aria-labelledby="ss-h">
      <CardHeader
        id="ss-h"
        icon={<Monitor />}
        eyebrow="Where you’re signed in"
        title={
          list.data
            ? `${list.data.length} active ${list.data.length === 1 ? 'session' : 'sessions'}`
            : 'Active sessions'
        }
        actions={
          <>
            {can('admin') && (
              <label
                htmlFor="sessions-all-accounts"
                className="flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-lg px-1.5 py-2 text-xs text-muted hover:text-ink"
              >
                <input
                  id="sessions-all-accounts"
                  name="allAccounts"
                  type="checkbox"
                  className="size-4 accent-[var(--accent)]"
                  checked={all}
                  onChange={(e) => setAll(e.target.checked)}
                />
                All accounts
              </label>
            )}
            <Button
              size="sm"
              icon={<LogOut />}
              disabled={!othersCount}
              onClick={() => void revokeOthers()}
            >
              Sign out others
            </Button>
          </>
        }
      />

      {list.error && !list.data ? (
        <ErrorState error={list.error} onRetry={list.refresh} />
      ) : !list.data ? (
        <Skeleton className="h-32" />
      ) : (
        <ul className="divide-y divide-line">
          {list.data.map((s) => {
            const d = describeUa(s.ua);
            const Icon = d.mobile ? Smartphone : d.desktop ? Laptop : Monitor;
            return (
              <li key={s.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <span
                  className={cn(
                    'grid size-10 flex-none place-items-center rounded-xl border bg-surface-2',
                    s.current ? 'border-accent/50 text-accent' : 'border-line text-muted',
                  )}
                  aria-hidden
                >
                  <Icon className="size-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-x-2 text-sm font-medium">
                    {d.label}
                    {s.current && <Badge tone="accent">This device</Badge>}
                    {all && <span className="text-xs font-normal text-subtle">· {s.user}</span>}
                  </p>
                  <p className="truncate text-xs text-subtle" title={s.ua}>
                    {s.ip || 'unknown address'} · active {ago(s.lastSeen)} · signed in{' '}
                    {dateTime(s.created)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant={s.current ? 'ghost' : 'default'}
                  onClick={() => void revoke(s)}
                >
                  Sign out
                  <span className="sr-only">
                    {' '}
                    {d.label} {s.current ? '(this device)' : ''}
                  </span>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function detailText(e: AuditEntry) {
  const d = e.detail ?? {};
  const parts: string[] = [];
  const paths = Array.isArray(d.paths) ? (d.paths as string[]) : null;
  if (paths) parts.push(paths.length === 1 ? paths[0] : `${paths.length} items`);
  else if (typeof d.path === 'string' && d.path) {
    parts.push(String(d.path) + (d.name ? `/${String(d.name)}` : ''));
  } else if (d.name) parts.push(String(d.name));
  if (d.newName) parts.push(`→ ${String(d.newName)}`);
  if (d.destPath !== undefined) {
    parts.push(`→ ${d.destRoot ? `${String(d.destRoot)}:` : ''}/${String(d.destPath)}`);
  }
  if (d.role) parts.push(`role ${String(d.role)}`);
  if (d.id && !parts.length) parts.push(String(d.id).slice(0, 40));
  if (d.require2faForAdmins !== undefined) {
    parts.push(d.require2faForAdmins ? 'required' : 'optional');
  }
  if (d.enabled !== undefined) parts.push(d.enabled ? 'enabled' : 'disabled');
  return parts.join(' ');
}

function AuditCard() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<AuditEntry[] | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const seqRef = useRef(0);

  const load = async (reset: boolean) => {
    const my = ++seqRef.current;
    setBusy(true);
    setErr('');
    try {
      const res = await api.audit({ q: query, cursor: reset ? 0 : (cursor ?? 0), limit: 50 });
      if (my !== seqRef.current) return;
      setItems((prev) => (reset ? res.items : [...(prev ?? []), ...res.items]));
      setCursor(res.nextCursor);
      setTotal(res.total);
    } catch (e) {
      if (my === seqRef.current) setErr((e as Error).message);
    } finally {
      if (my === seqRef.current) setBusy(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => void load(true), 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  return (
    <Card className="xl:col-span-3" aria-labelledby="au-h">
      <CardHeader
        id="au-h"
        icon={<History />}
        eyebrow="Audit log"
        title={
          items
            ? `${total.toLocaleString()} ${query ? 'matching ' : ''}${total === 1 ? 'entry' : 'entries'}`
            : 'Audit log'
        }
        actions={
          <Button size="sm" icon={<RefreshCw />} loading={busy} onClick={() => void load(true)}>
            Refresh
          </Button>
        }
      />
      <p className="-mt-2 mb-3 text-sm text-muted">
        Every change made through Halo — who, when, from where, and whether it worked. Stored in the
        Halo data folder.
      </p>

      <search aria-label="Filter audit log" className="input-group mb-3 max-w-md">
        <Search aria-hidden />
        <input
          id="audit-log-search"
          name="auditSearch"
          type="search"
          className="input pr-9"
          placeholder="Filter by user, action, file…"
          aria-label="Filter audit log"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setQuery(e.target.value.trim());
          }}
        />
        {q && (
          <button
            type="button"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-subtle hover:text-ink"
            onClick={() => {
              setQ('');
              setQuery('');
            }}
          >
            <X className="size-4" />
            <span className="sr-only">Clear audit search</span>
          </button>
        )}
      </search>

      {err && (
        <p role="alert" className="mb-2 text-sm text-danger">
          {err}
        </p>
      )}

      {!items ? (
        <Skeleton className="h-40" />
      ) : items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
          {query
            ? 'Nothing matches that filter.'
            : 'Nothing recorded yet. Changes you make in Halo will show up here.'}
        </p>
      ) : (
        <>
          <ul
            className="divide-y divide-line sm:hidden"
            aria-label="Audit log entries, newest first"
          >
            {items.map((e, i) => {
              const dt = detailText(e);
              return (
                <li key={`${e.ts}-${i}`} className="py-2.5 first:pt-0">
                  <p className="flex items-start justify-between gap-2 text-sm">
                    <span className="min-w-0">
                      <span className="font-medium">{e.user ?? '—'}</span> · {e.action}
                    </span>
                    {e.ok ? (
                      <CircleCheck
                        role="img"
                        className="mt-0.5 size-4 flex-none text-ok"
                        aria-label="succeeded"
                      />
                    ) : (
                      <CircleX
                        role="img"
                        className="mt-0.5 size-4 flex-none text-danger"
                        aria-label="failed"
                      />
                    )}
                  </p>
                  {dt && <p className="truncate font-mono text-[11px] text-subtle">{dt}</p>}
                  {!e.ok && e.error && <p className="text-xs text-danger">{e.error}</p>}
                  <p className="mt-0.5 text-[11px] text-subtle tabular">
                    {dateTime(e.ts)} · {e.ip.replace(/^::ffff:/, '')}
                  </p>
                </li>
              );
            })}
          </ul>

          <div
            className="hidden overflow-x-auto sm:block"
            tabIndex={0}
            role="region"
            aria-label="Audit log"
          >
            <table className="w-full min-w-[640px] text-sm">
              <caption className="sr-only">Audit log entries, newest first</caption>
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wider text-subtle">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    When
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Who
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Action
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Result
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    From
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((e, i) => {
                  const dt = detailText(e);
                  return (
                    <tr key={`${e.ts}-${i}`} className="align-top">
                      <td
                        className="whitespace-nowrap py-2 pr-3 text-xs text-muted tabular"
                        title={e.ts}
                      >
                        {dateTime(e.ts)}
                      </td>
                      <td className="py-2 pr-3 font-medium">{e.user ?? '—'}</td>
                      <td className="py-2 pr-3">
                        <span>{e.action}</span>
                        {dt && (
                          <span
                            className="block max-w-[42ch] truncate font-mono text-[11px] text-subtle"
                            title={dt}
                          >
                            {dt}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {e.ok ? (
                          <Badge tone="ok" icon={<CircleCheck />}>
                            OK
                          </Badge>
                        ) : (
                          <Badge tone="danger" icon={<CircleX />} className="max-w-[28ch]">
                            <span className="truncate" title={e.error}>
                              {e.error ?? 'Failed'}
                            </span>
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 font-mono text-xs text-subtle">
                        {e.ip.replace(/^::ffff:/, '')}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {cursor !== null && (
        <div className="mt-3 flex justify-center">
          <Button size="sm" loading={busy} onClick={() => void load(false)}>
            Load older entries
          </Button>
        </div>
      )}
    </Card>
  );
}

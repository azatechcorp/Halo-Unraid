import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type HaloUser, type Role } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { useQueryParam } from '@/lib/router';
import { ago, cn } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Tabs } from '@/components/ui/Tabs';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { DataTable, type Column, type FilterDef } from '@/components/ui/DataTable';
import { Modal } from '@/components/ui/Modal';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { TableSkeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  passwordProblem,
  passwordScore,
  SCORE_LABEL,
  USERNAME_HINT,
  USERNAME_RE,
} from '@/lib/password';
import {
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Lock,
  Pencil,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Trash2,
  UserPlus,
  Users as UsersIcon,
} from '@/components/icons';

const ROLE_TONE: Record<Role, 'accent' | 'info' | 'muted'> = {
  admin: 'accent',
  operator: 'info',
  viewer: 'muted',
};

const ROLE_HELP: Record<Role, string> = {
  admin: 'Everything: array, parity, users, backups configuration, diagnostics.',
  operator: 'Start/stop containers and VMs, spin disks, run backups, mark alerts read.',
  viewer: 'Read-only dashboards, logs and status.',
};

export function UsersPage() {
  const { can } = useAuth();
  const admin = can('admin');
  const [tab, setTab] = useQueryParam('tab', admin ? 'halo' : 'unraid');
  const view: 'halo' | 'unraid' = admin && tab !== 'unraid' ? 'halo' : 'unraid';

  return (
    <>
      <PageHeader
        title="Users & Access"
        description="Who can sign in to Halo, and which unRAID users can reach which shares."
      />
      <Tabs
        label="User views"
        value={view}
        onChange={setTab}
        panelId="panel-users"
        className="mb-4"
        items={[
          ...(admin
            ? [{ id: 'halo' as const, label: 'Halo accounts', icon: <ShieldCheck /> }]
            : []),
          { id: 'unraid' as const, label: 'unRAID users & shares', icon: <Layers /> },
        ]}
      />
      <div id="panel-users" role="tabpanel" aria-labelledby={`tab-${view}`}>
        {view === 'halo' ? <HaloAccounts /> : <UnraidAccess />}
      </div>
    </>
  );
}

function HaloAccounts() {
  const users = useResource('users', api.users);
  const [editing, setEditing] = useState<HaloUser | 'new' | null>(null);
  const toast = useToast();
  const confirm = useConfirm();
  const { session, status } = useAuth();

  const remove = async (u: HaloUser) => {
    const ok = await confirm({
      tone: 'danger',
      title: `Delete ${u.name}?`,
      body: 'Their sessions end immediately and they can no longer sign in to Halo.',
      confirmText: 'Delete account',
      typeToConfirm: u.name,
    });
    if (!ok) return;
    try {
      await api.deleteUser(u.id);
      toast.success(`${u.name} deleted`);
      await users.refresh();
    } catch (e) {
      toast.error('Could not delete account', (e as Error).message);
    }
  };

  const reset2fa = async (u: HaloUser) => {
    const ok = await confirm({
      tone: 'danger',
      title: `Reset two-factor for ${u.name}?`,
      body: 'Use this when someone lost their phone and recovery codes. Their authenticator and recovery codes stop working, they are signed out everywhere, and they sign in next time with just their password.',
      confirmText: 'Reset two-factor',
    });
    if (!ok) return;
    try {
      await api.resetUser2fa(u.id);
      toast.success(`Two-factor reset for ${u.name}`);
      await users.refresh();
    } catch (e) {
      toast.error('Could not reset two-factor', (e as Error).message);
    }
  };

  const filters = useMemo<FilterDef<HaloUser>[]>(
    () => [
      {
        key: 'role',
        label: 'Role',
        options: [
          { value: 'admin', label: 'Admins' },
          { value: 'operator', label: 'Operators' },
          { value: 'viewer', label: 'Viewers' },
        ],
        match: (u, v) => u.role === v,
      },
      {
        key: 'tfa',
        label: 'Two-factor',
        options: [
          { value: 'on', label: 'Two-factor on' },
          { value: 'off', label: 'Password only' },
        ],
        match: (u, v) => u.twoFactor === (v === 'on'),
      },
    ],
    [],
  );

  const renderAvatar = (u: HaloUser) => {
    const hue = [...u.name].reduce((acc, ch) => acc + ch.charCodeAt(0) * 7, 0) % 360;
    return (
      <span
        className="grid size-9 flex-none place-items-center rounded-full text-sm font-semibold uppercase text-white"
        style={{
          background: `linear-gradient(135deg, oklch(0.62 0.17 ${hue}), oklch(0.5 0.17 ${hue + 40}))`,
        }}
        aria-hidden
      >
        {u.name[0]}
      </span>
    );
  };

  const isMe = (u: HaloUser) => session?.source === 'halo' && session.name === u.name;

  const columns: Column<HaloUser>[] = [
    {
      key: 'name',
      header: 'Account',
      sort: (u) => u.name,
      cell: (u) => (
        <div className="flex items-center gap-3">
          {renderAvatar(u)}
          <div className="min-w-0">
            <p className="font-medium">
              {u.name}
              {isMe(u) && <span className="ml-2 text-xs text-subtle">(you)</span>}
            </p>
            <p className="truncate text-xs text-subtle">{u.description || '—'}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'role',
      header: 'Role',
      sort: (u) => u.role,
      cell: (u) => (
        <Badge tone={ROLE_TONE[u.role]} className="capitalize">
          {u.role}
        </Badge>
      ),
    },
    {
      key: 'state',
      header: 'Status',
      hideBelow: 'md',
      sort: (u) => Number(u.disabled),
      cell: (u) =>
        u.disabled ? (
          <Badge tone="warn" icon={<Lock />}>
            Disabled
          </Badge>
        ) : (
          <Badge tone="ok">Active</Badge>
        ),
    },
    {
      key: 'tfa',
      header: 'Two-factor',
      hideBelow: 'md',
      sort: (u) => Number(u.twoFactor),
      cell: (u) =>
        u.twoFactor ? (
          <Badge tone="ok" icon={<Smartphone />}>
            On
          </Badge>
        ) : (
          <Badge icon={<ShieldOff />}>Off</Badge>
        ),
    },
    {
      key: 'seen',
      header: 'Last sign-in',
      hideBelow: 'md',
      sort: (u) => u.lastLogin ?? '',
      cell: (u) => <span className="text-sm text-muted">{ago(u.lastLogin)}</span>,
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      cell: (u) => (
        <div
          className="flex justify-end gap-1"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {u.twoFactor && !isMe(u) && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon={<ShieldOff />}
              onClick={() => void reset2fa(u)}
            >
              Reset two-factor for {u.name}
            </Button>
          )}
          <Button size="sm" variant="ghost" iconOnly icon={<Pencil />} onClick={() => setEditing(u)}>
            Edit {u.name}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon={<Trash2 />}
            disabled={isMe(u)}
            onClick={() => void remove(u)}
          >
            Delete {u.name}
          </Button>
        </div>
      ),
    },
  ];

  if (users.error && !users.data) {
    return <ErrorState error={users.error} onRetry={users.refresh} />;
  }

  return (
    <>
      {status?.unraidLogin && (
        <p className="mb-3 flex items-start gap-2 text-sm text-muted">
          <KeyRound className="mt-0.5 size-4 flex-none text-accent" aria-hidden />
          <span>
            The unRAID <code className="font-mono text-ink">root</code> account can also sign in (as
            admin) with the server’s root password.
          </span>
        </p>
      )}
      <DataTable
        label="accounts"
        rows={users.data}
        columns={columns}
        rowKey={(u) => u.id}
        search={(u) => `${u.name} ${u.description}`}
        searchPlaceholder="Search accounts…"
        filters={filters}
        initialSort={{ key: 'name', dir: 'asc' }}
        onRowClick={setEditing}
        toolbar={
          <Button
            variant="primary"
            size="sm"
            icon={<UserPlus />}
            onClick={() => setEditing('new')}
          >
            Add account
          </Button>
        }
        empty={
          <EmptyState
            icon={<UsersIcon />}
            title="No Halo accounts yet"
            body="Add accounts for family or teammates with the role they need."
            action={
              <Button
                variant="primary"
                size="sm"
                icon={<UserPlus />}
                onClick={() => setEditing('new')}
              >
                Add account
              </Button>
            }
          />
        }
        mobileCard={(u) => (
          <div className="flex items-center gap-3">
            {renderAvatar(u)}
            <div className="min-w-0 flex-1">
              <p className="font-medium">{u.name}</p>
              <p className="truncate text-xs text-subtle">{u.description || ago(u.lastLogin)}</p>
            </div>
            <Badge tone={ROLE_TONE[u.role]} className="capitalize">
              {u.role}
            </Badge>
          </div>
        )}
      />
      <AccountForm
        open={editing !== null}
        user={editing === 'new' ? null : editing}
        existing={users.data ?? []}
        self={editing !== 'new' && editing ? isMe(editing) : false}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void users.refresh();
        }}
      />
    </>
  );
}

function AccountForm({
  open,
  user,
  existing,
  self,
  onClose,
  onSaved,
}: {
  open: boolean;
  user: HaloUser | null;
  existing: HaloUser[];
  self: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [password, setPassword] = useState('');
  const [disabled, setDisabled] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!open) return;
    setTouched(false);
    setShowPw(false);
    setPassword('');
    setName(user?.name ?? '');
    setDescription(user?.description ?? '');
    setRole(user?.role ?? 'viewer');
    setDisabled(user?.disabled ?? false);
  }, [open, user]);

  const pwScore = passwordScore(password);
  const errors = {
    name: user
      ? undefined
      : !USERNAME_RE.test(name)
        ? USERNAME_HINT
        : name === 'root' || existing.some((u) => u.name === name)
          ? 'That username is taken'
          : undefined,
    password:
      !user && !password
        ? 'Set a password'
        : password
          ? (passwordProblem(password) ?? undefined)
          : undefined,
    role: self && role !== 'admin' ? 'You can’t remove your own admin role.' : undefined,
  };
  const valid = !errors.name && !errors.password && !errors.role;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!valid) {
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    setSaving(true);
    try {
      if (user) {
        await api.updateUser(user.id, {
          role,
          description,
          disabled,
          ...(password ? { password } : {}),
        });
      } else {
        await api.createUser({ name, role, description, password });
      }
      toast.success(user ? 'Changes saved' : `${name} can now sign in`);
      onSaved();
    } catch (err) {
      toast.error('Could not save account', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={user ? <Pencil /> : <UserPlus />}
      title={user ? `Edit ${user.name}` : 'Add account'}
      description={
        user
          ? 'Change role, description or password.'
          : 'Creates a Halo sign-in. It does not create an unRAID/SMB user.'
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="account-form" loading={saving}>
            {user ? 'Save changes' : 'Create account'}
          </Button>
        </>
      }
    >
      <form
        ref={formRef}
        id="account-form"
        noValidate
        onSubmit={(e) => void submit(e)}
        className="space-y-4"
      >
        <Field
          label="Username"
          error={touched ? errors.name : undefined}
          hint={user ? 'Usernames can’t be changed' : undefined}
        >
          <input
            className="input font-mono"
            name="username"
            value={name}
            disabled={Boolean(user)}
            onChange={(e) => setName(e.target.value.toLowerCase())}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>

        <Field
          label={user ? 'New password' : 'Password'}
          optional={Boolean(user)}
          error={touched ? errors.password : undefined}
          hint={user ? 'Leave blank to keep the current password' : undefined}
        >
          <div className="input-group">
            <KeyRound aria-hidden />
            <input
              className="input pr-11"
              name="password"
              type={showPw ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
            <button
              type="button"
              className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
              onClick={() => setShowPw((v) => !v)}
              aria-label="Show password"
              aria-pressed={showPw}
            >
              {showPw ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </Field>

        {password && (
          <div className="-mt-2 flex items-center gap-3" aria-live="polite">
            <div className="flex flex-1 gap-1" aria-hidden>
              {[0, 1, 2, 3].map((i) => (
                <span
                  key={i}
                  className={cn(
                    'h-1 flex-1 rounded-full transition-colors',
                    i < pwScore
                      ? pwScore <= 1
                        ? 'bg-danger'
                        : pwScore === 2
                          ? 'bg-warn'
                          : 'bg-ok'
                      : 'bg-line-strong',
                  )}
                />
              ))}
            </div>
            <span className="w-20 text-right text-xs text-muted">{SCORE_LABEL[pwScore]}</span>
          </div>
        )}

        <Field label="Description" optional>
          <input
            className="input"
            name="description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g. Family, on-call…"
          />
        </Field>

        <div>
          <p className="field-label">Role</p>
          <Segmented
            label="Role"
            value={role}
            onChange={setRole}
            options={[
              { value: 'admin', label: 'Admin' },
              { value: 'operator', label: 'Operator' },
              { value: 'viewer', label: 'Viewer' },
            ]}
          />
          <p className="field-hint">{ROLE_HELP[role]}</p>
          {errors.role && (
            <p role="alert" className="field-error">
              {errors.role}
            </p>
          )}
        </div>

        {user && !self && (
          <Switch
            checked={disabled}
            onChange={setDisabled}
            label="Disable sign-in"
            description="Keeps the account but blocks access and ends its sessions"
          />
        )}
      </form>
    </Modal>
  );
}

function UnraidAccess() {
  const { data, error, refresh } = useResource('unraid-users', api.unraidUsers);
  const shares = useResource('shares', api.shares);

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  if (!data) {
    return (
      <div className="glass">
        <TableSkeleton />
      </div>
    );
  }
  if (!data.available) {
    return (
      <div className="glass">
        <EmptyState
          icon={<Layers />}
          title="unRAID user data not mounted"
          body="Mount /var/local/emhttp at /host/emhttp to see unRAID users and share security."
        />
      </div>
    );
  }

  const shareNames = Object.keys(data.access);
  const users = data.users.filter((u) => u.name !== 'root');

  return (
    <div className="space-y-4">
      <div className="glass overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line p-4">
          <div>
            <p className="font-semibold">SMB share access</p>
            <p className="text-xs text-subtle">
              From unRAID’s share security settings. Edit in unRAID → Shares.
            </p>
          </div>
          <p className="text-xs text-subtle">RW = read/write · R = read-only · — = no access</p>
        </div>

        {!shareNames.length ? (
          <EmptyState icon={<Layers />} title="No exported shares" />
        ) : (
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label="SMB share access matrix"
          >
            <table className="table">
              <caption className="sr-only">SMB share access by unRAID user</caption>
              <thead>
                <tr>
                  <th scope="col">Share</th>
                  <th scope="col">Security</th>
                  {users.map((u) => (
                    <th key={u.name} scope="col" className="text-center">
                      {u.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shareNames.map((s) => (
                  <tr key={s}>
                    <th
                      scope="row"
                      className="!static !bg-transparent !text-sm !font-medium !text-ink"
                    >
                      {s}
                      <span className="block text-[11px] font-normal text-subtle">
                        {shares.data?.find((x) => x.name === s)?.comment}
                      </span>
                    </th>
                    <td>
                      <Badge
                        tone={
                          data.access[s]?.__security === 'public'
                            ? 'warn'
                            : data.access[s]?.__security === 'private'
                              ? 'accent'
                              : 'muted'
                        }
                        className="capitalize"
                      >
                        {data.access[s]?.__security || '—'}
                      </Badge>
                    </td>
                    {users.map((u) => {
                      const perm = data.access[s]?.[u.name] ?? 'none';
                      return (
                        <td key={u.name} className="text-center">
                          <span
                            className={cn(
                              'inline-flex h-6 min-w-12 items-center justify-center rounded-md px-2 text-[11px] font-medium',
                              perm === 'write'
                                ? 'bg-accent/15 text-accent'
                                : perm === 'read'
                                  ? 'bg-info/15 text-info'
                                  : 'text-subtle',
                            )}
                          >
                            <span aria-hidden="true">
                              {perm === 'write' ? 'RW' : perm === 'read' ? 'R' : '—'}
                            </span>
                            <span className="sr-only">
                              {perm === 'write'
                                ? 'Read and write'
                                : perm === 'read'
                                  ? 'Read only'
                                  : 'No access'}
                            </span>
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="glass overflow-hidden">
        <p className="border-b border-line p-4 font-semibold">unRAID users</p>
        <ul className="divide-y divide-line">
          {data.users.map((u) => (
            <li key={u.name} className="flex items-center gap-3 px-4 py-3">
              <span
                className="grid size-8 place-items-center rounded-full bg-surface-2 text-xs font-semibold uppercase text-accent"
                aria-hidden
              >
                {u.name[0]}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{u.name}</p>
                <p className="truncate text-xs text-subtle">{u.description || '—'}</p>
              </div>
              {u.name === 'root' && <Badge tone="accent">Administrator</Badge>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

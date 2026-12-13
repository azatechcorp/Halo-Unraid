import { useMemo, useState } from 'react';
import { api, type AppStoreTemplate, type Stack } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useQueryParam } from '@/lib/router';
import { useAuth } from '@/lib/auth';
import { ago } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tabs, type TabItem } from '@/components/ui/Tabs';
import { DataTable, type Column, type FilterDef } from '@/components/ui/DataTable';
import { Field } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { EmptyState, ErrorState } from '@/components/ui/State';
import {
  Boxes,
  Cloud,
  Eye,
  EyeOff,
  Plus,
  Store,
  Terminal,
  Trash2,
} from '@/components/icons';
import { AppIcon, TemplatesTab } from './stacks/TemplatesTab';
import { UnraidInstallModal } from './stacks/UnraidInstallModal';
import { StackContainersModal } from './stacks/StackContainersModal';
import { StackWorkspace } from './stacks/StackWorkspace';

type StackTab = 'stacks' | 'templates' | 'variables';
type WorkspaceTarget = { mode: 'create' } | { mode: 'edit'; id: string } | null;

export function StacksPage() {
  const { can } = useAuth();
  const operator = can('operator');
  const admin = can('admin');
  const toast = useToast();
  const confirm = useConfirm();
  const [tabParam, setTabParam] = useQueryParam('tab');
  const tab: StackTab =
    tabParam === 'templates' || tabParam === 'appstore'
      ? 'templates'
      : tabParam === 'variables' && admin
        ? 'variables'
        : 'stacks';
  const setTab = (next: StackTab) => setTabParam(next === 'stacks' ? '' : next);

  const [workspace, setWorkspace] = useState<WorkspaceTarget>(null);
  const [installTarget, setInstallTarget] = useState<{
    id: string;
    detail?: AppStoreTemplate;
  } | null>(null);
  const stacksCache = useResource('stacks', api.stacks, { interval: 0 });

  const useTemplate = (id: string, detail?: AppStoreTemplate) => setInstallTarget({ id, detail });

  const removeStack = async (s: Stack) => {
    const ok = await confirm({
      title: `Delete stack ${s.name}?`,
      body: 'The stack is taken down first (containers are removed), then its files are deleted from the server. Volumes and data outside the stack are kept.',
      confirmText: 'Delete stack',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    try {
      await toast.promise(api.stackDelete(s.id), {
        loading: `Deleting ${s.name}…`,
        success: `${s.name} deleted`,
        error: `Couldn’t delete ${s.name}`,
      });
      setWorkspace(null);
      await stacksCache.refresh();
    } catch {
      // Toast displayed
    }
  };

  if (workspace) {
    return (
      <StackWorkspace
        key={workspace.mode === 'create' ? 'create' : `edit:${workspace.id}`}
        mode={workspace.mode}
        stackId={workspace.mode === 'edit' ? workspace.id : null}
        operator={operator}
        admin={admin}
        onBack={() => setWorkspace(null)}
        onChanged={async () => {
          await stacksCache.refresh();
        }}
        onBrowseStore={() => {
          setWorkspace(null);
          setTab('templates');
        }}
        onDelete={removeStack}
      />
    );
  }

  const tabItems: TabItem<StackTab>[] = [
    { id: 'stacks', label: 'Stacks', icon: <Boxes /> },
    { id: 'templates', label: 'Appstore', icon: <Store /> },
    ...(admin ? [{ id: 'variables' as const, label: 'Variables', icon: <Terminal /> }] : []),
  ];

  return (
    <>
      <PageHeader
        title="Stacks"
        description="Unraid Appstore apps and Docker Compose projects — deploy from Community Applications, git repos, or your own compose workspace."
      />
      <Tabs
        label="Stack sections"
        value={tab}
        onChange={setTab}
        idPrefix="stacks"
        panelId="stacks-panel"
        items={tabItems}
      />

      <div id="stacks-panel" role="tabpanel" aria-labelledby={`stacks-${tab}`} className="mt-5">
        {tab === 'stacks' && (
          <StacksTab
            operator={operator}
            admin={admin}
            onBrowseApps={() => setTab('templates')}
            onNewStack={() => setWorkspace({ mode: 'create' })}
            onOpenStack={(id) => setWorkspace({ mode: 'edit', id })}
          />
        )}
        {tab === 'templates' && <TemplatesTab onUse={useTemplate} />}
        {tab === 'variables' && admin && <VariablesTab admin={admin} />}
      </div>

      <UnraidInstallModal
        templateId={installTarget?.id ?? null}
        initialDetail={installTarget?.detail ?? null}
        onClose={() => setInstallTarget(null)}
        onInstalled={() => {
          void stacksCache.refresh();
          setTab('stacks');
        }}
      />
    </>
  );
}

function StacksTab({
  operator,
  admin,
  onBrowseApps,
  onNewStack,
  onOpenStack,
}: {
  operator: boolean;
  admin: boolean;
  onBrowseApps: () => void;
  onNewStack: () => void;
  onOpenStack: (id: string) => void;
}) {
  const { data, error, refresh } = useResource('stacks', api.stacks, { interval: 8000 });
  const [containersStackId, setContainersStackId] = useState<string | null>(null);
  const containersStack = containersStackId
    ? (data?.find((s) => s.id === containersStackId) ?? null)
    : null;

  const filters = useMemo<FilterDef<Stack>[]>(
    () => [
      {
        key: 'state',
        label: 'State',
        options: [
          { value: 'running', label: 'Running' },
          { value: 'stopped', label: 'Stopped' },
          { value: 'git', label: 'Git' },
          { value: 'external', label: 'External' },
        ],
        match: (s, v) =>
          v === 'running'
            ? s.running > 0
            : v === 'stopped'
              ? s.running === 0 && s.containers.length > 0
              : v === 'external'
                ? s.source.type === 'external'
                : s.source.type === 'git',
      },
    ],
    [],
  );

  const columns: Column<Stack>[] = [
    {
      key: 'name',
      header: 'Stack',
      sort: (s) => s.name.toLowerCase(),
      cell: (s) => (
        <div className="flex items-center gap-3">
          {s.templateIcon ? (
            <AppIcon icon={s.templateIcon} name={s.name} size="sm" />
          ) : (
            <span
              className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent"
              aria-hidden
            >
              {s.source.type === 'git' ? <Cloud /> : <Boxes />}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-medium">
              <button
                type="button"
                className="truncate text-left font-medium text-ink transition hover:text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                onClick={(e) => {
                  e.stopPropagation();
                  setContainersStackId(s.id);
                }}
              >
                {s.name}
              </button>
              {s.source.type === 'git' && <Badge tone="info">git</Badge>}
              {s.source.type === 'external' && <Badge>external</Badge>}
            </div>
            <p className="truncate text-xs text-subtle">
              {s.source.type === 'git'
                ? s.source.url
                : s.source.type === 'external'
                  ? s.source.path
                    ? `External · ${s.source.path}`
                    : 'External compose project'
                  : s.templateName
                    ? `Template: ${s.templateName}`
                    : s.templateId
                      ? `Template: ${s.templateId}`
                      : 'Local compose workspace'}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: 'services',
      header: 'Services',
      sort: (s) => s.services,
      cell: (s) => <span className="text-sm tabular text-muted">{s.services || '—'}</span>,
    },
    {
      key: 'running',
      header: 'Running',
      sort: (s) => s.running,
      cell: (s) =>
        s.containers.length === 0 ? (
          <span className="text-xs text-subtle">Never deployed</span>
        ) : (
          <span className="text-sm tabular text-muted">
            {s.running}/{s.services}
          </span>
        ),
    },
    {
      key: 'last',
      header: 'Last action',
      hideBelow: 'lg',
      sort: (s) => s.lastAction?.at ?? '',
      cell: (s) =>
        s.lastAction ? (
          <div>
            <StatusBadge status={s.lastAction.state === 'done' ? 'success' : 'failed'} />
            <p className="mt-1 text-[11px] text-subtle">
              {s.lastAction.action} · {ago(s.lastAction.at)}
            </p>
          </div>
        ) : (
          <span className="text-xs text-subtle">—</span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      cell: (s) => (
        <Button
          size="sm"
          variant="ghost"
          title={s.source.type === 'external' ? `View ${s.name} compose` : `Open ${s.name} workspace`}
          aria-label={`Open ${s.name} compose`}
          onClick={(e) => {
            e.stopPropagation();
            onOpenStack(s.id);
          }}
        >
          Open
        </Button>
      ),
    },
  ];

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;

  return (
    <>
      <div className="mb-4 flex flex-wrap justify-end gap-2">
        <Button icon={<Store />} onClick={onBrowseApps}>
          Browse Appstore
        </Button>
        {admin && (
          <Button variant="primary" icon={<Plus />} onClick={onNewStack}>
            Custom stack
          </Button>
        )}
      </div>

      <DataTable
        label="stacks"
        rows={data}
        columns={columns}
        rowKey={(s) => s.id}
        search={(s) => `${s.name} ${s.source.url ?? ''} ${s.source.path ?? ''} ${s.templateId ?? ''}`}
        searchPlaceholder="Search stacks…"
        filters={filters}
        initialSort={{ key: 'name', dir: 'asc' }}
        onRowClick={(s) => setContainersStackId(s.id)}
        empty={
          data?.length === 0 ? (
            <EmptyState
              icon={<Boxes />}
              title="No stacks yet"
              body="Deploy an app from the Unraid Appstore, clone a git repo, or open a Docker Compose workspace."
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <Button size="sm" icon={<Store />} onClick={onBrowseApps}>
                    Browse Appstore
                  </Button>
                  {admin && (
                    <Button size="sm" variant="primary" icon={<Plus />} onClick={onNewStack}>
                      Custom stack
                    </Button>
                  )}
                </div>
              }
            />
          ) : undefined
        }
        mobileCard={(s) => (
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-1.5 truncate font-medium">
                <span className="truncate">{s.name}</span>
                {s.source.type === 'external' && <Badge>external</Badge>}
                {s.source.type === 'git' && <Badge tone="info">git</Badge>}
              </p>
              <p className="truncate text-xs text-subtle">
                {s.containers.length ? `${s.running}/${s.services} running` : 'Never deployed'}
              </p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Open ${s.name} compose`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenStack(s.id);
              }}
            >
              Open
            </Button>
          </div>
        )}
      />

      <StackContainersModal
        stack={containersStack}
        operator={operator}
        admin={admin}
        onClose={() => setContainersStackId(null)}
        onOpenCompose={(stackId) => {
          setContainersStackId(null);
          onOpenStack(stackId);
        }}
        onChanged={refresh}
      />
    </>
  );
}

function VariablesTab({ admin }: { admin: boolean }) {
  const vars = useResource('variables', api.variables, { enabled: admin });
  const toast = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState<Record<string, boolean>>({});

  const save = async () => {
    if (!name.trim()) return;
    try {
      await toast.promise(api.variableSet(name.trim(), value), {
        loading: 'Saving…',
        success: 'Variable saved',
        error: 'Save failed',
      });
      setName('');
      setValue('');
      await vars.refresh();
    } catch {
      // Toast displayed
    }
  };

  const remove = async (k: string) => {
    const ok = await confirm({
      title: `Delete ${k}?`,
      body: 'Templates using it will fall back to their default value.',
      confirmText: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await toast.promise(api.variableDelete(k), {
        loading: 'Deleting…',
        success: 'Variable deleted',
        error: 'Delete failed',
      });
      await vars.refresh();
    } catch {
      // Toast displayed
    }
  };

  if (vars.error && !vars.data) return <ErrorState error={vars.error} onRetry={vars.refresh} />;
  const entries = Object.entries(vars.data ?? {});

  return (
    <div className="space-y-5">
      <p className="max-w-2xl text-sm text-muted">
        Shared values templates and stacks can use — set them once, reuse them across projects.
        Secrets stay server-side.
      </p>
      {admin && (
        <form
          className="glass card-pad flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field label="Name" className="min-w-40 flex-1">
            <input
              className="input font-mono"
              value={name}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              placeholder="PLEX_CLAIM"
              required
            />
          </Field>
          <Field label="Value" className="min-w-40 flex-[2]">
            <input
              className="input"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="value"
            />
          </Field>
          <Button type="submit" variant="primary" icon={<Plus />} disabled={!name.trim()}>
            Add
          </Button>
        </form>
      )}
      {!vars.data ? (
        <p className="text-sm text-subtle">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-subtle">
          No variables yet. Add one above, or let a template prompt you on first use.
        </p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {entries.map(([k, v]) => (
            <li key={k} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-sm">{k}</p>
                <p className="truncate font-mono text-xs text-subtle">
                  {reveal[k] ? v : '••••••••'}
                </p>
              </div>
              {admin && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-pressed={Boolean(reveal[k])}
                    icon={reveal[k] ? <EyeOff /> : <Eye />}
                    onClick={() => setReveal((r) => ({ ...r, [k]: !r[k] }))}
                  >
                    {reveal[k] ? 'Hide' : 'Show'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<Trash2 />}
                    onClick={() => void remove(k)}
                  >
                    Delete {k}
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

import { useState } from 'react';
import { api, type DockerNetwork } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { cn, dateTime } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { Modal } from '@/components/ui/Modal';
import { Field, Switch } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { ErrorState } from '@/components/ui/State';
import {
  CircleAlert,
  Container as ContainerIcon,
  Link2,
  Network,
  Plug,
  Plus,
  Search,
  Trash2,
} from '@/components/icons';

const BUILTIN = new Set(['bridge', 'host', 'none']);
const NON_ATTACHABLE = new Set(['host', 'none']);

export function NetworksPage() {
  const { data, error, refresh } = useResource('networks', api.networks, { interval: 10_000 });
  const containers = useResource('containers', api.containers, { interval: 15_000 });
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const operator = can('operator');
  const admin = can('admin');

  const [createOpen, setCreateOpen] = useState(false);
  const [detail, setDetail] = useState<DockerNetwork | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [modalErr, setModalErr] = useState<string | null>(null);
  const [attachQ, setAttachQ] = useState('');
  const liveDetail = detail ? (data?.find((n) => n.id === detail.id) ?? detail) : null;

  const [form, setForm] = useState({
    name: '',
    driver: 'bridge',
    parent: '',
    subnet: '',
    gateway: '',
    internal: false,
  });
  const [saving, setSaving] = useState(false);

  const openDetail = (n: DockerNetwork) => {
    setModalErr(null);
    setAttachQ('');
    setDetail(n);
  };

  const create = async () => {
    setSaving(true);
    try {
      const needsParent = form.driver === 'macvlan' || form.driver === 'ipvlan';
      await toast.promise(
        api.networkCreate({
          name: form.name.trim(),
          driver: form.driver || 'bridge',
          parent: needsParent && form.parent.trim() ? form.parent.trim() : undefined,
          subnet: form.subnet.trim() || undefined,
          gateway: form.gateway.trim() || undefined,
          internal: form.internal,
        }),
        {
          loading: 'Creating network…',
          success: 'Network created',
          error: 'Couldn’t create network',
        },
      );
      setCreateOpen(false);
      setForm({
        name: '',
        driver: 'bridge',
        parent: '',
        subnet: '',
        gateway: '',
        internal: false,
      });
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setSaving(false);
    }
  };

  const remove = async (n: DockerNetwork) => {
    const ok = await confirm({
      title: `Delete ${n.name}?`,
      body: n.containers.length
        ? `${n.containers.length} ${
            n.containers.length === 1 ? 'container is' : 'containers are'
          } still attached — disconnect them first, or the delete will fail.`
        : 'The network is removed from Docker.',
      confirmText: 'Delete network',
      tone: 'danger',
    });
    if (!ok) return;
    setModalErr(null);
    try {
      await toast.promise(api.networkDelete(n.id), {
        loading: `Deleting ${n.name}…`,
        success: `${n.name} deleted`,
        error: `Couldn’t delete ${n.name}`,
      });
      setDetail(null);
      await refresh();
    } catch (e) {
      setModalErr((e as Error).message);
    }
  };

  const toggleContainer = async (
    n: DockerNetwork,
    target: string,
    label: string,
    connected: boolean,
  ) => {
    setBusyKey(`${connected ? 'disc' : 'conn'}:${target}`);
    setModalErr(null);
    try {
      await toast.promise(
        connected ? api.networkDisconnect(n.id, target) : api.networkConnect(n.id, target),
        {
          loading: `${connected ? 'Disconnecting' : 'Connecting'} ${label}…`,
          success: `${label} ${connected ? 'disconnected' : 'connected'}`,
          error: `Couldn’t ${connected ? 'disconnect' : 'connect'} ${label}`,
        },
      );
      await Promise.all([refresh(), containers.refresh()]);
    } catch (e) {
      setModalErr((e as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const columns: Column<DockerNetwork>[] = [
    {
      key: 'name',
      header: 'Network',
      sort: (n) => n.name.toLowerCase(),
      cell: (n) => (
        <div className="flex items-center gap-3">
          <span
            className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent"
            aria-hidden
          >
            <Network />
          </span>
          <div className="min-w-0">
            <p className="flex items-center gap-2 font-medium">
              {n.name}
              {BUILTIN.has(n.name) && <Badge>built-in</Badge>}
            </p>
            <p className="truncate text-xs text-subtle">
              {n.subnet ? `${n.subnet}${n.gateway ? ` · gw ${n.gateway}` : ''}` : n.driver}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: 'driver',
      header: 'Driver',
      hideBelow: 'md',
      sort: (n) => n.driver,
      cell: (n) => <span className="font-mono text-xs text-muted">{n.driver}</span>,
    },
    {
      key: 'scope',
      header: 'Scope',
      hideBelow: 'lg',
      sort: (n) => n.scope,
      cell: (n) => <span className="text-xs text-muted">{n.scope || '—'}</span>,
    },
    {
      key: 'internal',
      header: 'Type',
      hideBelow: 'xl',
      sort: (n) => (n.internal ? 1 : 0),
      cell: (n) => (
        <span className="text-xs text-muted">{n.internal ? 'Internal' : 'External'}</span>
      ),
    },
    {
      key: 'containers',
      header: 'Containers',
      sort: (n) => n.containers.length,
      cell: (n) =>
        n.containers.length ? (
          <div className="flex flex-wrap items-center gap-1">
            {n.containers.slice(0, 3).map((c) => (
              <Badge key={c.id ?? c.name} icon={<ContainerIcon />}>
                {c.name}
              </Badge>
            ))}
            {n.containers.length > 3 && <Badge>+{n.containers.length - 3}</Badge>}
          </div>
        ) : (
          <span className="text-xs text-subtle">None</span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      cell: (n) => (
        <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button size="sm" variant="ghost" icon={<Link2 />} onClick={() => openDetail(n)}>
            Details
          </Button>
          {admin && !BUILTIN.has(n.name) && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon={<Trash2 />}
              onClick={() => void remove(n)}
            >
              Delete {n.name}
            </Button>
          )}
        </div>
      ),
    },
  ];

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;

  const attachedIds = new Set(liveDetail?.containers.map((c) => c.id).filter(Boolean) ?? []);
  const attachedNames = new Set(liveDetail?.containers.map((c) => c.name) ?? []);
  const unattached = (containers.data ?? []).filter(
    (c) => !attachedIds.has(c.id) && !attachedNames.has(c.name),
  );
  const incompatibleCount = unattached.filter(
    (c) => c.network === 'host' || c.network === 'none' || c.network.startsWith('container:'),
  ).length;
  const attachable = unattached
    .filter(
      (c) => c.network !== 'host' && c.network !== 'none' && !c.network.startsWith('container:'),
    )
    .filter((c) => !attachQ.trim() || c.name.toLowerCase().includes(attachQ.trim().toLowerCase()));

  return (
    <>
      <PageHeader
        title="Networks"
        description={
          data
            ? `${data.length} ${data.length === 1 ? 'network' : 'networks'} on this host`
            : 'Loading networks…'
        }
        actions={
          admin && (
            <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
              Create network
            </Button>
          )
        }
      />

      <DataTable
        label="networks"
        rows={data}
        columns={columns}
        rowKey={(n) => n.id}
        search={(n) => `${n.name} ${n.driver} ${n.containers.map((c) => c.name).join(' ')}`}
        searchPlaceholder="Search networks or containers…"
        initialSort={{ key: 'name', dir: 'asc' }}
        onRowClick={(n) => openDetail(n)}
        mobileCard={(n) => (
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{n.name}</p>
              <p className="truncate text-xs text-subtle">
                {n.driver} ·{' '}
                {n.containers.length
                  ? `${n.containers.length} ${
                      n.containers.length === 1 ? 'container' : 'containers'
                    } (${n.containers
                      .slice(0, 2)
                      .map((c) => c.name)
                      .join(', ')}${n.containers.length > 2 ? '…' : ''})`
                  : 'no containers'}
              </p>
            </div>
          </div>
        )}
      />

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create network"
        icon={<Plus />}
        description="Bridge networks isolate services by name; macvlan and ipvlan assign LAN IPs directly."
        footer={
          <>
            <Button onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              type="submit"
              form="create-network-form"
              variant="primary"
              icon={<Plus />}
              loading={saving}
              disabled={!form.name.trim() || saving}
            >
              Create
            </Button>
          </>
        }
      >
        <form
          id="create-network-form"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (form.name.trim() && !saving) void create();
          }}
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Name" hint="Lowercase letters, numbers, dashes and underscores.">
              <input
                className="input"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="my-network"
                autoFocus
                required
              />
            </Field>
            <Field label="Driver">
              <select
                className="input font-mono"
                value={form.driver}
                onChange={(e) => setForm((f) => ({ ...f, driver: e.target.value }))}
              >
                <option value="bridge">bridge</option>
                <option value="macvlan">macvlan</option>
                <option value="ipvlan">ipvlan</option>
              </select>
            </Field>
          </div>

          {(form.driver === 'macvlan' || form.driver === 'ipvlan') && (
            <Field label="Parent interface" hint="Host NIC or bridge on Unraid, e.g. br0 or eth0.">
              <input
                className="input font-mono"
                value={form.parent}
                onChange={(e) => setForm((f) => ({ ...f, parent: e.target.value }))}
                placeholder="br0"
              />
            </Field>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Subnet" optional hint="e.g. 172.28.0.0/16">
              <input
                className="input font-mono"
                value={form.subnet}
                onChange={(e) => setForm((f) => ({ ...f, subnet: e.target.value }))}
                placeholder="172.28.0.0/16"
              />
            </Field>
            <Field label="Gateway" optional hint="e.g. 172.28.0.1">
              <input
                className="input font-mono"
                value={form.gateway}
                onChange={(e) => setForm((f) => ({ ...f, gateway: e.target.value }))}
                placeholder="172.28.0.1"
              />
            </Field>
          </div>
          <Switch
            checked={form.internal}
            onChange={(v) => setForm((f) => ({ ...f, internal: v }))}
            label="Internal only"
            description="No outbound access — containers can talk to each other but not to the LAN or internet."
          />
        </form>
      </Modal>

      <Modal
        open={Boolean(liveDetail)}
        onClose={() => {
          setDetail(null);
          setModalErr(null);
        }}
        size="lg"
        icon={<Network />}
        title={liveDetail?.name ?? ''}
        description={
          liveDetail
            ? `${liveDetail.driver} network${
                liveDetail.subnet ? ` · ${liveDetail.subnet}` : ''
              }${liveDetail.created ? ` · created ${dateTime(liveDetail.created)}` : ''}`
            : undefined
        }
      >
        {liveDetail && (
          <div className="space-y-5">
            <div className="flex flex-wrap gap-2">
              <Badge>{liveDetail.scope || 'local'}</Badge>
              {liveDetail.internal && <Badge tone="warn">Internal</Badge>}
              {Object.entries(liveDetail.labels)
                .filter(([k]) => !k.startsWith('com.docker'))
                .map(([k, v]) => (
                  <Badge key={k}>
                    <span className="font-mono">
                      {k}={v}
                    </span>
                  </Badge>
                ))}
            </div>

            {modalErr && (
              <p
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-sm text-danger"
              >
                <CircleAlert className="mt-0.5 size-4 flex-none" aria-hidden />
                <span>{modalErr}</span>
              </p>
            )}

            <div>
              <p className="mb-2 flex items-center gap-2 text-sm font-medium">
                <Plug className="size-4 text-accent" aria-hidden />
                Connected containers
                <span className="text-xs font-normal tabular text-subtle">
                  ({liveDetail.containers.length})
                </span>
              </p>
              {liveDetail.containers.length ? (
                <ul className="divide-y divide-line rounded-xl border border-line">
                  {liveDetail.containers.map((c) => {
                    const target = c.id || c.name;
                    const key = `disc:${target}`;
                    const running = c.state === 'running';
                    return (
                      <li
                        key={target}
                        className="flex items-center justify-between gap-3 px-3 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={cn(
                              'size-2 flex-none rounded-full',
                              running ? 'bg-ok' : 'bg-subtle',
                            )}
                            aria-hidden
                          />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{c.name}</p>
                            <p className="font-mono text-xs text-subtle">
                              {c.ipv4 ||
                                (c.state && !running ? `${c.state} · no IP` : 'no address')}
                            </p>
                          </div>
                        </div>
                        {operator && !NON_ATTACHABLE.has(liveDetail.name) && (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={busyKey === key}
                            disabled={Boolean(busyKey)}
                            onClick={() => void toggleContainer(liveDetail, target, c.name, true)}
                          >
                            Disconnect
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-sm text-subtle">No containers are attached.</p>
              )}
            </div>

            {operator && !NON_ATTACHABLE.has(liveDetail.name) && containers.data && (
              <div>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium">Attach a container</p>
                  {unattached.length - incompatibleCount > 8 && (
                    <div className="input-group w-48">
                      <Search aria-hidden />
                      <input
                        className="input !h-8 text-xs"
                        type="search"
                        value={attachQ}
                        onChange={(e) => setAttachQ(e.target.value)}
                        placeholder="Filter containers…"
                        aria-label="Filter containers to attach"
                      />
                    </div>
                  )}
                </div>
                {attachable.length > 0 ? (
                  <div className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
                    {attachable.map((c) => {
                      const key = `conn:${c.id}`;
                      return (
                        <Button
                          key={c.id}
                          size="sm"
                          icon={<Link2 />}
                          loading={busyKey === key}
                          disabled={Boolean(busyKey)}
                          onClick={() => void toggleContainer(liveDetail, c.id, c.name, false)}
                        >
                          {c.name}
                        </Button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-subtle">
                    {attachQ.trim()
                      ? 'No matching containers.'
                      : 'Every attachable container is already connected.'}
                  </p>
                )}
                {incompatibleCount > 0 && (
                  <p className="mt-2 text-xs text-subtle">
                    {incompatibleCount}{' '}
                    {incompatibleCount === 1 ? 'container using' : 'containers using'} host, none,
                    or shared container network mode cannot be attached to a bridge network.
                  </p>
                )}
              </div>
            )}

            {admin && !BUILTIN.has(liveDetail.name) && (
              <div className="border-t border-line pt-4">
                <Button
                  variant="danger"
                  icon={<Trash2 />}
                  disabled={Boolean(busyKey)}
                  onClick={() => void remove(liveDetail)}
                >
                  Delete network
                </Button>
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}

import { useState } from 'react';
import { api, type DockerVolume } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { dateTime } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { Modal } from '@/components/ui/Modal';
import { Field } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { ErrorState } from '@/components/ui/State';
import { Container as ContainerIcon, Database, Plus, Trash2 } from '@/components/icons';

export function VolumesPage() {
  const { data, error, refresh } = useResource('volumes', api.volumes, { interval: 10_000 });
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const admin = can('admin');

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  const create = async () => {
    setSaving(true);
    try {
      await toast.promise(api.volumeCreate({ name: name.trim() }), {
        loading: 'Creating volume…',
        success: 'Volume created',
        error: 'Couldn’t create volume',
      });
      setCreateOpen(false);
      setName('');
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setSaving(false);
    }
  };

  const remove = async (v: DockerVolume, force = false) => {
    const ok = await confirm({
      title: `Delete volume ${v.name}?`,
      body: force
        ? 'The volume and all its data are deleted permanently. There is no undo.'
        : v.usedBy.length
          ? `${v.usedBy.length} ${
              v.usedBy.length === 1 ? 'container still uses' : 'containers still use'
            } this volume. Force delete removes it anyway — their data is gone.`
          : 'The volume is empty of references; its data directory is removed.',
      confirmText: force ? 'Delete with data' : 'Delete volume',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await toast.promise(api.volumeDelete(v.name, force), {
        loading: `Deleting ${v.name}…`,
        success: `${v.name} deleted`,
        error: `Couldn’t delete ${v.name}`,
      });
      await refresh();
    } catch {
      // Toast displayed
    }
  };

  const prune = async () => {
    const ok = await confirm({
      title: 'Prune unused volumes?',
      body: 'Every volume not mounted by a container is deleted, data included.',
      confirmText: 'Prune volumes',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    try {
      const r = await toast.promise(api.volumesPrune(), {
        loading: 'Pruning…',
        success: 'Pruned',
        error: 'Prune failed',
      });
      toast.info(`${r.deleted} ${r.deleted === 1 ? 'volume' : 'volumes'} removed`);
      await refresh();
    } catch {
      // Toast displayed
    }
  };

  const columns: Column<DockerVolume>[] = [
    {
      key: 'name',
      header: 'Volume',
      sort: (v) => v.name.toLowerCase(),
      cell: (v) => (
        <div className="flex items-center gap-3">
          <span
            className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent"
            aria-hidden
          >
            <Database />
          </span>
          <div className="min-w-0">
            <p className="truncate font-medium">{v.name}</p>
            <p className="truncate text-xs text-subtle">{v.mountpoint}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'driver',
      header: 'Driver',
      hideBelow: 'md',
      sort: (v) => v.driver,
      cell: (v) => <span className="font-mono text-xs text-muted">{v.driver}</span>,
    },
    {
      key: 'scope',
      header: 'Scope',
      hideBelow: 'lg',
      sort: (v) => v.scope,
      cell: (v) => <span className="text-xs text-muted">{v.scope || '—'}</span>,
    },
    {
      key: 'created',
      header: 'Created',
      hideBelow: 'xl',
      sort: (v) => v.created ?? '',
      cell: (v) => (
        <span className="text-xs text-muted">{v.created ? dateTime(v.created) : '—'}</span>
      ),
    },
    {
      key: 'usedBy',
      header: 'Used by',
      sort: (v) => v.usedBy.length,
      cell: (v) =>
        v.usedBy.length ? (
          <div className="flex flex-wrap gap-1">
            {v.usedBy.slice(0, 3).map((n) => (
              <Badge key={n} icon={<ContainerIcon />}>
                {n}
              </Badge>
            ))}
            {v.usedBy.length > 3 && <Badge>+{v.usedBy.length - 3}</Badge>}
          </div>
        ) : (
          <span className="text-xs text-subtle">Unused</span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      cell: (v) =>
        admin ? (
          <div
            className="flex items-center justify-end gap-1"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon={<Trash2 />}
              onClick={() => void remove(v, v.usedBy.length > 0)}
            >
              Delete {v.name}
            </Button>
          </div>
        ) : null,
    },
  ];

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  const unused = data?.filter((v) => !v.usedBy.length).length ?? 0;

  return (
    <>
      <PageHeader
        title="Volumes"
        description={
          data
            ? `${data.length} ${data.length === 1 ? 'volume' : 'volumes'}${
                unused ? ` · ${unused} unused` : ''
              }`
            : 'Loading volumes…'
        }
        actions={
          admin && (
            <>
              <Button icon={<Trash2 />} onClick={() => void prune()}>
                Prune unused
              </Button>
              <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
                Create volume
              </Button>
            </>
          )
        }
      />

      <DataTable
        label="volumes"
        rows={data}
        columns={columns}
        rowKey={(v) => v.name}
        search={(v) => `${v.name} ${v.mountpoint} ${v.usedBy.join(' ')}`}
        searchPlaceholder="Search volumes…"
        initialSort={{ key: 'name', dir: 'asc' }}
        mobileCard={(v) => (
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{v.name}</p>
              <p className="truncate text-xs text-subtle">
                {v.usedBy.length ? `used by ${v.usedBy.join(', ')}` : 'unused'}
              </p>
            </div>
            {admin && (
              <div
                className="flex flex-none items-center gap-1"
                onClick={(e) => e.stopPropagation()}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  iconOnly
                  icon={<Trash2 />}
                  onClick={() => void remove(v, v.usedBy.length > 0)}
                >
                  Delete {v.name}
                </Button>
              </div>
            )}
          </div>
        )}
      />

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create volume"
        icon={<Plus />}
        description="A named volume Docker manages under /var/lib/docker/volumes."
        footer={
          <>
            <Button onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              type="submit"
              form="create-volume-form"
              variant="primary"
              icon={<Plus />}
              loading={saving}
              disabled={!name.trim() || saving}
            >
              Create
            </Button>
          </>
        }
      >
        <form
          id="create-volume-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !saving) void create();
          }}
        >
          <Field label="Name" hint="Lowercase letters, numbers, dashes and underscores.">
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-data"
              autoFocus
              required
            />
          </Field>
        </form>
      </Modal>
    </>
  );
}

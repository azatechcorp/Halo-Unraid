import { useEffect, useRef, useState } from 'react';
import { api, type DockerImage, type ImageHistoryLayer } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useQueryParam } from '@/lib/router';
import { useAuth } from '@/lib/auth';
import { bytes, dateTime } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tabs } from '@/components/ui/Tabs';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { Modal } from '@/components/ui/Modal';
import { Field } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { ErrorState } from '@/components/ui/State';
import { Container as ContainerIcon, Download, Hammer, History, Layers, Trash2 } from '@/components/icons';
import { BuildsTab } from './images/BuildsTab';

type ImagesTab = 'images' | 'builds';

export function ImagesPage() {
  const { data, error, refresh } = useResource('images', api.images, { interval: 10_000 });
  const [tabParam, setTabParam] = useQueryParam('tab');
  const tab: ImagesTab = tabParam === 'builds' ? 'builds' : 'images';
  const setTab = (next: ImagesTab) => setTabParam(next === 'images' ? '' : next);
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const operator = can('operator');
  const admin = can('admin');

  const [pullOpen, setPullOpen] = useState(false);
  const [pullRef, setPullRef] = useState('');
  const [pulling, setPulling] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [history, setHistory] = useState<DockerImage | null>(null);
  const [layers, setLayers] = useState<ImageHistoryLayer[] | null>(null);
  const [layerErr, setLayerErr] = useState<string | null>(null);
  const unmountAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    unmountAbortRef.current = ac;
    return () => ac.abort();
  }, []);

  const totalBytes = data?.reduce((s, i) => s + i.size, 0) ?? 0;

  const pull = async () => {
    const ref = pullRef.trim();
    if (!ref) return;
    const signal = unmountAbortRef.current?.signal;
    if (signal?.aborted) return;
    setPulling(true);
    const tid = toast({ title: `Pulling ${ref}…`, body: 'Started', tone: 'info', duration: 0 });
    try {
      await api.pullImage(
        ref,
        (step) =>
          toast.update(tid, {
            title: `Pulling ${ref}…`,
            body: step || 'Working',
            tone: 'info',
            duration: 0,
          }),
        { signal },
      );
      if (signal?.aborted) return;
      toast.update(tid, { title: `${ref} pulled`, tone: 'success', duration: 4000 });
      setPullOpen(false);
      setPullRef('');
      await refresh();
    } catch (e) {
      if (signal?.aborted) return;
      toast.update(tid, {
        title: `Couldn’t pull ${ref}`,
        body: (e as Error).message,
        tone: 'error',
        duration: 10_000,
      });
    } finally {
      if (!signal?.aborted) setPulling(false);
    }
  };

  const removeImage = async (img: DockerImage) => {
    const label = img.tags[0] ?? img.id.replace(/^sha256:/, '').slice(0, 12);
    const inUse = img.usedBy.length > 0;
    const ok = await confirm({
      title: `Delete ${label}?`,
      body: inUse
        ? `Containers still use this image (${img.usedBy.join(', ')}). Delete will be forced, and those containers lose their image — recreate them from another tag.`
        : 'The image layers are removed from this host.',
      confirmText: inUse ? 'Force delete' : 'Delete image',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await toast.promise(api.imageDelete(img.id, inUse), {
        loading: `Deleting ${label}…`,
        success: `${label} deleted`,
        error: `Couldn’t delete ${label}`,
      });
      await refresh();
    } catch {
      // Toast displayed
    }
  };

  const prune = async () => {
    const ok = await confirm({
      title: 'Prune unused images?',
      body: 'Every image not used by a container (tagged and untagged) will be removed. Downloaded layers are gone for good.',
      confirmText: 'Prune images',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    setPruning(true);
    try {
      await toast.promise(api.imagesPrune(), {
        loading: 'Pruning unused images…',
        success: (r) =>
          r.deleted > 0
            ? `Removed ${r.deleted} ${r.deleted === 1 ? 'image' : 'images'} · ${bytes(r.reclaimed)} reclaimed`
            : 'No unused images to remove',
        error: 'Prune failed',
      });
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setPruning(false);
    }
  };

  const openHistory = async (img: DockerImage) => {
    setHistory(img);
    setLayers(null);
    setLayerErr(null);
    try {
      setLayers(await api.imageHistory(img.id));
    } catch (e) {
      setLayerErr((e as Error).message);
    }
  };

  const columns: Column<DockerImage>[] = [
    {
      key: 'tags',
      header: 'Image',
      sort: (i) => (i.tags[0] ?? '').toLowerCase(),
      cell: (i) => (
        <div className="min-w-0">
          {i.tags.length ? (
            i.tags.slice(0, 3).map((t) => (
              <p key={t} className="truncate font-mono text-sm">
                {t}
              </p>
            ))
          ) : (
            <p className="font-mono text-sm text-subtle">untagged</p>
          )}
          {i.tags.length > 3 && (
            <p className="text-xs text-subtle">+{i.tags.length - 3} more tags</p>
          )}
        </div>
      ),
    },
    {
      key: 'id',
      header: 'ID',
      hideBelow: 'lg',
      sort: (i) => i.id,
      cell: (i) => (
        <span className="font-mono text-xs text-muted">
          {i.id.replace(/^sha256:/, '').slice(0, 12)}
        </span>
      ),
    },
    {
      key: 'size',
      header: 'Size',
      sort: (i) => i.size,
      cell: (i) => <span className="text-sm tabular text-muted">{bytes(i.size)}</span>,
    },
    {
      key: 'created',
      header: 'Built',
      hideBelow: 'md',
      sort: (i) => i.created ?? '',
      cell: (i) => (
        <span className="text-xs text-muted">{i.created ? dateTime(i.created) : '—'}</span>
      ),
    },
    {
      key: 'usedBy',
      header: 'Used by',
      sort: (i) => i.usedBy.length,
      cell: (i) =>
        i.usedBy.length ? (
          <div className="flex flex-wrap gap-1">
            {i.usedBy.slice(0, 3).map((n) => (
              <Badge key={n} icon={<ContainerIcon />}>
                {n}
              </Badge>
            ))}
            {i.usedBy.length > 3 && <Badge>+{i.usedBy.length - 3}</Badge>}
          </div>
        ) : (
          <span className="text-xs text-subtle">Unused</span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      cell: (i) => {
        const label = i.tags[0] ?? i.id.replace(/^sha256:/, '').slice(0, 12);
        return (
          <div
            className="flex items-center justify-end gap-1"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon={<History />}
              onClick={() => void openHistory(i)}
            >
              History for {label}
            </Button>
            {admin && (
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon={<Trash2 />}
                onClick={() => void removeImage(i)}
              >
                Delete {label}
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  if (tab === 'images' && error && !data) return <ErrorState error={error} onRetry={refresh} />;

  return (
    <>
      <PageHeader
        title="Images"
        description={
          tab === 'builds'
            ? 'Build container images for local use or push to a registry.'
            : data
              ? `${data.length} ${data.length === 1 ? 'image' : 'images'} · ${bytes(totalBytes)} on disk`
              : 'Loading images…'
        }
        actions={
          tab === 'images' ? (
            <>
              {operator && (
                <Button icon={<Download />} onClick={() => setPullOpen(true)}>
                  Pull image
                </Button>
              )}
              {admin && (
                <Button icon={<Trash2 />} loading={pruning} onClick={() => void prune()}>
                  Prune unused
                </Button>
              )}
            </>
          ) : undefined
        }
      />

      <Tabs
        label="Image sections"
        value={tab}
        onChange={setTab}
        idPrefix="images"
        panelId="images-panel"
        items={[
          { id: 'images', label: 'Images', icon: <Layers /> },
          { id: 'builds', label: 'Builds', icon: <Hammer /> },
        ]}
      />

      <div id="images-panel" role="tabpanel" aria-labelledby={`images-${tab}`} className="mt-5">
        {tab === 'builds' ? (
          <BuildsTab onImageBuilt={refresh} />
        ) : (
          <DataTable
            label="images"
            rows={data}
            columns={columns}
            rowKey={(i) => i.id}
            search={(i) => `${i.tags.join(' ')} ${i.id}`}
            searchPlaceholder="Search images…"
            initialSort={{ key: 'tags', dir: 'asc' }}
            mobileCard={(i) => {
              const label = i.tags[0] ?? i.id.replace(/^sha256:/, '').slice(0, 12);
              return (
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm">{label}</p>
                    <p className="text-xs text-subtle">
                      {bytes(i.size)}
                      {i.usedBy.length ? ` · used by ${i.usedBy.length}` : ' · unused'}
                    </p>
                  </div>
                  <div
                    className="flex flex-none items-center gap-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={<History />}
                      onClick={() => void openHistory(i)}
                    >
                      History for {label}
                    </Button>
                    {admin && (
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon={<Trash2 />}
                        onClick={() => void removeImage(i)}
                      >
                        Delete {label}
                      </Button>
                    )}
                  </div>
                </div>
              );
            }}
          />
        )}
      </div>

      <Modal
        open={pullOpen}
        onClose={() => setPullOpen(false)}
        title="Pull an image"
        icon={<Download />}
        description="From Docker Hub or any registry. Leave the tag off for :latest."
        footer={
          <>
            <Button onClick={() => setPullOpen(false)}>Cancel</Button>
            <Button
              type="submit"
              form="pull-image-form"
              variant="primary"
              icon={<Download />}
              loading={pulling}
              disabled={!pullRef.trim() || pulling}
            >
              Pull
            </Button>
          </>
        }
      >
        <form
          id="pull-image-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (pullRef.trim() && !pulling) void pull();
          }}
        >
          <Field
            label="Image reference"
            hint="e.g. nginx:1.27, ghcr.io/org/app:latest, postgres:16"
          >
            <input
              className="input"
              value={pullRef}
              onChange={(e) => setPullRef(e.target.value)}
              placeholder="nginx:latest"
              autoFocus
              required
            />
          </Field>
        </form>
      </Modal>

      <Modal
        open={Boolean(history)}
        onClose={() => setHistory(null)}
        size="lg"
        icon={<History />}
        title="Image history"
        description={history?.tags[0] ?? history?.id}
      >
        {layerErr ? (
          <p
            className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
            role="alert"
          >
            {layerErr}
          </p>
        ) : !layers ? (
          <p className="text-sm text-subtle">Loading layers…</p>
        ) : (
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label={`Image layer history for ${history?.tags[0] ?? history?.id ?? 'image'}`}
          >
            <table className="w-full text-sm">
              <caption className="sr-only">
                Image layer history for {history?.tags[0] ?? history?.id}
              </caption>
              <thead>
                <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-subtle">
                  <th scope="col" className="py-2 pr-4">
                    Layer
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    Size
                  </th>
                  <th scope="col" className="py-2">
                    Created by
                  </th>
                </tr>
              </thead>
              <tbody>
                {layers.map((l, i) => (
                  <tr key={`${l.id}-${i}`} className="border-b border-line/50 align-top">
                    <td className="py-2 pr-4 font-mono text-xs text-muted">
                      {l.id.replace(/^sha256:/, '').slice(0, 12)}
                    </td>
                    <td className="py-2 pr-4 text-xs tabular text-muted">
                      {l.size ? bytes(l.size) : '—'}
                    </td>
                    <td className="py-2 text-xs">
                      <p className="break-all font-mono text-muted">{l.comment || l.author}</p>
                      {l.tags.length > 0 && (
                        <p className="mt-0.5 font-mono text-accent">{l.tags.join(', ')}</p>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </>
  );
}

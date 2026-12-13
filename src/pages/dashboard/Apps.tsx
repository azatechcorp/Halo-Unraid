import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AppShortcutOverride,
  type Container,
  type CustomLink,
  type DashboardSectionId,
  type UserPrefs,
} from '@/api';
import { faviconUrl, portUrl, safeHttpUrl, safeImageUrl, useHostIp, webUiUrl } from '@/lib/webui';
import { cn } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Field, Switch } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import {
  AppWindow,
  ChevronDown,
  ChevronUp,
  Container as ContainerIcon,
  ExternalLink,
  Eye,
  EyeOff,
  FileImage,
  Globe,
  GripVertical,
  Link2,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from '@/components/icons';

export const DEFAULT_ORDER: DashboardSectionId[] = [
  'apps',
  'performance',
  'services',
  'storage',
  'zfs',
  'activity',
];

const SECTION_LABELS: Record<DashboardSectionId, { name: string; desc: string }> = {
  apps: { name: 'Apps', desc: 'One-tap launcher for container web UIs and your own links' },
  performance: { name: 'Performance', desc: 'CPU, memory, network, GPU, sensors, UPS' },
  services: { name: 'Services', desc: 'Docker containers and virtual machines' },
  storage: { name: 'Storage', desc: 'Array capacity, parity and disks' },
  zfs: { name: 'ZFS Master', desc: 'ZFS pools, ARC cache hit ratio, scrub & trim' },
  activity: { name: 'Activity', desc: 'Backups and recent alerts' },
};

const initials = (name: string) =>
  name
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase() || '?';

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const normalizeUrl = (url: string) => {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return safeHttpUrl(candidate) ?? '';
};

const normalizeIconUrl = (url: string) => {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return safeImageUrl(candidate) ?? '';
};

export interface ResolvedShortcut {
  key: string;
  kind: 'container' | 'link';
  id: string;
  name: string;
  defaultName: string;
  url: string | null;
  defaultUrl: string | null;
  icon: string | null;
  defaultIcon: string | null;
  customIcon: string;
  running: boolean;
  hidden: boolean;
  customized: boolean;
}

export function buildShortcuts(
  containers: Container[] | undefined,
  prefs: UserPrefs | undefined,
  hostIp?: string | null,
): ResolvedShortcut[] {
  const overrides = prefs?.appOverrides ?? {};
  const links = prefs?.links ?? [];
  const order = prefs?.appOrder ?? [];

  const ctrItems: ResolvedShortcut[] = [];
  for (const c of containers ?? []) {
    const autoUrl = webUiUrl(c, hostIp);
    const ov = overrides[c.name];
    const overrideUrl = safeHttpUrl(ov?.url);
    if (!autoUrl && !overrideUrl) continue;
    const url = overrideUrl || autoUrl || null;
    const name = ov?.name || c.name;
    const customIcon = safeImageUrl(ov?.icon) ?? '';
    const defaultIcon = safeImageUrl(c.icon);
    const icon = customIcon || defaultIcon || (overrideUrl ? faviconUrl(overrideUrl) : null);
    ctrItems.push({
      key: `ctr:${c.name}`,
      kind: 'container',
      id: c.name,
      name,
      defaultName: c.name,
      url,
      defaultUrl: autoUrl,
      icon,
      defaultIcon,
      customIcon,
      running: c.state === 'running',
      hidden: Boolean(ov?.hidden),
      customized: Boolean(ov?.name || ov?.url || ov?.icon || ov?.hidden),
    });
  }
  ctrItems.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));

  const linkItems: ResolvedShortcut[] = links.map((l) => {
    const safeUrl = safeHttpUrl(l.url);
    const safeIcon = safeImageUrl(l.icon);
    return {
      key: `link:${l.id}`,
      kind: 'link',
      id: l.id,
      name: l.name,
      defaultName: l.name,
      url: safeUrl,
      defaultUrl: null,
      icon: safeIcon || (safeUrl ? faviconUrl(safeUrl) : null),
      defaultIcon: null,
      customIcon: safeIcon ?? '',
      running: true,
      hidden: false,
      customized: false,
    };
  });

  const combined = [...ctrItems, ...linkItems];
  if (!order.length) return combined;

  const rank = new Map(order.map((k, i) => [k, i]));
  return combined.sort((a, b) => {
    const ra = rank.get(a.key);
    const rb = rank.get(b.key);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

function Tile({
  item,
  onEdit,
}: {
  item: ResolvedShortcut;
  onEdit: (item: ResolvedShortcut) => void;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [item.icon]);

  const safeHref = safeHttpUrl(item.url);
  const href = safeHref && (item.kind === 'link' || item.running) ? safeHref : null;
  const iconSrc = safeImageUrl(item.icon);
  const sub = item.running ? (safeHref ? hostOf(safeHref) : 'No URL') : 'Stopped';
  const fallback = item.kind === 'container' ? initials(item.name) : <Globe className="size-5" />;

  const inner = (
    <>
      <span
        className="relative grid size-10 flex-none place-items-center overflow-hidden rounded-xl border border-line bg-surface-2 text-[13px] font-semibold text-accent"
        aria-hidden
      >
        {iconSrc && !broken ? (
          <img
            src={iconSrc}
            alt=""
            className="size-7 object-contain"
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        ) : (
          fallback
        )}
        <span
          className={cn(
            'absolute bottom-0.5 right-0.5 size-2 rounded-full ring-2 ring-raised',
            item.running ? 'bg-ok' : 'bg-subtle',
          )}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{item.name}</span>
        <span className="block truncate text-[11px] text-subtle">{sub}</span>
      </span>
      {href && (
        <ExternalLink
          className="size-3.5 flex-none text-subtle opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100"
          aria-hidden
        />
      )}
    </>
  );

  return (
    <div
      className={cn(
        'group glass relative flex items-center !rounded-2xl transition',
        href ? 'card-hover' : 'border-dashed',
      )}
    >
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl p-3 pr-9"
        >
          {inner}
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3 p-3 pr-9">{inner}</div>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onEdit(item);
        }}
        aria-label={`Edit ${item.name}`}
        title={`Edit ${item.name}`}
        className="absolute right-2 top-2 grid size-7 place-items-center rounded-lg border border-transparent bg-raised/85 text-subtle opacity-0 [backdrop-filter:blur(calc(var(--blur)*0.35))] transition hover:border-line-strong hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <Pencil className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

export const AppsSection = memo(function AppsSection({
  containers,
  prefs,
  loading,
  onEditLinks,
  onEditTile,
}: {
  containers?: Container[];
  prefs?: UserPrefs;
  loading: boolean;
  onEditLinks: () => void;
  onEditTile: (item: ResolvedShortcut) => void;
}) {
  const hostIp = useHostIp();
  const all = useMemo(() => buildShortcuts(containers, prefs, hostIp), [containers, prefs, hostIp]);
  const visible = useMemo(() => all.filter((x) => !x.hidden), [all]);
  const hiddenCount = all.length - visible.length;
  const count = visible.length;

  return (
    <section aria-labelledby="sec-apps">
      <div className="section-head">
        <h2 id="sec-apps">Apps</h2>
        <span className="section-meta">
          {loading
            ? '…'
            : `${count} ${count === 1 ? 'shortcut' : 'shortcuts'}${
                hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ''
              }`}
        </span>
        <button
          type="button"
          onClick={onEditLinks}
          className="order-3 inline-flex items-center gap-1 whitespace-nowrap text-[13px] text-subtle hover:text-accent"
        >
          <Pencil className="size-3.5" aria-hidden />
          Edit links
        </button>
      </div>
      {loading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-16 !rounded-2xl" />
          ))}
        </div>
      ) : count === 0 ? (
        <div className="glass flex flex-col items-start gap-3 !rounded-2xl p-4 sm:flex-row sm:items-center">
          <AppWindow className="size-5 flex-none text-accent" aria-hidden />
          <p className="flex-1 text-sm text-muted">
            {hiddenCount > 0
              ? `All ${hiddenCount} container shortcuts are currently hidden. Open Edit links to unhide them or add custom links.`
              : 'Containers with a WebUI show up here automatically. Edit any shortcut or add your own links — router, Home Assistant, the unRAID web UI…'}
          </p>
          <Button size="sm" icon={<Plus />} onClick={onEditLinks}>
            {hiddenCount > 0 ? 'Manage shortcuts' : 'Add a link'}
          </Button>
        </div>
      ) : (
        <ul className="stagger grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6">
          {visible.map((item) => (
            <li key={item.key}>
              <Tile item={item} onEdit={onEditTile} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
});

export function ShortcutEditDialog({
  item,
  prefs,
  onClose,
  onSaved,
}: {
  item: ResolvedShortcut | null;
  prefs?: UserPrefs;
  onClose: () => void;
  onSaved: (p: UserPrefs) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [icon, setIcon] = useState('');
  const [hidden, setHidden] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewBroken, setPreviewBroken] = useState(false);

  const prevItemKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = item?.key ?? null;
    if (!item) {
      prevItemKeyRef.current = null;
      return;
    }
    if (prevItemKeyRef.current === key) return;
    prevItemKeyRef.current = key;
    setName(item.name);
    setUrl(item.url ?? '');
    setIcon(item.customIcon);
    setHidden(item.hidden);
    setErr('');
    setPreviewBroken(false);
  }, [item]);

  useEffect(() => {
    setPreviewBroken(false);
  }, [icon]);

  const normalizedPreviewUrl = url.trim() ? normalizeUrl(url) : '';
  const previewIcon =
    (icon.trim() ? normalizeIconUrl(icon) : '') ||
    safeImageUrl(item?.defaultIcon) ||
    (normalizedPreviewUrl ? faviconUrl(normalizedPreviewUrl) : null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!item) return;
    setErr('');
    const cleanName = name.trim();
    const cleanUrl = normalizeUrl(url);
    const cleanIcon = icon.trim() ? normalizeIconUrl(icon) : '';
    if (url.trim() && !cleanUrl) {
      setErr('Web address must be a valid http:// or https:// URL');
      return;
    }
    if (icon.trim() && !cleanIcon) {
      setErr('Icon URL must be a valid http://, https://, or relative image path');
      return;
    }

    if (item.kind === 'link') {
      if (!cleanName || !cleanUrl) {
        setErr('Enter both a name and an address');
        return;
      }
      const nextLinks = (prefs?.links ?? []).map((l) =>
        l.id === item.id
          ? { id: l.id, name: cleanName, url: cleanUrl, ...(cleanIcon ? { icon: cleanIcon } : {}) }
          : l,
      );
      setBusy(true);
      try {
        onSaved(await api.setPrefs({ links: nextLinks }));
        toast.success('Shortcut saved');
        onClose();
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!cleanUrl && !item.defaultUrl) {
      setErr('Enter an address for this container shortcut');
      return;
    }
    const nextOverrides: Record<string, AppShortcutOverride> = { ...(prefs?.appOverrides ?? {}) };
    const ov: AppShortcutOverride = {};
    if (cleanName && cleanName !== item.defaultName) ov.name = cleanName;
    if (cleanUrl && cleanUrl !== item.defaultUrl) ov.url = cleanUrl;
    if (cleanIcon) ov.icon = cleanIcon;
    if (hidden) ov.hidden = true;
    if (Object.keys(ov).length) nextOverrides[item.id] = ov;
    else delete nextOverrides[item.id];

    setBusy(true);
    try {
      onSaved(await api.setPrefs({ appOverrides: nextOverrides }));
      toast.success('Shortcut updated');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const resetContainer = async () => {
    if (!item || item.kind !== 'container') return;
    const nextOverrides: Record<string, AppShortcutOverride> = { ...(prefs?.appOverrides ?? {}) };
    delete nextOverrides[item.id];
    setBusy(true);
    try {
      onSaved(await api.setPrefs({ appOverrides: nextOverrides }));
      toast.success('Reset to container defaults');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deleteLink = async () => {
    if (!item || item.kind !== 'link') return;
    const nextLinks = (prefs?.links ?? []).filter((l) => l.id !== item.id);
    const nextOrder = (prefs?.appOrder ?? []).filter((k) => k !== item.key);
    setBusy(true);
    try {
      onSaved(await api.setPrefs({ links: nextLinks, appOrder: nextOrder }));
      toast.success('Link removed');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(item)}
      onClose={onClose}
      icon={<Pencil />}
      title={item ? `Edit ${item.name}` : 'Edit shortcut'}
      description={
        item?.kind === 'container'
          ? `Customize how the “${item.defaultName}” container shortcut appears on your dashboard.`
          : 'Update this custom dashboard link.'
      }
      footer={
        item && (
          <>
            {item.kind === 'container' && item.customized && (
              <Button
                variant="ghost"
                icon={<RotateCcw />}
                className="sm:mr-auto"
                disabled={busy}
                onClick={() => void resetContainer()}
              >
                Reset to default
              </Button>
            )}
            {item.kind === 'link' && (
              <Button
                variant="danger"
                icon={<Trash2 />}
                className="sm:mr-auto"
                disabled={busy}
                onClick={() => void deleteLink()}
              >
                Delete
              </Button>
            )}
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" form="shortcut-edit-form" loading={busy}>
              Save shortcut
            </Button>
          </>
        )
      }
    >
      {item && (
        <form id="shortcut-edit-form" onSubmit={save} noValidate className="space-y-4">
          {err && (
            <p
              role="alert"
              className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
            >
              {err}
            </p>
          )}

          <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface-2 p-3">
            <span
              className="relative grid size-10 flex-none place-items-center overflow-hidden rounded-xl border border-line bg-raised text-[13px] font-semibold text-accent"
              aria-hidden
            >
              {previewIcon && !previewBroken ? (
                <img
                  src={previewIcon}
                  alt=""
                  className="size-7 object-contain"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={() => setPreviewBroken(true)}
                />
              ) : item.kind === 'container' ? (
                initials(name || item.defaultName)
              ) : (
                <Globe className="size-5" />
              )}
              <span
                className={cn(
                  'absolute bottom-0.5 right-0.5 size-2 rounded-full ring-2 ring-raised',
                  item.running ? 'bg-ok' : 'bg-subtle',
                )}
              />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{name.trim() || item.defaultName}</p>
              <p className="truncate text-xs text-subtle">
                {url.trim()
                  ? hostOf(normalizeUrl(url))
                  : item.defaultUrl
                    ? hostOf(item.defaultUrl)
                    : 'No address'}
              </p>
            </div>
            <Badge tone={item.kind === 'container' ? 'accent' : 'muted'}>
              {item.kind === 'container' ? (
                <>
                  <ContainerIcon />
                  Docker
                </>
              ) : (
                <>
                  <Link2 />
                  Custom
                </>
              )}
            </Badge>
          </div>

          <Field
            label="Display name"
            hint={
              item.kind === 'container'
                ? `Container name: ${item.defaultName}. Leave blank to use the container name.`
                : undefined
            }
          >
            <input
              className="input"
              maxLength={40}
              placeholder={item.defaultName}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <Field
            label="Web address (URL)"
            hint={
              item.kind === 'container' && item.defaultUrl
                ? `Auto-detected: ${item.defaultUrl}. Leave blank to use auto-detected URL.`
                : 'Include http:// or https:// (defaults to http://).'
            }
          >
            <input
              className="input font-mono text-[13px]"
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={item.defaultUrl ?? 'https://app.example.com'}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onBlur={(e) => {
                if (e.target.value.trim()) setUrl(normalizeUrl(e.target.value));
              }}
            />
          </Field>

          <Field
            label="Icon URL"
            optional
            hint="Direct link to a PNG, SVG, or ICO image. Leave blank for the default icon."
          >
            <input
              className="input font-mono text-[13px]"
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={item.defaultIcon ?? 'https://example.com/icon.png'}
              value={icon}
              onChange={(e) => setIcon(e.target.value)}
              onBlur={(e) => {
                if (e.target.value.trim()) setIcon(normalizeUrl(e.target.value));
              }}
            />
          </Field>

          {item.kind === 'container' && (
            <div className="rounded-2xl border border-line bg-surface-2 p-3.5">
              <Switch
                checked={!hidden}
                onChange={(v) => setHidden(!v)}
                label="Show on dashboard"
                description="Turn off to hide this container from the Apps launcher without affecting the container."
              />
            </div>
          )}
        </form>
      )}
    </Modal>
  );
}

export function CustomizeDialog({
  open,
  onClose,
  prefs,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  prefs?: UserPrefs;
  onSaved: (p: UserPrefs) => void;
}) {
  const toast = useToast();
  const [order, setOrder] = useState<DashboardSectionId[]>(DEFAULT_ORDER);
  const [hidden, setHidden] = useState<Set<DashboardSectionId>>(new Set());
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState<DashboardSectionId | null>(null);
  const listRef = useRef<HTMLOListElement>(null);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setOrder(prefs?.dashboard.order ?? DEFAULT_ORDER);
    setHidden(new Set(prefs?.dashboard.hidden ?? []));
  }, [open, prefs]);

  const move = (id: DashboardSectionId, delta: number) =>
    setOrder((prev) => {
      const idx = prev.indexOf(id);
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });

  const save = async () => {
    setBusy(true);
    try {
      const next = await api.setPrefs({ dashboard: { order, hidden: [...hidden] } });
      onSaved(next);
      toast.success('Dashboard updated', 'Saved to your account — it follows you to every device.');
      onClose();
    } catch (e) {
      toast.error('Couldn’t save layout', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<SlidersHorizontal />}
      title="Customize dashboard"
      description="Choose what to show and in which order. Drag, or use the arrows."
      footer={
        <>
          <Button
            variant="ghost"
            icon={<RotateCcw />}
            className="sm:mr-auto"
            onClick={() => {
              setOrder(DEFAULT_ORDER);
              setHidden(new Set());
            }}
          >
            Reset
          </Button>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            Save layout
          </Button>
        </>
      }
    >
      <ol ref={listRef} className="space-y-2" aria-label="Dashboard sections">
        {order.map((id, i) => (
          <li
            key={id}
            draggable
            onDragStart={(e) => {
              setDragging(id);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', id);
            }}
            onDragEnd={() => setDragging(null)}
            onDragOver={(e) => {
              if (!dragging || dragging === id) return;
              e.preventDefault();
              setOrder((prev) => {
                const next = prev.filter((x) => x !== dragging);
                const offset = prev.indexOf(dragging) < prev.indexOf(id) ? 1 : 0;
                next.splice(next.indexOf(id) + offset, 0, dragging);
                return next;
              });
            }}
            className={cn(
              'flex items-center gap-2 rounded-2xl border bg-surface-2 p-2.5 pl-1.5 transition',
              dragging === id ? 'border-accent opacity-60' : 'border-line',
              hidden.has(id) && 'opacity-60',
            )}
          >
            <GripVertical className="size-4 flex-none cursor-grab text-subtle" aria-hidden />
            <div className="min-w-0 flex-1">
              <Switch
                checked={!hidden.has(id)}
                onChange={(v) =>
                  setHidden((prev) => {
                    const next = new Set(prev);
                    if (v) next.delete(id);
                    else next.add(id);
                    return next;
                  })
                }
                label={SECTION_LABELS[id].name}
                description={SECTION_LABELS[id].desc}
              />
            </div>
            <div className="flex flex-none flex-col">
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon={<ChevronUp />}
                disabled={i === 0}
                className="!h-7"
                onClick={() => move(id, -1)}
              >
                Move {SECTION_LABELS[id].name} up
              </Button>
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon={<ChevronDown />}
                disabled={i === order.length - 1}
                className="!h-7"
                onClick={() => move(id, 1)}
              >
                Move {SECTION_LABELS[id].name} down
              </Button>
            </div>
          </li>
        ))}
      </ol>
    </Modal>
  );
}

interface DraftRow {
  key: string;
  kind: 'container' | 'link';
  id: string;
  name: string;
  defaultName: string;
  url: string;
  defaultUrl: string | null;
  icon: string;
  running: boolean;
  hidden: boolean;
  showIconField: boolean;
}

export function LinksDialog({
  open,
  onClose,
  containers,
  prefs,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  containers?: Container[];
  prefs?: UserPrefs;
  onSaved: (p: UserPrefs) => void;
}) {
  const toast = useToast();
  const hostIp = useHostIp();
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [dragging, setDragging] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const initial = buildShortcuts(containers, prefs, hostIp).map(
      (s): DraftRow => ({
        key: s.key,
        kind: s.kind,
        id: s.id,
        name: s.name,
        defaultName: s.defaultName,
        url: s.url ?? '',
        defaultUrl: s.defaultUrl,
        icon: s.customIcon,
        running: s.running,
        hidden: s.hidden,
        showIconField: Boolean(s.customIcon),
      }),
    );
    setRows(initial);
    setErr('');
  }, [open, containers, prefs, hostIp]);

  const unpinnedContainers = useMemo(() => {
    const present = new Set(rows.filter((r) => r.kind === 'container').map((r) => r.id));
    return (containers ?? [])
      .filter((c) => !present.has(c.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [containers, rows]);

  const patchRow = (key: string, patch: Partial<DraftRow>) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const moveRow = (idx: number, delta: number) =>
    setRows((list) => {
      const to = idx + delta;
      if (to < 0 || to >= list.length) return list;
      const next = [...list];
      [next[idx], next[to]] = [next[to], next[idx]];
      return next;
    });

  const addLink = () => {
    const id = Math.random().toString(36).slice(2, 10);
    setRows((list) => [
      ...list,
      {
        key: `link:${id}`,
        kind: 'link',
        id,
        name: '',
        defaultName: '',
        url: '',
        defaultUrl: null,
        icon: '',
        running: true,
        hidden: false,
        showIconField: false,
      },
    ]);
    requestAnimationFrame(() =>
      document.querySelector<HTMLInputElement>('#links-form li:last-child input')?.focus(),
    );
  };

  const pinContainer = (ctrName: string) => {
    if (!ctrName) return;
    const c = (containers ?? []).find((x) => x.name === ctrName);
    if (!c) return;
    const autoUrl = webUiUrl(c, hostIp);
    const firstPort = c.portMap.find((pt) => pt.type !== 'udp') ?? c.portMap[0];
    const suggestedUrl = autoUrl ?? (firstPort ? portUrl(firstPort, hostIp, c) : '');
    setRows((list) => [
      ...list,
      {
        key: `ctr:${c.name}`,
        kind: 'container',
        id: c.name,
        name: c.name,
        defaultName: c.name,
        url: suggestedUrl,
        defaultUrl: autoUrl,
        icon: '',
        running: c.state === 'running',
        hidden: false,
        showIconField: false,
      },
    ]);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLInputElement>('#links-form li:last-child input:nth-of-type(2)')
        ?.focus(),
    );
  };

  const resetContainerRow = (r: DraftRow) => {
    if (!r.defaultUrl) {
      setRows((list) => list.filter((x) => x.key !== r.key));
      return;
    }
    patchRow(r.key, {
      name: r.defaultName,
      url: r.defaultUrl,
      icon: '',
      hidden: false,
      showIconField: false,
    });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');

    const links: CustomLink[] = [];
    const appOverrides: Record<string, AppShortcutOverride> = {};
    const appOrder: string[] = [];

    for (const r of rows) {
      if (r.kind === 'link') {
        const name = r.name.trim();
        const url = normalizeUrl(r.url);
        const icon = r.icon.trim() ? normalizeIconUrl(r.icon) : '';
        if (!name && !r.url.trim()) continue;
        if (r.url.trim() && !url) {
          setErr(`“${name || 'Custom link'}”: enter a valid http:// or https:// address`);
          return;
        }
        if (r.icon.trim() && !icon) {
          setErr(`“${name || 'Custom link'}”: enter a valid icon URL`);
          return;
        }
        if (!name || !url) {
          setErr('Every custom link needs a name and an address');
          return;
        }
        links.push({ id: r.id, name, url, ...(icon ? { icon } : {}) });
        appOrder.push(r.key);
      } else {
        const name = r.name.trim();
        const url = normalizeUrl(r.url);
        const icon = r.icon.trim() ? normalizeIconUrl(r.icon) : '';
        if (r.url.trim() && !url) {
          setErr(`“${name || r.defaultName}”: enter a valid http:// or https:// address`);
          return;
        }
        if (r.icon.trim() && !icon) {
          setErr(`“${name || r.defaultName}”: enter a valid icon URL`);
          return;
        }
        if (!url && !r.defaultUrl) {
          if (!r.hidden) {
            setErr(`“${name || r.defaultName}”: enter a web address to pin this container`);
            return;
          }
          continue;
        }
        const ov: AppShortcutOverride = {};
        if (name && name !== r.defaultName) ov.name = name;
        if (url && url !== r.defaultUrl) ov.url = url;
        if (icon) ov.icon = icon;
        if (r.hidden) ov.hidden = true;
        if (Object.keys(ov).length) appOverrides[r.id] = ov;
        appOrder.push(r.key);
      }
    }

    setBusy(true);
    try {
      onSaved(await api.setPrefs({ links, appOverrides, appOrder }));
      toast.success('Links saved');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  let customLinkCounter = 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Link2 />}
      title="Edit app shortcuts"
      description="Edit names, addresses, icons, visibility and order for every Docker app and custom link on your dashboard."
      footer={
        <>
          <div className="flex flex-wrap items-center gap-2 sm:mr-auto">
            <Button
              icon={<Plus />}
              onClick={addLink}
              disabled={rows.filter((r) => r.kind === 'link').length >= 48}
            >
              Add link
            </Button>
            {unpinnedContainers.length > 0 && (
              <select
                id="pin-container-select"
                name="pinContainer"
                aria-label="Pin another container"
                className="input !h-10 !w-auto max-w-[13rem] text-xs"
                value=""
                onChange={(e) => pinContainer(e.target.value)}
              >
                <option value="">+ Pin container…</option>
                {unpinnedContainers.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="links-form" loading={busy}>
            Save links
          </Button>
        </>
      }
    >
      <form id="links-form" onSubmit={save} noValidate className="space-y-3">
        {err && (
          <p
            role="alert"
            className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
          >
            {err}
          </p>
        )}
        {rows.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
            No shortcuts yet. Add your router, Home Assistant, Pi-hole, the unRAID web UI — or pin
            any Docker container.
          </p>
        ) : (
          <ol className="space-y-2" aria-label="App shortcuts">
            {rows.map((r, i) => {
              const linkIdx = r.kind === 'link' ? ++customLinkCounter : 0;
              const isModifiedCtr =
                r.kind === 'container' &&
                ((r.name.trim() && r.name.trim() !== r.defaultName) ||
                  (r.url.trim() && r.url.trim() !== (r.defaultUrl ?? '')) ||
                  Boolean(r.icon.trim()) ||
                  r.hidden ||
                  !r.defaultUrl);

              return (
                <li
                  key={r.key}
                  draggable
                  onDragStart={(e) => {
                    setDragging(r.key);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', r.key);
                  }}
                  onDragEnd={() => setDragging(null)}
                  onDragOver={(e) => {
                    if (!dragging || dragging === r.key) return;
                    e.preventDefault();
                    setRows((list) => {
                      const from = list.findIndex((x) => x.key === dragging);
                      const to = list.findIndex((x) => x.key === r.key);
                      if (from < 0 || to < 0 || from === to) return list;
                      const next = [...list];
                      const [moved] = next.splice(from, 1);
                      next.splice(to, 0, moved);
                      return next;
                    });
                  }}
                  className={cn(
                    'rounded-2xl border bg-surface-2 p-2.5 transition',
                    dragging === r.key ? 'border-accent opacity-60' : 'border-line',
                    r.hidden && 'border-dashed',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                    <GripVertical
                      className="hidden size-4 flex-none cursor-grab text-subtle sm:block"
                      aria-hidden
                    />
                    <span
                      className={cn(
                        'inline-flex h-6 flex-none items-center gap-1 rounded-full border px-2 text-[11px] font-medium',
                        r.kind === 'container'
                          ? 'border-accent/30 bg-accent/10 text-accent'
                          : 'border-line bg-raised text-muted',
                      )}
                      title={r.kind === 'container' ? `Docker container: ${r.defaultName}` : 'Custom link'}
                    >
                      {r.kind === 'container' ? (
                        <>
                          <span
                            className={cn(
                              'size-1.5 rounded-full',
                              r.running ? 'bg-ok' : 'bg-subtle',
                            )}
                          />
                          Docker
                        </>
                      ) : (
                        'Link'
                      )}
                    </span>
                    <input
                      id={`link-name-${r.key}`}
                      name={`name-${r.key}`}
                      className="input !h-9 min-w-[8rem] flex-[0.75]"
                      aria-label={
                        r.kind === 'link' ? `Link ${linkIdx} name` : `${r.defaultName} shortcut name`
                      }
                      placeholder={r.kind === 'container' ? r.defaultName : 'Name'}
                      value={r.name}
                      maxLength={40}
                      onChange={(e) => patchRow(r.key, { name: e.target.value })}
                    />
                    <input
                      id={`link-url-${r.key}`}
                      name={`url-${r.key}`}
                      className="input !h-9 min-w-[12rem] flex-[1.4] font-mono text-[13px]"
                      aria-label={
                        r.kind === 'link'
                          ? `Link ${linkIdx} address`
                          : `${r.defaultName} shortcut address`
                      }
                      placeholder={r.defaultUrl ?? 'https://192.168.1.1'}
                      type="url"
                      inputMode="url"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={r.url}
                      onChange={(e) => patchRow(r.key, { url: e.target.value })}
                      onBlur={(e) => {
                        const norm = normalizeUrl(e.target.value);
                        if (norm) patchRow(r.key, { url: norm });
                      }}
                    />
                    <div className="ml-auto flex flex-none items-center gap-0.5">
                      <Button
                        size="sm"
                        variant={r.showIconField || r.icon ? 'default' : 'ghost'}
                        iconOnly
                        icon={<FileImage />}
                        aria-expanded={r.showIconField}
                        title="Custom icon URL"
                        onClick={() => patchRow(r.key, { showIconField: !r.showIconField })}
                      >
                        Custom icon for {r.name || r.defaultName || 'link'}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon={<ChevronUp />}
                        disabled={i === 0}
                        onClick={() => moveRow(i, -1)}
                      >
                        Move {r.name || r.defaultName || `link ${linkIdx}`} up
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon={<ChevronDown />}
                        disabled={i === rows.length - 1}
                        onClick={() => moveRow(i, 1)}
                      >
                        Move {r.name || r.defaultName || `link ${linkIdx}`} down
                      </Button>
                      {r.kind === 'container' ? (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            iconOnly
                            icon={r.hidden ? <EyeOff /> : <Eye />}
                            title={r.hidden ? 'Show on dashboard' : 'Hide from dashboard'}
                            onClick={() => patchRow(r.key, { hidden: !r.hidden })}
                          >
                            {r.hidden ? `Show ${r.defaultName}` : `Hide ${r.defaultName}`}
                          </Button>
                          {isModifiedCtr && (
                            <Button
                              size="sm"
                              variant="ghost"
                              iconOnly
                              icon={<RotateCcw />}
                              title={
                                r.defaultUrl ? 'Reset to container default' : 'Remove pinned container'
                              }
                              onClick={() => resetContainerRow(r)}
                            >
                              Reset {r.defaultName}
                            </Button>
                          )}
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          iconOnly
                          icon={<Trash2 />}
                          onClick={() => setRows((x) => x.filter((it) => it.key !== r.key))}
                        >
                          Remove {r.name || 'link'}
                        </Button>
                      )}
                    </div>
                  </div>
                  {r.showIconField && (
                    <div className="mt-2 flex items-center gap-2 sm:pl-6">
                      <label htmlFor={`link-icon-${r.key}`} className="text-[11px] font-medium text-subtle">
                        Icon URL
                      </label>
                      <input
                        id={`link-icon-${r.key}`}
                        name={`icon-${r.key}`}
                        className="input !h-8 flex-1 font-mono text-xs"
                        aria-label={`${r.name || r.defaultName || `Link ${linkIdx}`} icon URL`}
                        placeholder="https://example.com/icon.png (leave blank for default)"
                        type="url"
                        inputMode="url"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={r.icon}
                        onChange={(e) => patchRow(r.key, { icon: e.target.value })}
                        onBlur={(e) => {
                          const norm = normalizeIconUrl(e.target.value);
                          if (norm) patchRow(r.key, { icon: norm });
                        }}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </form>
    </Modal>
  );
}

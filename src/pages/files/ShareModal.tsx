import { useEffect, useRef, useState } from 'react';
import { api, type FileEntry, type ShareLink } from '@/api';
import { copyText } from '@/lib/clipboard';
import { store } from '@/lib/storage';
import { ago, bytes, cn, dateTime } from '@/lib/format';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import {
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  File as FileIcon,
  Folder,
  Link2,
  Lock,
  Share2,
  Trash2,
} from '@/components/icons';
import { join } from './shared';

const BASE_URL_KEY = 'halo.share.baseUrl';

function shareUrl(id: string, customBase?: string): string {
  const raw = customBase !== undefined ? customBase : store.get(BASE_URL_KEY, '');
  let base = window.location.origin;
  const candidate = (typeof raw === 'string' ? raw : '').trim().replace(/\/+$/, '');
  if (candidate) {
    try {
      const u = new URL(candidate);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        base = u.origin + u.pathname.replace(/\/+$/, '');
      }
    } catch {
      // Fall back to window.location.origin
    }
  }
  return `${base}/s/${encodeURIComponent(id)}`;
}

const EXPIRY_PRESETS = [
  { label: '1 hour', hours: 1 },
  { label: '24 hours', hours: 24 },
  { label: '7 days', hours: 24 * 7 },
  { label: '30 days', hours: 24 * 30 },
  { label: 'Never', hours: 0 },
];

export function CreateShareModal({
  open,
  rootId,
  folderPath,
  item,
  existingShares,
  onClose,
  onChanged,
}: {
  open: boolean;
  rootId: string;
  folderPath: string;
  item: FileEntry | null;
  existingShares: ShareLink[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const [hours, setHours] = useState<number>(24 * 7);
  const [maxDownloads, setMaxDownloads] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [note, setNote] = useState('');
  const [baseUrl, setBaseUrl] = useState(() => store.get(BASE_URL_KEY, ''));
  const [created, setCreated] = useState<ShareLink | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const urlInputRef = useRef<HTMLInputElement>(null);

  const relPath = item ? join(folderPath, item.name) : '';
  const matching = existingShares.filter(
    (s) => s.root === rootId && s.path === relPath && s.active,
  );

  useEffect(() => {
    if (!open) return;
    setCreated(null);
    setErr('');
    setPassword('');
    setMaxDownloads('');
    setNote('');
    setHours(24 * 7);
    setShowPw(false);
  }, [open, item?.name]);

  const copyLink = async (id: string, silentFail = false) => {
    const url = shareUrl(id, baseUrl);
    const ok = await copyText(url);
    if (ok) {
      setCopiedId(id);
      toast.success('Link copied', url);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
    } else if (!silentFail) {
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
      toast.error(
        'Couldn’t copy automatically',
        'The link is selected — press Ctrl+C to copy it.',
      );
    }
    return ok;
  };

  const create = async () => {
    if (!item) return;
    setBusy(true);
    setErr('');
    try {
      const sh = await api.fileCreateShare({
        root: rootId,
        path: relPath,
        expiresInHours: hours > 0 ? hours : undefined,
        maxDownloads: maxDownloads.trim() ? Number(maxDownloads) : undefined,
        password: password || undefined,
        note: note.trim() || undefined,
      });
      setCreated(sh);
      await onChanged();
      const copied = await copyLink(sh.id, true);
      if (!copied) toast.success('Download link ready', 'Click Copy to copy the link.');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    try {
      await toast.promise(api.fileDeleteShare(id), {
        loading: 'Revoking link…',
        success: 'Share link revoked',
        error: 'Revoke failed',
      });
      if (created?.id === id) setCreated(null);
      await onChanged();
    } catch {
      // Toast displayed
    }
  };

  return (
    <Modal
      open={open && Boolean(item)}
      onClose={onClose}
      size="lg"
      icon={<Share2 />}
      title={item ? `Share “${item.name}”` : 'Share download link'}
      description={
        item?.type === 'dir'
          ? 'Anyone with this link can browse files in this folder or download the whole folder as a .zip — no Halo sign-in needed.'
          : 'Anyone with this link can download this file directly — no Halo sign-in needed.'
      }
      footer={
        <>
          <Button onClick={onClose}>Done</Button>
          {!created && (
            <Button
              type="submit"
              form="create-share-form"
              variant="primary"
              icon={<Link2 />}
              loading={busy}
            >
              Create download link
            </Button>
          )}
        </>
      }
    >
      {item && (
        <div className="space-y-5">
          {err && (
            <p
              className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger"
              role="alert"
            >
              {err}
            </p>
          )}

          {created && (
            <div className="space-y-3 rounded-xl border border-ok/40 bg-ok/5 p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-ok">Download link ready</p>
                <div className="flex items-center gap-1.5">
                  {created.hasPassword && (
                    <Badge tone="info" icon={<Lock />}>
                      Password protected
                    </Badge>
                  )}
                  {created.expiresAt && <Badge>Expires {ago(created.expiresAt)}</Badge>}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={urlInputRef}
                  id="created-share-url"
                  name="shareUrl"
                  readOnly
                  className="input flex-1 font-mono text-xs"
                  value={shareUrl(created.id, baseUrl)}
                  onClick={(e) => e.currentTarget.select()}
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label="Share URL"
                />
                <Button
                  variant="primary"
                  size="sm"
                  icon={copiedId === created.id ? <Check /> : <Copy />}
                  onClick={() => void copyLink(created.id)}
                >
                  {copiedId === created.id ? 'Copied' : 'Copy'}
                </Button>
                <a
                  className="btn btn-sm"
                  href={shareUrl(created.id, baseUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink className="size-3.5" aria-hidden />
                  Open
                </a>
              </div>
            </div>
          )}

          {matching.length > 0 && !created && (
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-subtle">
                Existing active links ({matching.length})
              </p>
              <ul className="space-y-2">
                {matching.map((s) => (
                  <li
                    key={s.id}
                    className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface-2 px-3 py-2 text-xs"
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-muted">
                      {shareUrl(s.id, baseUrl)}
                    </span>
                    {s.hasPassword && (
                      <Lock role="img" className="size-3.5 text-info" aria-label="Password protected" />
                    )}
                    <span className="tabular text-subtle">
                      {s.downloads}
                      {s.maxDownloads ? `/${s.maxDownloads}` : ''} dl
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={copiedId === s.id ? <Check /> : <Copy />}
                      onClick={() => void copyLink(s.id)}
                    >
                      Copy<span className="sr-only"> share link {s.id.slice(0, 6)}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={<Trash2 />}
                      onClick={() => void revoke(s.id)}
                    >
                      Revoke share link {s.id.slice(0, 6)}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!created && (
            <form
              id="create-share-form"
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void create();
              }}
            >
              <div>
                <p className="field-label">Expires after</p>
                <div className="flex flex-wrap gap-1.5">
                  {EXPIRY_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setHours(p.hours)}
                      aria-pressed={hours === p.hours}
                      className={cn('btn btn-sm', hours === p.hours ? 'btn-primary' : '')}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Field
                  label="Password"
                  optional
                  hint="Require a password before viewing or downloading."
                >
                  <div className="relative">
                    <input
                      className="input pr-9 text-xs"
                      type={showPw ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Leave empty for open link"
                      autoComplete="section-share new-password"
                    />
                    <button
                      type="button"
                      className="absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-subtle hover:text-ink"
                      onClick={() => setShowPw((v) => !v)}
                      aria-pressed={showPw}
                      aria-label="Show password"
                    >
                      {showPw ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </button>
                  </div>
                </Field>

                <Field
                  label="Max downloads"
                  optional
                  hint="Automatically disables link after N downloads."
                >
                  <input
                    className="input font-mono text-xs"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={100_000}
                    value={maxDownloads}
                    onChange={(e) => setMaxDownloads(e.target.value)}
                    placeholder="Unlimited"
                  />
                </Field>
              </div>

              <Field
                label="Message to recipient"
                optional
                hint="Shown on the public download page."
              >
                <input
                  className="input text-xs"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="e.g. Here are the photos from the trip"
                  maxLength={300}
                />
              </Field>
            </form>
          )}

          <Field
            label="Public base URL"
            optional
            hint={`Defaults to ${window.location.origin}. Set your reverse-proxy or Tailscale domain here if sharing outside your LAN.`}
          >
            <input
              className="input font-mono text-xs"
              type="url"
              inputMode="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                store.set(BASE_URL_KEY, e.target.value);
              }}
              placeholder={window.location.origin}
            />
          </Field>
        </div>
      )}
    </Modal>
  );
}

export function SharesManagerModal({
  open,
  shares,
  onClose,
  onChanged,
}: {
  open: boolean;
  shares: ShareLink[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const baseUrl = store.get(BASE_URL_KEY, '');

  const copyLink = async (id: string) => {
    const url = shareUrl(id, baseUrl);
    const ok = await copyText(url);
    if (ok) {
      setCopiedId(id);
      toast.success('Link copied', url);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
    } else {
      toast.error('Couldn’t copy to clipboard', url);
    }
  };

  const revoke = async (s: ShareLink) => {
    try {
      await toast.promise(api.fileDeleteShare(s.id), {
        loading: 'Revoking…',
        success: `Revoked link for ${s.name}`,
        error: 'Revoke failed',
      });
      await onChanged();
    } catch {
      // Toast displayed
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<Share2 />}
      title="Shared download links"
      description="Manage public links created for folders and files on your server."
      footer={<Button onClick={onClose}>Close</Button>}
    >
      {shares.length === 0 ? (
        <p className="py-8 text-center text-sm text-subtle">
          No share links yet. Check any folder or file and click <strong>Share link</strong>.
        </p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface-2/40">
          {shares.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span
                className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent"
                aria-hidden
              >
                {s.type === 'dir' ? <Folder className="size-4" /> : <FileIcon className="size-4" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="truncate text-sm font-medium">{s.name}</p>
                  {s.active ? (
                    <Badge tone="ok">Active</Badge>
                  ) : s.expired ? (
                    <Badge tone="warn">Expired</Badge>
                  ) : (
                    <Badge tone="danger">Limit reached</Badge>
                  )}
                  {s.hasPassword && (
                    <Badge tone="info" icon={<Lock />}>
                      Password
                    </Badge>
                  )}
                </div>
                <p className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                  {s.root}/{s.path} · {s.downloads}
                  {s.maxDownloads ? `/${s.maxDownloads}` : ''} downloads
                  {s.size !== null ? ` · ${bytes(s.size)}` : ''}
                  {s.expiresAt ? ` · expires ${dateTime(s.expiresAt)}` : ' · never expires'}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {s.active && (
                  <>
                    <Button
                      size="sm"
                      variant="default"
                      icon={copiedId === s.id ? <Check /> : <Copy />}
                      onClick={() => void copyLink(s.id)}
                    >
                      {copiedId === s.id ? 'Copied' : 'Copy'}
                      <span className="sr-only"> link for {s.name}</span>
                    </Button>
                    <a
                      className="btn btn-sm btn-ghost btn-icon"
                      href={shareUrl(s.id, baseUrl)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open public share page"
                    >
                      <ExternalLink className="size-3.5" aria-hidden />
                      <span className="sr-only">Open public share page for {s.name}</span>
                    </a>
                  </>
                )}
                <Button
                  size="sm"
                  variant="danger"
                  icon={<Trash2 />}
                  onClick={() => void revoke(s)}
                >
                  Revoke<span className="sr-only"> link for {s.name}</span>
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

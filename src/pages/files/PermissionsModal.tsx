import { useEffect, useState } from 'react';
import { api, type FileEntry, type OwnersList } from '@/api';
import { useResource } from '@/hooks/useResource';
import { cn } from '@/lib/format';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Field, Switch } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { Shield } from '@/components/icons';
import { join } from './shared';

export function octalToSymbolic(octal: string, isDir = false): string {
  const n = Number.parseInt(octal, 8);
  if (Number.isNaN(n)) return '---------';
  const bits = [
    n & 0o400 ? 'r' : '-',
    n & 0o200 ? 'w' : '-',
    n & 0o100 ? 'x' : '-',
    n & 0o040 ? 'r' : '-',
    n & 0o020 ? 'w' : '-',
    n & 0o010 ? 'x' : '-',
    n & 0o004 ? 'r' : '-',
    n & 0o002 ? 'w' : '-',
    n & 0o001 ? 'x' : '-',
  ].join('');
  return (isDir ? 'd' : '-') + bits;
}

const ROWS = [
  { label: 'Owner', shift: 6 },
  { label: 'Group', shift: 3 },
  { label: 'Others', shift: 0 },
] as const;

const BITS = [
  { label: 'Read', bit: 4 },
  { label: 'Write', bit: 2 },
  { label: 'Exec', bit: 1 },
] as const;

export function PermissionsModal({
  open,
  rootId,
  folderPath,
  items,
  onClose,
  onApplied,
}: {
  open: boolean;
  rootId: string;
  folderPath: string;
  items: FileEntry[];
  onClose: () => void;
  onApplied: () => Promise<void>;
}) {
  const toast = useToast();
  const owners = useResource<OwnersList>('file-owners', api.fileOwners, {
    enabled: open,
    interval: 0,
  });

  const first = items[0];
  const hasDirs = items.some((i) => i.type === 'dir');
  const onlyFiles = items.every((i) => i.type === 'file');

  const [changeOwner, setChangeOwner] = useState(true);
  const [changeMode, setChangeMode] = useState(true);
  const [uid, setUid] = useState('99');
  const [gid, setGid] = useState('100');
  const [customOwner, setCustomOwner] = useState(false);
  const [mode, setMode] = useState('0777');
  const [splitFileMode, setSplitFileMode] = useState(false);
  const [fileMode, setFileMode] = useState('0666');
  const [recursive, setRecursive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open || !items.length) return;
    const f = items[0];
    const m = (f.mode || (f.type === 'dir' ? '777' : '666')).padStart(4, '0');
    setMode(m);
    setFileMode('0666');
    setSplitFileMode(false);
    setUid(f.uid !== undefined ? String(f.uid) : '99');
    setGid(f.gid !== undefined ? String(f.gid) : '100');
    setCustomOwner(false);
    setChangeOwner(true);
    setChangeMode(true);
    setRecursive(false);
    setErr('');
  }, [open, items]);

  const modeInt = /^[0-7]{3,4}$/.test(mode) ? Number.parseInt(mode, 8) : 0;

  const toggleBit = (shift: number, bit: number) => {
    const mask = bit << shift;
    const next = (modeInt ^ mask) & 0o7777;
    setMode(next.toString(8).padStart(4, '0'));
    setChangeMode(true);
  };

  const applyPreset = (p: { uid?: number; gid?: number; dirMode?: string; fMode?: string }) => {
    if (p.uid !== undefined) {
      setUid(String(p.uid));
      setChangeOwner(true);
    }
    if (p.gid !== undefined) {
      setGid(String(p.gid));
      setChangeOwner(true);
    }
    if (p.dirMode) {
      setMode(onlyFiles && p.fMode ? p.fMode : p.dirMode);
      setChangeMode(true);
    }
    if (p.fMode && hasDirs) {
      setFileMode(p.fMode);
      setSplitFileMode(true);
    }
  };

  const submit = async () => {
    if (!changeOwner && !changeMode) {
      setErr('Enable at least Owner or Permissions to apply.');
      return;
    }
    if (changeMode && !/^[0-7]{3,4}$/.test(mode.trim())) {
      setErr('Permissions must be a 3- or 4-digit octal number (e.g. 0777 or 644).');
      return;
    }
    if (changeMode && recursive && splitFileMode && !/^[0-7]{3,4}$/.test(fileMode.trim())) {
      setErr('File permissions must be a 3- or 4-digit octal number (e.g. 0666).');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const payload = {
        root: rootId,
        paths: items.map((i) => join(folderPath, i.name)),
        ...(changeMode
          ? {
              mode: mode.trim(),
              ...(recursive && splitFileMode ? { fileMode: fileMode.trim() } : {}),
            }
          : {}),
        ...(changeOwner ? { uid: Number(uid), gid: Number(gid) } : {}),
        recursive: hasDirs && recursive,
      };
      const res = await toast.promise(api.fileSetPermissions(payload), {
        loading: 'Updating permissions…',
        success: (r) =>
          `Updated ${r.updated.toLocaleString()} ${r.updated === 1 ? 'item' : 'items'}`,
        error: 'Could not update permissions',
      });
      if (res) {
        onClose();
        await onApplied();
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const users = owners.data?.users ?? [
    { id: 99, name: 'nobody' },
    { id: 0, name: 'root' },
  ];
  const groups = owners.data?.groups ?? [
    { id: 100, name: 'users' },
    { id: 0, name: 'root' },
  ];
  const hasUidInList = users.some((u) => String(u.id) === uid);
  const hasGidInList = groups.some((g) => String(g.id) === gid);

  const title =
    items.length === 1
      ? `Owner & permissions — ${first?.name}`
      : `Owner & permissions (${items.length} items)`;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Shield />}
      title={title}
      description={
        items.length === 1 && first
          ? `Currently ${first.owner ?? first.uid ?? '?'}:${first.group ?? first.gid ?? '?'} · ${first.mode} (${octalToSymbolic(first.mode, first.type === 'dir')})`
          : `${items.filter((i) => i.type === 'dir').length} folders, ${items.filter((i) => i.type === 'file').length} files selected`
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            form="permissions-form"
            loading={busy}
            disabled={busy || (!changeOwner && !changeMode)}
          >
            Apply changes
          </Button>
        </>
      }
    >
      <form
        id="permissions-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
        className="space-y-5"
      >
        {err && (
          <p
            className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger"
            role="alert"
          >
            {err}
          </p>
        )}

        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-subtle">
            Quick presets
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Button
              size="sm"
              variant="default"
              onClick={() =>
                applyPreset({ uid: 99, gid: 100, dirMode: '0777', fMode: '0666' })
              }
            >
              unRAID Default (nobody:users · 777/666)
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => applyPreset({ dirMode: '0755', fMode: '0644' })}
            >
              Standard (755/644)
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => applyPreset({ dirMode: '0700', fMode: '0600' })}
            >
              Private (700/600)
            </Button>
            <Button size="sm" variant="ghost" onClick={() => applyPreset({ uid: 0, gid: 0 })}>
              Root (0:0)
            </Button>
          </div>
        </div>

        <div className="space-y-3 rounded-xl border border-line bg-surface-2/60 p-4">
          <div className="flex items-center justify-between gap-2">
            <Switch
              checked={changeOwner}
              onChange={setChangeOwner}
              label="Change owner & group"
            />
            {changeOwner && (
              <button
                type="button"
                aria-pressed={customOwner}
                className="min-h-6 rounded px-1.5 text-xs text-accent hover:underline"
                onClick={() => setCustomOwner((v) => !v)}
              >
                {customOwner ? 'Use list' : 'Custom UID/GID'}
              </button>
            )}
          </div>
          {changeOwner && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Owner (UID)">
                {customOwner || !hasUidInList ? (
                  <input
                    className="input font-mono text-xs"
                    type="number"
                    min={0}
                    value={uid}
                    onChange={(e) => setUid(e.target.value)}
                  />
                ) : (
                  <select
                    className="input font-mono text-xs"
                    value={uid}
                    onChange={(e) => setUid(e.target.value)}
                  >
                    {users.map((u) => (
                      <option key={u.id} value={String(u.id)}>
                        {u.name} ({u.id})
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label="Group (GID)">
                {customOwner || !hasGidInList ? (
                  <input
                    className="input font-mono text-xs"
                    type="number"
                    min={0}
                    value={gid}
                    onChange={(e) => setGid(e.target.value)}
                  />
                ) : (
                  <select
                    className="input font-mono text-xs"
                    value={gid}
                    onChange={(e) => setGid(e.target.value)}
                  >
                    {groups.map((g) => (
                      <option key={g.id} value={String(g.id)}>
                        {g.name} ({g.id})
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
          )}
        </div>

        <div className="space-y-3.5 rounded-xl border border-line bg-surface-2/60 p-4">
          <div className="flex items-center justify-between gap-2">
            <Switch
              checked={changeMode}
              onChange={setChangeMode}
              label="Change permissions (chmod)"
            />
            {changeMode && (
              <Badge className="font-mono text-xs">
                {octalToSymbolic(mode, hasDirs && !onlyFiles)}
              </Badge>
            )}
          </div>

          {changeMode && (
            <>
              <div
                className="overflow-x-auto rounded-xl border border-line bg-bg/50 p-3"
                tabIndex={0}
                role="region"
                aria-label="POSIX permission bits"
              >
                <table className="w-full text-xs">
                  <caption className="sr-only">POSIX permission bits</caption>
                  <thead>
                    <tr className="text-subtle">
                      <th scope="col" className="pb-2 text-left font-medium">
                        Scope
                      </th>
                      {BITS.map((b) => (
                        <th key={b.label} scope="col" className="pb-2 text-center font-medium">
                          {b.label} ({b.bit})
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {ROWS.map((row) => (
                      <tr key={row.label}>
                        <th scope="row" className="py-2 text-left font-medium text-ink">
                          {row.label}
                        </th>
                        {BITS.map((b) => {
                          const on = (modeInt & (b.bit << row.shift)) !== 0;
                          return (
                            <td key={b.label} className="py-2 text-center">
                              <button
                                type="button"
                                aria-pressed={on}
                                aria-label={`${row.label} ${b.label}`}
                                onClick={() => toggleBit(row.shift, b.bit)}
                                className={cn(
                                  'inline-flex h-7 w-14 items-center justify-center rounded-lg border text-xs font-medium transition',
                                  on
                                    ? 'border-accent/50 bg-accent/15 text-accent'
                                    : 'border-line bg-surface-2 text-subtle hover:border-line-strong hover:text-ink',
                                )}
                              >
                                {on ? 'On' : 'Off'}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  label={recursive && splitFileMode ? 'Folder mode (octal)' : 'Octal mode'}
                  hint="e.g. 0777, 0755, 0666, 0644"
                >
                  <input
                    className="input font-mono text-xs"
                    inputMode="numeric"
                    value={mode}
                    onChange={(e) => setMode(e.target.value.replace(/[^0-7]/g, '').slice(0, 4))}
                    maxLength={4}
                  />
                </Field>
                {hasDirs && recursive && splitFileMode && (
                  <Field
                    label="File mode (octal)"
                    hint="Applied to files inside folders (e.g. 0666 or 0644)"
                  >
                    <input
                      className="input font-mono text-xs"
                      inputMode="numeric"
                      value={fileMode}
                      onChange={(e) =>
                        setFileMode(e.target.value.replace(/[^0-7]/g, '').slice(0, 4))
                      }
                      maxLength={4}
                    />
                  </Field>
                )}
              </div>
            </>
          )}
        </div>

        {hasDirs && (
          <div className="space-y-3 rounded-xl border border-line bg-surface-2/60 p-4">
            <Switch
              checked={recursive}
              onChange={setRecursive}
              label="Apply recursively to subfolders & files"
              description="Walks everything inside selected folders (symlinks are safely skipped)."
            />
            {recursive && changeMode && (
              <Switch
                checked={splitFileMode}
                onChange={setSplitFileMode}
                label="Use separate mode for files vs folders"
                description="Recommended for media/appdata shares (e.g. 0777 on folders, 0666 on files so files aren’t marked executable)."
              />
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}

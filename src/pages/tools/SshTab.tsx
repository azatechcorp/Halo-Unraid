import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type SshConnectionTicket } from '@/api';
import { useResource } from '@/hooks/useResource';
import { cn } from '@/lib/format';
import { copyText } from '@/lib/clipboard';
import {
  TerminalConsole,
  type TerminalConsoleHandle,
  type TerminalWsState,
} from '@/components/TerminalConsole';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import {
  CircleCheck,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Maximize2,
  Minimize2,
  Plug,
  PowerOff,
  RefreshCw,
  Save,
  ShieldAlert,
  Terminal,
  Trash2,
} from '@/components/icons';

const QUICK_COMMANDS = [
  { label: 'htop', cmd: 'htop\n', desc: 'Interactive system monitor' },
  { label: 'df -h', cmd: 'df -h\n', desc: 'Mounted filesystems & free space' },
  {
    label: 'lsblk',
    cmd: 'lsblk -o NAME,SIZE,MODEL,SERIAL,MOUNTPOINT\n',
    desc: 'Block devices & disks',
  },
  { label: 'zpool status', cmd: 'zpool status\n', desc: 'ZFS pool health' },
  { label: 'mover status', cmd: 'mover status\n', desc: 'Check Mover status' },
  { label: 'nvidia-smi', cmd: 'nvidia-smi\n', desc: 'NVIDIA GPU status' },
  {
    label: 'docker ps',
    cmd: 'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"\n',
    desc: 'Running containers',
  },
  { label: 'virsh list', cmd: 'virsh list --all\n', desc: 'Libvirt VMs' },
  {
    label: 'syslog tail',
    cmd: 'tail -n 40 -f /var/log/syslog\n',
    desc: 'Live syslog tail (Ctrl+C to stop)',
  },
  {
    label: 'diagnostics',
    cmd: 'diagnostics\n',
    desc: 'Generate native unRAID diagnostics zip to /boot/logs',
  },
];

interface HostKeyMismatch {
  host: string;
  expected: string;
  actual: string;
  action: 'connect' | 'test';
}

export function SshTab() {
  const toast = useToast();
  const profile = useResource('ssh-profile', api.sshProfile);

  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('root');
  const [authType, setAuthType] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [saveProfile, setSaveProfile] = useState(true);
  const [saveCredentials, setSaveCredentials] = useState(false);
  const [initialized, setInitialized] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testInfo, setTestInfo] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [mismatch, setMismatch] = useState<HostKeyMismatch | null>(null);

  const [session, setSession] = useState<SshConnectionTicket | null>(null);
  const [wsState, setWsState] = useState<TerminalWsState>('idle');
  const [fullscreen, setFullscreen] = useState(false);
  const [showConfig, setShowConfig] = useState(true);

  const termRef = useRef<TerminalConsoleHandle>(null);

  useEffect(() => {
    if (!profile.data || initialized) return;
    setHost(profile.data.host || profile.data.defaultHost || '');
    setPort(String(profile.data.port || 22));
    setUsername(profile.data.username || 'root');
    setAuthType(profile.data.authType || 'password');
    setSaveCredentials(profile.data.saveCredentials);
    setInitialized(true);
  }, [profile.data, initialized]);

  const buildPayload = useCallback(
    (acceptHostKey?: string) => ({
      host: host.trim(),
      port: Number(port) || 22,
      username: username.trim() || 'root',
      authType,
      ...(authType === 'password' && password ? { password } : {}),
      ...(authType === 'key' && privateKey.trim() ? { privateKey: privateKey.trim() } : {}),
      ...(authType === 'key' && passphrase ? { passphrase } : {}),
      saveProfile,
      saveCredentials: saveProfile && saveCredentials,
      ...(acceptHostKey ? { acceptHostKey } : {}),
    }),
    [
      host,
      port,
      username,
      authType,
      password,
      privateKey,
      passphrase,
      saveProfile,
      saveCredentials,
    ],
  );

  const disconnect = useCallback(() => {
    const active = session;
    setSession(null);
    setWsState('idle');
    setFullscreen(false);
    setShowConfig(true);
    setPassword('');
    setPrivateKey('');
    setPassphrase('');
    if (active) void api.sshClose(active.sessionId).catch(() => {});
  }, [session]);

  useEffect(() => {
    return () => {
      setPassword('');
      setPrivateKey('');
      setPassphrase('');
    };
  }, []);

  const doConnect = useCallback(
    async (acceptHostKey?: string) => {
      setError('');
      setConnecting(true);
      try {
        if (session) {
          void api.sshClose(session.sessionId).catch(() => {});
        }
        const next = await api.sshConnect({
          ...buildPayload(acceptHostKey),
          cols: 110,
          rows: 32,
        });
        setSession(next);
        setWsState('connecting');
        setShowConfig(false);
        setPassword('');
        setPrivateKey('');
        setPassphrase('');
        if (saveProfile) void profile.refresh();
        toast.success('SSH connected', `${next.username}@${next.host}:${next.port}`);
      } catch (e) {
        if (e instanceof ApiError && e.code === 'host_key_mismatch') {
          setMismatch({
            host: e.host ?? `${host}:${port}`,
            expected: e.expected ?? '',
            actual: e.actual ?? '',
            action: 'connect',
          });
        } else {
          setError((e as Error).message);
        }
      } finally {
        setConnecting(false);
      }
    },
    [buildPayload, host, port, profile, saveProfile, session, toast],
  );

  const doTest = useCallback(
    async (acceptHostKey?: string) => {
      setError('');
      setTestInfo(null);
      setTesting(true);
      try {
        const res = await api.sshTest(buildPayload(acceptHostKey));
        setTestInfo(`${res.info || 'Connected'} · Fingerprint ${res.fingerprint}`);
        void profile.refresh();
        toast.success('SSH connection verified', `${res.username}@${res.host}:${res.port}`);
      } catch (e) {
        if (e instanceof ApiError && e.code === 'host_key_mismatch') {
          setMismatch({
            host: e.host ?? `${host}:${port}`,
            expected: e.expected ?? '',
            actual: e.actual ?? '',
            action: 'test',
          });
        } else {
          setError((e as Error).message);
        }
      } finally {
        setTesting(false);
      }
    },
    [buildPayload, host, port, profile, toast],
  );

  const doSaveProfile = async () => {
    setError('');
    setSaving(true);
    try {
      const updated = await api.sshSaveProfile({
        host: host.trim(),
        port: Number(port) || 22,
        username: username.trim() || 'root',
        authType,
        saveCredentials,
        ...(saveCredentials && authType === 'password' && password ? { password } : {}),
        ...(saveCredentials && authType === 'key' && privateKey.trim()
          ? { privateKey: privateKey.trim() }
          : {}),
        ...(saveCredentials && authType === 'key' && passphrase ? { passphrase } : {}),
      });
      profile.mutate(updated);
      setPassword('');
      setPrivateKey('');
      setPassphrase('');
      toast.success(
        'SSH profile saved',
        saveCredentials ? 'Credentials stored encrypted on Halo.' : 'Host & username saved.',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const clearSavedCreds = async () => {
    setSaving(true);
    try {
      const updated = await api.sshSaveProfile({ saveCredentials: false, clearCredentials: true });
      profile.mutate(updated);
      setSaveCredentials(false);
      toast.info('Saved SSH credentials cleared');
    } catch (e) {
      toast.error('Could not clear credentials', (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => termRef.current?.fit(), 80);
    return () => clearTimeout(timer);
  }, [fullscreen]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const p = profile.data;
  const hasSavedAuth = authType === 'password' ? Boolean(p?.hasPassword) : Boolean(p?.hasPrivateKey);

  return (
    <div className="space-y-4">
      <Card aria-labelledby="ssh-conn-h">
        <CardHeader
          id="ssh-conn-h"
          icon={<Terminal />}
          eyebrow="Unraid host shell"
          title={
            session
              ? `Connected to ${session.username}@${session.host}:${session.port}`
              : 'Unraid SSH connection'
          }
          actions={
            <div className="flex items-center gap-2">
              {session && (
                <>
                  <Badge
                    tone={wsState === 'open' ? 'ok' : wsState === 'connecting' ? 'info' : 'warn'}
                    live={wsState === 'open' ? 'steady' : wsState === 'connecting'}
                  >
                    {wsState === 'open'
                      ? 'Live PTY'
                      : wsState === 'connecting'
                        ? 'Connecting'
                        : 'Closed'}
                  </Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={showConfig}
                    onClick={() => setShowConfig((v) => !v)}
                  >
                    {showConfig ? 'Hide settings' : 'Connection'}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<PowerOff />}
                    onClick={disconnect}
                  >
                    Disconnect
                  </Button>
                </>
              )}
              {!session && p?.saveCredentials && (p.hasPassword || p.hasPrivateKey) && (
                <Badge tone="ok" icon={<Lock />}>
                  Credentials saved
                </Badge>
              )}
            </div>
          }
        />

        {showConfig && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void doConnect();
            }}
            className="space-y-4"
            noValidate
          >
            {error && (
              <p
                role="alert"
                className="rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-sm text-danger"
              >
                {error}
              </p>
            )}
            {testInfo && (
              <p
                role="status"
                className="flex items-center gap-2 rounded-xl border border-ok/35 bg-ok/10 px-3.5 py-2.5 text-xs text-ok"
              >
                <CircleCheck className="size-4 flex-none" aria-hidden />
                <span className="break-all font-mono">{testInfo}</span>
              </p>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_6.5rem_10rem]">
              <Field label="Unraid Host / IP">
                <input
                  className="input font-mono text-[13px]"
                  name="sshHost"
                  placeholder={p?.defaultHost || '192.168.1.10'}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                />
              </Field>
              <Field label="Port">
                <input
                  className="input font-mono text-[13px]"
                  name="sshPort"
                  inputMode="numeric"
                  autoComplete="off"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </Field>
              <Field label="Username">
                <input
                  className="input font-mono text-[13px]"
                  name="sshUser"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </Field>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="field-label">Authentication</p>
                <Segmented
                  label="SSH authentication method"
                  value={authType}
                  onChange={setAuthType}
                  options={[
                    { value: 'password', label: 'Password', icon: <Lock /> },
                    { value: 'key', label: 'SSH Private Key', icon: <KeyRound /> },
                  ]}
                />
              </div>
              {p?.trustedFingerprint && (
                <div className="flex items-center gap-2 rounded-xl border border-line bg-surface-2 px-3 py-1.5 text-xs">
                  <span className="text-subtle">Host key:</span>
                  <code
                    className="max-w-[14rem] truncate font-mono text-muted"
                    title={p.trustedFingerprint}
                  >
                    {p.trustedFingerprint}
                  </code>
                  <button
                    type="button"
                    className="grid size-6 place-items-center rounded text-subtle hover:bg-surface-3 hover:text-ink"
                    title="Copy fingerprint"
                    aria-label="Copy host key fingerprint"
                    onClick={() =>
                      void copyText(p.trustedFingerprint!).then(() =>
                        toast.info('Fingerprint copied'),
                      )
                    }
                  >
                    <Copy className="size-3.5" />
                  </button>
                </div>
              )}
            </div>

            {authType === 'password' ? (
              <Field
                label="SSH password"
                hint={
                  p?.hasPassword
                    ? 'A saved encrypted password is stored on Halo. Leave blank to connect with it, or enter a new password to replace it.'
                    : 'Uses your unRAID root password (or the user’s SSH password).'
                }
              >
                <div className="relative">
                  <input
                    className="input pr-11"
                    name="sshPassword"
                    type={showPw ? 'text' : 'password'}
                    autoComplete="section-ssh new-password"
                    placeholder={
                      p?.hasPassword ? '•••••••• (using saved password)' : 'Enter root password'
                    }
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    aria-label="Show SSH password"
                    aria-pressed={showPw}
                    onClick={() => setShowPw((v) => !v)}
                    className="absolute right-2 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
                  >
                    {showPw ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </Field>
            ) : (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                <Field
                  className="lg:col-span-2"
                  label="Private key (OpenSSH / PEM)"
                  hint={
                    p?.hasPrivateKey
                      ? 'A saved encrypted private key is stored on Halo. Leave blank to reuse it.'
                      : 'Paste an ed25519 or RSA private key whose public key is in /root/.ssh/authorized_keys on unRAID.'
                  }
                >
                  <textarea
                    className="input min-h-[6.5rem] font-mono text-xs"
                    name="sshPrivateKey"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder={
                      p?.hasPrivateKey
                        ? 'Using saved private key — paste a new key to replace it'
                        : '-----BEGIN OPENSSH PRIVATE KEY-----\n...'
                    }
                    value={privateKey}
                    onChange={(e) => setPrivateKey(e.target.value)}
                  />
                </Field>
                <Field
                  label="Key passphrase"
                  optional
                  hint="Only needed if your private key is encrypted."
                >
                  <input
                    className="input"
                    name="sshPassphrase"
                    type="password"
                    autoComplete="section-ssh new-password"
                    placeholder={p?.hasPassphrase ? '•••••••• (saved)' : 'None'}
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                  />
                </Field>
              </div>
            )}

            <div className="space-y-3 rounded-2xl border border-line bg-surface-2 p-3.5">
              <Switch
                checked={saveProfile}
                onChange={setSaveProfile}
                label="Remember connection details"
                description="Saves host, port, username and authentication mode on Halo."
              />
              {saveProfile && (
                <>
                  <div className="hairline" />
                  <Switch
                    checked={saveCredentials}
                    onChange={setSaveCredentials}
                    label="Store credentials encrypted on Halo"
                    description="Encrypted with AES-256-GCM in /config. Enables one-click SSH reconnect, SSD Trim, User Scripts, CPU Governor and boot config editing."
                  />
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                type="submit"
                icon={<Terminal />}
                loading={connecting}
                disabled={!host.trim()}
              >
                {session ? 'Reconnect' : 'Connect SSH'}
              </Button>
              <Button
                icon={<Plug />}
                loading={testing}
                disabled={!host.trim()}
                onClick={() => void doTest()}
              >
                Test connection
              </Button>
              <Button
                variant="ghost"
                icon={<Save />}
                loading={saving}
                disabled={!host.trim()}
                onClick={() => void doSaveProfile()}
              >
                Save profile
              </Button>
              {(p?.hasPassword || p?.hasPrivateKey) && (
                <Button
                  variant="ghost"
                  icon={<Trash2 />}
                  disabled={saving}
                  className="text-danger hover:text-danger sm:ml-auto"
                  onClick={() => void clearSavedCreds()}
                >
                  Forget saved credentials
                </Button>
              )}
            </div>

            {!hasSavedAuth && !password && !privateKey && (
              <p className="text-xs text-subtle">
                Tip: In unRAID, make sure SSH is turned on under{' '}
                <b>Settings → Management Access → Use SSH</b>.
              </p>
            )}
          </form>
        )}
      </Card>

      {session ? (
        <div
          role={fullscreen ? 'dialog' : undefined}
          aria-modal={fullscreen || undefined}
          aria-label={fullscreen ? `Fullscreen SSH terminal: ${session.username}@${session.host}` : undefined}
          className={cn(
            'flex flex-col overflow-hidden rounded-2xl border border-line-strong bg-[#0b0e14] shadow-[var(--shadow)]',
            fullscreen ? 'fixed inset-3 z-[60]' : '',
          )}
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-[#111520] px-3 py-2 text-xs text-[#a9b1d6]">
            <span
              className={cn(
                'size-2 rounded-full',
                wsState === 'open'
                  ? 'bg-ok'
                  : wsState === 'connecting'
                    ? 'animate-pulse bg-info'
                    : 'bg-danger',
              )}
              aria-hidden
            />
            <span className="font-mono font-medium text-white">
              {session.username}@{session.host}:{session.port}
            </span>
            {session.fingerprint && (
              <span
                className="hidden truncate font-mono text-[11px] text-[#8b91b5] md:inline"
                title={session.fingerprint}
              >
                · {session.fingerprint}
              </span>
            )}
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => termRef.current?.clear()}
                className="min-h-6 rounded-lg border border-white/10 px-2 py-1 text-[11px] text-[#a9b1d6] transition hover:bg-white/10 hover:text-white"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => void doConnect()}
                className="inline-flex min-h-6 items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-[11px] text-[#a9b1d6] transition hover:bg-white/10 hover:text-white"
              >
                <RefreshCw className="size-3" />
                Reconnect
              </button>
              <button
                type="button"
                onClick={() => setFullscreen((v) => !v)}
                className="inline-flex min-h-6 items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-[11px] text-[#a9b1d6] transition hover:bg-white/10 hover:text-white"
                aria-label="Fullscreen terminal"
                aria-pressed={fullscreen}
              >
                {fullscreen ? (
                  <>
                    <Minimize2 className="size-3" />
                    Exit
                  </>
                ) : (
                  <>
                    <Maximize2 className="size-3" />
                    Fullscreen
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={disconnect}
                className="inline-flex min-h-6 items-center gap-1 rounded-lg border border-[#fb7185]/40 bg-[#fb7185]/15 px-2 py-1 text-[11px] text-[#fda4af] transition hover:bg-[#fb7185]/25"
              >
                <PowerOff className="size-3" />
                Close
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-white/10 bg-[#0e121b] px-3 py-1.5">
            <span className="flex-none text-[10px] font-medium uppercase tracking-wider text-[#8b91b5]">
              Quick:
            </span>
            {QUICK_COMMANDS.map((q) => (
              <button
                key={q.label}
                type="button"
                disabled={wsState !== 'open'}
                title={q.desc}
                onClick={() => termRef.current?.send(q.cmd)}
                className="min-h-6 flex-none rounded-md border border-white/10 bg-white/5 px-2 py-0.5 font-mono text-[11px] text-[#c0caf5] transition hover:border-accent/50 hover:bg-accent/15 hover:text-white disabled:opacity-40"
              >
                {q.label}
              </button>
            ))}
          </div>

          <TerminalConsole
            ref={termRef}
            key={session.sessionId}
            wsPath={`/api/tools/ssh/ws?ticket=${encodeURIComponent(session.ticket)}`}
            sessionLabel="SSH session"
            ariaLabel="Unraid SSH terminal"
            onStateChange={setWsState}
            onResize={(cols, rows) => {
              void api.sshResize(session.sessionId, cols, rows).catch(() => {});
            }}
            className={cn(
              'rounded-none border-0 p-1.5',
              fullscreen ? 'min-h-0 flex-1' : 'h-[60vh] min-h-[380px]',
            )}
          />
        </div>
      ) : (
        <div className="glass flex flex-col items-center justify-center gap-3 !rounded-2xl border-dashed p-10 text-center">
          <span className="grid size-12 place-items-center rounded-2xl border border-line bg-surface-2 text-accent">
            <Terminal className="size-6" aria-hidden />
          </span>
          <div className="max-w-md space-y-1">
            <p className="text-sm font-medium">Direct root shell to your unRAID server</p>
            <p className="text-xs text-muted">
              Connect via SSH for a full interactive xterm.js terminal with resizing, quick Unraid
              commands, and encrypted optional credential saving.
            </p>
          </div>
          {host.trim() && (p?.hasPassword || p?.hasPrivateKey) && (
            <Button
              variant="primary"
              icon={<Terminal />}
              loading={connecting}
              onClick={() => void doConnect()}
            >
              Quick connect to {username}@{host}
            </Button>
          )}
        </div>
      )}

      <Modal
        open={Boolean(mismatch)}
        onClose={() => setMismatch(null)}
        icon={<ShieldAlert />}
        title="SSH host key changed"
        description={`The SSH key presented by ${mismatch?.host ?? 'this host'} does not match the previously trusted fingerprint.`}
        footer={
          <>
            <Button onClick={() => setMismatch(null)}>Cancel</Button>
            <Button
              variant="danger-solid"
              onClick={() => {
                if (!mismatch) return;
                const { actual, action } = mismatch;
                setMismatch(null);
                if (action === 'test') void doTest(actual);
                else void doConnect(actual);
              }}
            >
              Trust new key &amp; continue
            </Button>
          </>
        }
      >
        {mismatch && (
          <div className="space-y-3 text-sm">
            <p className="text-muted">
              This happens if you reinstalled unRAID or regenerated{' '}
              <code className="font-mono">/boot/config/ssh</code> — or if another device took this
              IP address.
            </p>
            <div className="space-y-2 rounded-xl border border-line bg-surface-2 p-3 font-mono text-xs">
              <div>
                <p className="font-sans text-[11px] text-subtle">Previously trusted</p>
                <p className="break-all text-muted">{mismatch.expected}</p>
              </div>
              <div className="hairline" />
              <div>
                <p className="font-sans text-[11px] text-warn">Received now</p>
                <p className="break-all text-ink">{mismatch.actual}</p>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

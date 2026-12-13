import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { api, type TwoFactorSetup } from '@/api';
import { copyText } from '@/lib/clipboard';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/Toast';
import { Skeleton } from '@/components/ui/Skeleton';
import { cn } from '@/lib/format';
import { Check, CircleAlert, Copy, Download, ShieldCheck, Smartphone } from '@/components/icons';

export function CodeInput({
  value,
  onChange,
  allowRecovery,
  autoFocus,
  label = 'Authentication code',
  error,
  describedBy,
}: {
  value: string;
  onChange: (v: string) => void;
  allowRecovery?: boolean;
  autoFocus?: boolean;
  label?: string;
  error?: string;
  describedBy?: string;
}) {
  const id = useId();
  const looksRecovery = allowRecovery && /[a-z-\s]/i.test(value);

  return (
    <div>
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      <input
        id={id}
        className={cn(
          'input text-center font-mono text-xl tracking-[0.35em] tabular',
          looksRecovery && '!text-base !tracking-[0.12em]',
        )}
        name="otp"
        value={value}
        onChange={(e) =>
          onChange(
            allowRecovery
              ? e.target.value.slice(0, 24)
              : e.target.value.replace(/\D/g, '').slice(0, 6),
          )
        }
        inputMode={allowRecovery ? 'text' : 'numeric'}
        autoComplete="one-time-code"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={allowRecovery ? '123456' : '000000'}
        autoFocus={autoFocus}
        aria-invalid={error ? true : undefined}
        aria-describedby={
          [error ? `${id}-err` : '', describedBy ?? ''].filter(Boolean).join(' ') || undefined
        }
      />
      {error && (
        <p id={`${id}-err`} role="alert" className="field-error">
          <CircleAlert className="size-3.5" aria-hidden />
          {error}
        </p>
      )}
    </div>
  );
}

export function codeOk(code: string, allowRecovery = false): boolean {
  const trimmed = code.trim();
  if (/^\d{6}$/.test(trimmed)) return true;
  if (!allowRecovery) return false;
  const compact = trimmed.replace(/[-\s]/g, '');
  return /^[a-z0-9]{12}$/i.test(compact);
}

export function RecoveryCodes({ codes, account }: { codes: string[]; account: string }) {
  const toast = useToast();
  const text = `Halo recovery codes for ${account}\nGenerated ${new Date().toLocaleString()}\nEach code works once.\n\n${codes.join('\n')}\n`;

  const copy = async () => {
    if (await copyText(text)) toast.success('Recovery codes copied');
    else toast.error('Couldn’t copy', 'Select the codes and copy them manually.');
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `halo-recovery-codes-${account}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div>
      <ol
        className="grid grid-cols-2 gap-2 rounded-2xl border border-line bg-surface-2 p-3 font-mono text-[13px] tabular"
        aria-label="Recovery codes"
      >
        {codes.map((c) => (
          <li key={c} className="select-all rounded-lg bg-raised/60 px-2 py-1.5 text-center">
            {c}
          </li>
        ))}
      </ol>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button size="sm" icon={<Copy />} onClick={() => void copy()}>
          Copy
        </Button>
        <Button size="sm" icon={<Download />} onClick={download}>
          Download .txt
        </Button>
      </div>
    </div>
  );
}

export function TwoFactorEnrol({
  account,
  onDone,
  onCancel,
  cancelLabel = 'Cancel',
  footer,
}: {
  account: string;
  onDone: () => void;
  onCancel?: () => void;
  cancelLabel?: string;
  footer?: (buttons: ReactNode) => ReactNode;
}) {
  const toast = useToast();
  const savedId = useId();
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [step, setStep] = useState<'scan' | 'codes'>('scan');
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const started = useRef(false);

  const begin = async () => {
    setLoadErr('');
    try {
      setSetup(await api.twoFactorSetup());
    } catch (e) {
      setLoadErr((e as Error).message);
    }
  };

  useEffect(() => {
    if (!started.current) {
      started.current = true;
      void begin();
    }
  }, []);

  const confirm = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setErr('');
    if (!codeOk(code)) {
      setErr('Enter the 6-digit code from your app');
      return;
    }
    setBusy(true);
    try {
      const res = await api.twoFactorEnable(code.trim());
      setCodes(res.recoveryCodes);
      setStep('codes');
    } catch (e) {
      setErr((e as Error).message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const copySecret = async () => {
    if (!setup) return;
    if (await copyText(setup.secret.replace(/\s/g, ''))) {
      toast.success('Setup key copied');
    }
  };

  const buttons =
    step === 'scan' ? (
      <>
        {onCancel && <Button onClick={onCancel}>{cancelLabel}</Button>}
        <Button
          variant="primary"
          type="submit"
          form="tfa-enrol"
          loading={busy}
          disabled={!setup}
          icon={<ShieldCheck />}
        >
          Verify & turn on
        </Button>
      </>
    ) : (
      <Button
        variant="primary"
        disabled={!saved}
        icon={<Check />}
        onClick={() => {
          toast.success(
            'Two-factor authentication is on',
            'Other sessions for this account were signed out.',
          );
          onDone();
        }}
      >
        Done
      </Button>
    );

  const body =
    step === 'scan' ? (
      <form id="tfa-enrol" onSubmit={confirm} className="space-y-5" noValidate>
        <ol className="space-y-5">
          <li className="flex gap-3">
            <StepBadge n={1} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Scan this with an authenticator app</p>
              <p className="mt-0.5 text-xs text-subtle">
                2FAuth, Aegis, Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden — any
                TOTP app works.
              </p>
              <div className="mt-3 flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                <div className="grid size-[184px] flex-none place-items-center rounded-2xl bg-white p-2 shadow-[0_0_40px_-12px_var(--accent)]">
                  {loadErr ? (
                    <p role="alert" className="p-2 text-center text-xs text-danger">
                      {loadErr}
                    </p>
                  ) : setup ? (
                    <img
                      src={`data:image/svg+xml;utf8,${encodeURIComponent(setup.qrSvg)}`}
                      alt={`QR code to add ${account} to an authenticator app`}
                      className="size-full [image-rendering:pixelated]"
                    />
                  ) : (
                    <Skeleton className="size-full !bg-black/10" />
                  )}
                </div>
                <div className="w-full min-w-0 text-sm">
                  <p className="text-xs text-muted">
                    Can’t scan? On your phone, tap the link or enter this setup key:
                  </p>
                  <div
                    role="group"
                    aria-label="Setup key"
                    className="mt-2 break-words rounded-xl border border-line bg-surface-2 px-3 py-2 font-mono text-[13px] tracking-wider select-all"
                  >
                    {setup?.secret ?? '…'}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="sm" icon={<Copy />} disabled={!setup} onClick={() => void copySecret()}>
                      Copy key
                    </Button>
                    {setup && /^otpauth:\/\//i.test(setup.uri) && (
                      <a className="btn btn-sm sm:hidden" href={setup.uri}>
                        <Smartphone aria-hidden />
                        Open in app
                      </a>
                    )}
                    {loadErr && (
                      <Button size="sm" onClick={() => void begin()}>
                        Try again
                      </Button>
                    )}
                  </div>
                  <p className="mt-2 text-[11px] text-subtle">
                    Type: time-based · 6 digits · 30 seconds · SHA-1
                  </p>
                </div>
              </div>
            </div>
          </li>
          <li className="flex gap-3">
            <StepBadge n={2} />
            <div className="min-w-0 flex-1">
              <p className="mb-2 text-sm font-medium">Enter the code the app shows</p>
              <CodeInput
                value={code}
                onChange={(v) => {
                  setCode(v);
                  setErr('');
                }}
                error={err}
                label="6-digit code"
              />
            </div>
          </li>
        </ol>
      </form>
    ) : (
      <div className="space-y-4">
        <div
          className="flex items-start gap-3 rounded-2xl border border-ok/30 bg-ok/10 p-3 text-sm"
          role="status"
        >
          <ShieldCheck className="mt-0.5 size-5 flex-none text-ok" aria-hidden />
          <p>
            <span className="font-medium">Two-factor is on.</span> Save these recovery codes somewhere
            safe — a password manager is ideal. Each one signs you in once if you lose your phone.
          </p>
        </div>
        <RecoveryCodes codes={codes} account={account} />
        <label htmlFor={savedId} className="flex cursor-pointer items-center gap-2.5 text-sm">
          <input
            id={savedId}
            name="recoverySaved"
            type="checkbox"
            className="size-4 accent-[var(--accent)]"
            checked={saved}
            onChange={(e) => setSaved(e.target.checked)}
          />
          I’ve saved my recovery codes
        </label>
      </div>
    );

  return (
    <>
      {body}
      {footer ? (
        footer(buttons)
      ) : (
        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{buttons}</div>
      )}
    </>
  );
}

function StepBadge({ n }: { n: number }) {
  return (
    <span
      className="grid size-7 flex-none place-items-center rounded-full border border-accent/40 bg-accent/10 text-xs font-semibold text-accent"
      aria-hidden
    >
      {n}
    </span>
  );
}

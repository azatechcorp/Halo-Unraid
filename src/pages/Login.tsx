import { useEffect, useRef, useState } from 'react';
import { CodeInput, codeOk } from '@/components/security/TwoFactor';
import { useToast } from '@/components/ui/Toast';
import { passwordProblem, USERNAME_HINT, USERNAME_RE } from '@/lib/password';
import { useAuth } from '@/lib/auth';
import { Field } from '@/components/ui/Field';
import { Button } from '@/components/ui/Button';
import { Logo } from '@/components/layout/Logo';
import {
  ArrowLeft,
  ArrowUp,
  CircleAlert,
  Eye,
  EyeOff,
  Lock,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  User,
} from '@/components/icons';

export function LoginPage() {
  const { login, verify2fa, setup, status, error: connError, refresh } = useAuth();
  const toast = useToast();
  const [ticket, setTicket] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const setupMode = Boolean(status?.needsSetup);
  const [user, setUser] = useState(() =>
    setupMode ? 'admin' : status?.unraidLogin ? 'root' : '',
  );
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [show, setShow] = useState(false);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState('');
  const [shake, setShake] = useState(false);
  const shakeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prefilled = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => () => clearTimeout(shakeTimer.current), []);

  useEffect(() => {
    if (!status || prefilled.current) return;
    prefilled.current = true;
    setUser((prev) => prev || (status.needsSetup ? 'admin' : status.unraidLogin ? 'root' : ''));
  }, [status]);

  const userErr =
    touched && !user.trim()
      ? 'Username is required'
      : setupMode && touched && !USERNAME_RE.test(user.trim().toLowerCase())
        ? USERNAME_HINT
        : undefined;
  const passErr =
    touched && !pass
      ? 'Password is required'
      : setupMode && touched
        ? (passwordProblem(pass) ?? undefined)
        : undefined;
  const pass2Err = setupMode && touched && pass2 !== pass ? 'Passwords don’t match' : undefined;

  const fail = (msg: string) => {
    setError(msg);
    setShake(true);
    clearTimeout(shakeTimer.current);
    shakeTimer.current = setTimeout(() => setShake(false), 500);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setError('');
    const name = user.trim();
    if (
      !name ||
      !pass ||
      (setupMode &&
        (!USERNAME_RE.test(name.toLowerCase()) || passwordProblem(pass) || pass2 !== pass))
    ) {
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }

    setBusy(true);
    try {
      if (setupMode) {
        await setup(name.toLowerCase(), pass);
      } else {
        const res = await login(user, pass, remember);
        if (res) {
          setTicket(res.ticket);
          setCode('');
          setPass('');
        }
      }
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!ticket) return;
    if (!codeOk(code, true)) {
      fail('Enter the 6-digit code, or a recovery code like abcd-efgh-ijkl');
      return;
    }
    setBusy(true);
    try {
      const res = await verify2fa(ticket, code.trim());
      if (res.usedRecovery) {
        toast.warning(
          'Recovery code used',
          res.recoveryLeft
            ? `${res.recoveryLeft} left. Generate new ones in Settings → Security.`
            : 'That was your last one — generate new codes in Settings → Security now.',
        );
      }
    } catch (err) {
      const msg = (err as Error).message;
      setCode('');
      if (/expired|password again/i.test(msg)) setTicket(null);
      fail(msg);
    } finally {
      setBusy(false);
    }
  };

  if (connError && !status) {
    return (
      <main className="grid min-h-dvh place-items-center p-4">
        <div className="glass max-w-md p-7 text-center" role="alert">
          <CircleAlert className="mx-auto mb-3 size-8 text-danger" aria-hidden />
          <h1 className="text-lg font-semibold">Can’t reach the Halo server</h1>
          <p className="mt-1 text-sm text-muted">{connError}</p>
          <Button className="mt-5" icon={<RefreshCw />} onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <div className="w-full max-w-[400px] animate-fade-up">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="relative mb-5">
            <div className="absolute inset-0 -z-10 scale-[2] rounded-full bg-accent/20 blur-3xl" />
            <Logo size={56} />
          </div>
          <h1 className="gradient-text text-3xl font-semibold tracking-[-0.03em]">
            {setupMode ? 'Create your admin' : 'Welcome back'}
          </h1>
          <p className="mt-1.5 text-sm text-muted">
            {setupMode
              ? 'First run: this account will manage the server.'
              : 'Sign in to manage your server'}
          </p>
        </div>

        {ticket ? (
          <form
            onSubmit={submitCode}
            noValidate
            className="glass space-y-5 p-6 sm:p-7"
            style={shake ? { animation: 'shake 0.45s' } : undefined}
            aria-describedby={error ? 'login-error' : 'otp-help'}
          >
            <div className="flex items-start gap-3">
              <span
                className="grid size-10 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent"
                aria-hidden
              >
                <Smartphone className="size-5" />
              </span>
              <div>
                <h2 className="font-semibold">Two-factor authentication</h2>
                <p id="otp-help" className="mt-0.5 text-sm text-muted">
                  Open your authenticator app and enter the code for{' '}
                  <span className="font-medium text-ink">{user}</span>. Lost your phone? Enter a
                  recovery code instead.
                </p>
              </div>
            </div>
            {error && (
              <div
                id="login-error"
                role="alert"
                className="flex items-center gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2.5 text-sm text-danger"
              >
                <CircleAlert className="size-4 flex-none" aria-hidden />
                {error}
              </div>
            )}
            <CodeInput value={code} onChange={setCode} allowRecovery autoFocus />
            <Button
              type="submit"
              variant="primary"
              className="w-full !h-11"
              loading={busy}
              icon={<ShieldCheck />}
            >
              Verify
            </Button>
            <Button
              variant="ghost"
              className="w-full"
              icon={<ArrowLeft />}
              onClick={() => {
                setTicket(null);
                setError('');
                setCode('');
              }}
            >
              Use a different account
            </Button>
          </form>
        ) : (
          <form
            ref={formRef}
            onSubmit={submit}
            noValidate
            className="glass space-y-4 p-6 sm:p-7"
            style={shake ? { animation: 'shake 0.45s' } : undefined}
            aria-describedby={error ? 'login-error' : undefined}
          >
            {error && (
              <div
                id="login-error"
                role="alert"
                className="flex items-center gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2.5 text-sm text-danger"
              >
                <CircleAlert className="size-4 flex-none" aria-hidden />
                {error}
              </div>
            )}
            <Field label="Username" error={userErr}>
              <div className="input-group">
                <User aria-hidden />
                <input
                  className="input"
                  name="username"
                  autoComplete="username"
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  autoFocus={!user}
                />
              </div>
            </Field>
            <Field
              label="Password"
              error={passErr}
              hint={
                !setupMode && status?.unraidLogin
                  ? 'Use your unRAID root password, or a Halo account'
                  : undefined
              }
            >
              <div className="input-group">
                <Lock aria-hidden />
                <input
                  className="input pr-11"
                  name="password"
                  type={show ? 'text' : 'password'}
                  autoComplete={setupMode ? 'new-password' : 'current-password'}
                  value={pass}
                  onChange={(e) => setPass(e.target.value)}
                  enterKeyHint={setupMode ? 'next' : 'go'}
                  required
                  autoFocus={Boolean(user)}
                />
                <button
                  type="button"
                  className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-subtle hover:text-ink"
                  onClick={() => setShow((s) => !s)}
                  aria-label="Show password"
                  aria-pressed={show}
                >
                  {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </Field>
            {setupMode ? (
              <Field label="Confirm password" error={pass2Err}>
                <input
                  className="input"
                  name="password2"
                  type={show ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={pass2}
                  onChange={(e) => setPass2(e.target.value)}
                  enterKeyHint="done"
                  required
                />
              </Field>
            ) : (
              <label
                htmlFor="login-remember"
                className="flex cursor-pointer items-center gap-2.5 text-sm text-muted"
              >
                <input
                  id="login-remember"
                  name="remember"
                  type="checkbox"
                  className="size-4 accent-[var(--accent)]"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                Keep me signed in on this device
              </label>
            )}
            <Button
              type="submit"
              variant="primary"
              className="w-full !h-11"
              loading={busy}
              icon={setupMode ? <ShieldCheck /> : <ArrowUp className="rotate-90" />}
            >
              {setupMode ? 'Create admin account' : 'Sign in'}
            </Button>
          </form>
        )}
        <p className="mt-6 text-center text-xs text-subtle">
          Halo for unRAID · sessions are HttpOnly and stay on your network
        </p>
      </div>
    </main>
  );
}

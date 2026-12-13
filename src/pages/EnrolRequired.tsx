import { useAuth } from '@/lib/auth';
import { Logo } from '@/components/layout/Logo';
import { Button } from '@/components/ui/Button';
import { TwoFactorEnrol } from '@/components/security/TwoFactor';
import { LogOut, ShieldCheck } from '@/components/icons';

export function EnrolRequiredPage() {
  const { session, refresh, logout } = useAuth();
  const account = session?.source === 'unraid' ? 'root' : (session?.name ?? '');

  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <div className="w-full max-w-[640px] animate-fade-up">
        <div className="mb-6 flex flex-col items-center text-center">
          <Logo size={48} />
          <h1 className="gradient-text mt-4 text-2xl font-semibold tracking-[-0.03em]">
            Protect your account
          </h1>
          <p className="mt-1.5 max-w-md text-sm text-muted">
            This server requires two-factor authentication for admins. Set it up now to continue —
            it takes about a minute.
          </p>
        </div>
        <section className="glass p-6 sm:p-7" aria-label="Two-factor setup">
          <p className="mb-5 flex items-center gap-2 text-sm">
            <ShieldCheck className="size-4 text-accent" aria-hidden />
            Signed in as <span className="font-medium">{account}</span>
          </p>
          <TwoFactorEnrol account={account} onDone={() => void refresh()} />
        </section>
        <div className="mt-4 flex justify-center">
          <Button variant="ghost" icon={<LogOut />} onClick={() => void logout()}>
            Sign out instead
          </Button>
        </div>
      </div>
    </main>
  );
}

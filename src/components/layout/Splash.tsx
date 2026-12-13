import { Logo } from './Logo';

export function Splash({ leaving }: { leaving?: boolean }) {
  return (
    <div
      className={`fixed inset-0 z-[100] grid place-items-center bg-bg transition-opacity duration-200 ${
        leaving ? 'pointer-events-none opacity-0' : ''
      }`}
      role="status"
      aria-live="polite"
    >
      <div className="flex flex-col items-center gap-5">
        <div className="relative">
          <div className="absolute inset-0 -z-10 scale-150 rounded-full bg-accent/25 blur-2xl" />
          <Logo size={64} spinning />
        </div>
        <div className="text-center">
          <p className="gradient-text text-lg font-semibold tracking-tight">Halo</p>
          <p className="text-xs text-subtle">Connecting to your server…</p>
        </div>
      </div>
    </div>
  );
}

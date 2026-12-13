import { createContext, use, useCallback, useRef, useState, type ReactNode } from 'react';
import { Modal } from './Modal';
import { Button } from './Button';
import { ShieldAlert, TriangleAlert } from '../icons';

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  tone?: 'default' | 'danger';
  typeToConfirm?: string;
  icon?: ReactNode;
}

const ConfirmContext = createContext<((o: ConfirmOptions) => Promise<boolean>) | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const resolver = useRef<((v: boolean) => void) | undefined>(undefined);

  const confirm = useCallback((o: ConfirmOptions) => {
    resolver.current?.(false);
    setOpts(o);
    setTyped('');
    setOpen(true);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    resolver.current = resolve;
    return promise;
  }, []);

  const close = (result: boolean) => {
    setOpen(false);
    resolver.current?.(result);
    resolver.current = undefined;
  };

  const danger = opts?.tone === 'danger';
  const blocked = Boolean(opts?.typeToConfirm && typed !== opts.typeToConfirm);

  return (
    <ConfirmContext value={confirm}>
      {children}
      <Modal
        open={open}
        onClose={() => close(false)}
        title={opts?.title ?? ''}
        icon={opts?.icon ?? (danger ? <ShieldAlert className="!text-danger" /> : <TriangleAlert />)}
        description={opts?.body}
        initialFocus={opts?.typeToConfirm ? 'input' : '[data-cancel]'}
        footer={
          <>
            <Button data-cancel onClick={() => close(false)}>
              {opts?.cancelText ?? 'Cancel'}
            </Button>
            <Button
              variant={danger ? 'danger-solid' : 'primary'}
              disabled={blocked}
              onClick={() => close(true)}
            >
              {opts?.confirmText ?? 'Confirm'}
            </Button>
          </>
        }
      >
        {opts?.typeToConfirm && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!blocked) close(true);
            }}
          >
            <label className="field-label" htmlFor="confirm-type">
              Type{' '}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[13px] text-danger">
                {opts.typeToConfirm}
              </code>{' '}
              to confirm
            </label>
            <input
              id="confirm-type"
              className="input font-mono"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </form>
        )}
      </Modal>
    </ConfirmContext>
  );
}

export function useConfirm() {
  const ctx = use(ConfirmContext);
  if (!ctx) throw new Error('useConfirm must be used inside ConfirmProvider');
  return ctx;
}

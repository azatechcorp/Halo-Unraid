import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Field } from '@/components/ui/Field';
import { FolderPlus, Pencil } from '@/components/icons';

export function NameDialog({
  open,
  title,
  initial,
  confirmText,
  hint,
  selectStem,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  initial: string;
  confirmText: string;
  hint?: string;
  selectStem?: boolean;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(initial);
    setErr('');
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      const dot = initial.lastIndexOf('.');
      el.focus();
      el.setSelectionRange(0, selectStem && dot > 0 ? dot : initial.length);
    });
  }, [open, initial, selectStem]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || n === '.' || n === '..' || n.includes('/')) {
      setErr('Use a name without “/”, and not “.” or “..”');
      return;
    }
    if (n === initial) {
      onClose();
      return;
    }
    setBusy(true);
    setErr('');
    try {
      await onSubmit(n);
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={initial ? <Pencil /> : <FolderPlus />}
      title={title}
      initialFocus="input"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="name-form" loading={busy}>
            {confirmText}
          </Button>
        </>
      }
    >
      <form id="name-form" onSubmit={submit} noValidate>
        <Field label="Name" error={err} hint={hint}>
          <input
            ref={input}
            className="input"
            name="name"
            autoComplete="off"
            spellCheck={false}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setErr('');
            }}
            maxLength={255}
          />
        </Field>
      </form>
    </Modal>
  );
}

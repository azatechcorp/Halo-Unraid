/* Clipboard helper that works on both HTTPS/localhost (Async Clipboard API)
   and plain HTTP LAN Unraid addresses (execCommand fallback mounted inside any active <dialog>). */
function fallbackExecCopy(text: string): boolean {
  try {
    const openDialogs = document.querySelectorAll('dialog[open]');
    const host = (openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : document.body) as HTMLElement | null;
    if (!host) return false;
    const prevFocus = document.activeElement as HTMLElement | null;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.readOnly = true;
    ta.setAttribute('aria-hidden', 'true');
    ta.style.cssText =
      'position:fixed;top:0;left:0;width:2px;height:2px;padding:0;border:0;opacity:0;pointer-events:none;';
    host.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    prevFocus?.focus?.({ preventScroll: true });
    return ok;
  } catch {
    return false;
  }
}

export function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => fallbackExecCopy(text),
    );
  }
  return Promise.resolve(fallbackExecCopy(text));
}

import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { cn } from '@/lib/format';
import { prefersReducedMotion } from '@/lib/theme';

export type TerminalWsState = 'idle' | 'connecting' | 'open' | 'closed';

export interface TerminalConsoleHandle {
  send: (data: string) => void;
  clear: () => void;
  getSelection: () => string;
  focus: () => void;
  fit: () => void;
}

export interface TerminalConsoleProps {
  /** Relative WebSocket path with query string, e.g. `/api/docker/exec?ticket=...` */
  wsPath: string;
  /** Called whenever terminal cols/rows change after fit */
  onResize?: (cols: number, rows: number) => void;
  /** Called as WebSocket connection lifecycle changes */
  onStateChange?: (state: TerminalWsState) => void;
  /** Label printed when the WebSocket closes */
  sessionLabel?: string;
  ariaLabel?: string;
  className?: string;
  ref?: Ref<TerminalConsoleHandle>;
}

const TERM_THEME = {
  background: '#0b0e14',
  foreground: '#d6deeb',
  cursor: '#a78bfa',
  selectionBackground: '#33467f',
  black: '#1f2330',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#a9b1d6',
  brightBlack: '#7b84a8',
  brightRed: '#ff7a93',
  brightGreen: '#b9f27c',
  brightYellow: '#ff9e3b',
  brightBlue: '#7da6ff',
  brightMagenta: '#bb9af7',
  brightCyan: '#0db9d7',
  brightWhite: '#acb0d0',
};

export function TerminalConsole({
  wsPath,
  onResize,
  onStateChange,
  sessionLabel = 'Session',
  ariaLabel = 'Interactive terminal',
  className,
  ref,
}: TerminalConsoleProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  const onStateRef = useRef(onStateChange);
  onStateRef.current = onStateChange;

  useImperativeHandle(
    ref,
    () => ({
      send: (data: string) => {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(new TextEncoder().encode(data));
          termRef.current?.focus();
        }
      },
      clear: () => {
        termRef.current?.clear();
        termRef.current?.focus();
      },
      getSelection: () => termRef.current?.getSelection() ?? '',
      focus: () => termRef.current?.focus(),
      fit: () => {
        const el = hostRef.current;
        const term = termRef.current;
        const fit = fitRef.current;
        if (!el || !term || !fit || !el.clientWidth || !el.clientHeight) return;
        fit.fit();
        onResizeRef.current?.(term.cols, term.rows);
      },
    }),
    [],
  );

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !wsPath) return;

    const term = new XTerm({
      cursorBlink: !prefersReducedMotion(),
      fontSize: 13,
      fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      allowProposedApi: true,
      scrollback: 5000,
      theme: TERM_THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    if (el.clientWidth && el.clientHeight) fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    onStateRef.current?.('connecting');
    let sock: WebSocket | null = null;
    const encoder = new TextEncoder();

    // Defer WebSocket creation by one macrotask so React StrictMode's immediate
    // dev unmount/remount never consumes a single-use WS ticket twice.
    const opener = setTimeout(() => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}${wsPath}`);
      sock = ws;
      wsRef.current = ws;
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        onStateRef.current?.('open');
        term.focus();
        if (el.clientWidth && el.clientHeight) {
          fit.fit();
          onResizeRef.current?.(term.cols, term.rows);
        }
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          term.write(new Uint8Array(ev.data));
        } else if (typeof ev.data === 'string') {
          term.write(ev.data);
        }
      };

      ws.onclose = (ev) => {
        onStateRef.current?.('closed');
        const reason = ev.code === 1000 ? '' : ` (${ev.code})`;
        term.write(`\r\n\x1b[38;5;244m[${sessionLabel} ended${reason}]\x1b[0m\r\n`);
      };

      ws.onerror = () => {
        // onclose reports status cleanly
      };
    }, 0);

    term.onData((data) => {
      if (sock?.readyState === WebSocket.OPEN) {
        sock.send(encoder.encode(data));
      }
    });

    term.onBinary((data) => {
      if (sock?.readyState === WebSocket.OPEN) {
        sock.send(Uint8Array.from(data, (ch) => ch.charCodeAt(0)));
      }
    });

    let lastCols = term.cols;
    let lastRows = term.rows;
    const syncSize = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      fit.fit();
      if (term.cols !== lastCols || term.rows !== lastRows) {
        lastCols = term.cols;
        lastRows = term.rows;
        onResizeRef.current?.(term.cols, term.rows);
      }
    };

    const ro = new ResizeObserver(syncSize);
    ro.observe(el);

    return () => {
      clearTimeout(opener);
      ro.disconnect();
      termRef.current = null;
      fitRef.current = null;
      if (wsRef.current === sock) wsRef.current = null;
      if (sock) {
        sock.onopen = null;
        sock.onmessage = null;
        sock.onclose = null;
        sock.onerror = null;
        try {
          sock.close(1000, 'unmount');
        } catch {
          // Ignore close errors
        }
      }
      term.dispose();
    };
  }, [wsPath, sessionLabel]);

  return (
    <div
      ref={hostRef}
      role="region"
      aria-label={ariaLabel}
      className={cn(
        'min-h-[320px] w-full overflow-hidden rounded-xl border border-line bg-[#0b0e14] p-2',
        className,
      )}
    />
  );
}

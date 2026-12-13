export const cn = (...classes: (string | false | null | undefined)[]) =>
  classes.filter(Boolean).join(' ');

export function bytes(n: number, digits = 1, si = true): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const base = si ? 1000 : 1024;
  const units = si
    ? ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
    : ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const idx = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(base))));
  const val = n / base ** idx;
  return `${val.toFixed(val >= 100 || idx === 0 ? 0 : digits)} ${units[idx]}`;
}

export const rate = (bps: number) => `${bytes(bps)}/s`;
export const pct = (v: number, digits = 0) => `${(Number.isFinite(v) ? v : 0).toFixed(digits)}%`;

export function duration(sec: number, parts = 2): string {
  const units: [string, number][] = [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
    ['s', 1],
  ];
  const out: string[] = [];
  let rest = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  for (const [label, step] of units) {
    const val = Math.floor(rest / step);
    if (val || (out.length > 0 && out.length < parts)) out.push(`${val}${label}`);
    rest -= val * step;
    if (out.length >= parts) break;
  }
  return out.join(' ') || '0s';
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
const dtf = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const tf = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function ago(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return iso;
  const diffSec = (ms - Date.now()) / 1000;
  const abs = Math.abs(diffSec);
  if (abs < 45) return diffSec < 0 ? 'just now' : 'in a moment';
  const [unit, scale]: [Intl.RelativeTimeFormatUnit, number] =
    abs < 3600
      ? ['minute', 60]
      : abs < 86400
        ? ['hour', 3600]
        : abs < 86400 * 30
          ? ['day', 86400]
          : ['month', 86400 * 30];
  return rtf.format(Math.round(diffSec / scale), unit);
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dtf.format(d);
}

export function time(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : tf.format(d);
}

export const tempTone = (t: number | null, warn = 45, crit = 55) =>
  t === null ? 'muted' : t >= crit ? 'danger' : t >= warn ? 'warn' : 'ok';

export const loadTone = (p: number) => (p >= 90 ? 'danger' : p >= 75 ? 'warn' : 'ok');

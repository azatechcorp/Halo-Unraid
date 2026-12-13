// Hardened 5-field POSIX cron parser, matcher, next-run calculator, and human formatter.
// Format: minute (0-59) hour (0-23) day-of-month (1-31) month (1-12) day-of-week (0-7, 0 & 7 = Sunday)

const RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseField(expr, [lo, hi], isDow = false) {
  const set = new Set();
  for (const part of expr.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`Bad cron field "${part}"`);
    let [a, b] = m[1] === '*' ? [lo, isDow ? 6 : hi] : m[1].split('-').map(Number);
    if (b === undefined) b = m[2] ? (isDow ? 6 : hi) : a;
    const step = m[2] ? Number(m[2]) : 1;
    if (a < lo || b > hi || a > b || step < 1) {
      throw new Error(`Cron value out of range in "${part}"`);
    }
    for (let v = a; v <= b; v += step) {
      set.add(isDow && v === 7 ? 0 : v);
    }
  }
  return set;
}

export function parseCron(expr) {
  const fields = String(expr ?? '').trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) throw new Error('Cron needs 5 fields: minute hour day month weekday');
  const [min, hour, dom, mon, dow] = fields.map((f, idx) => parseField(f, RANGES[idx], idx === 4));
  // Reject impossible calendar combinations like "0 0 31 2 *" upfront so nextRun never spins needlessly.
  const hasValidCalendarDay = [...mon].some((m) => [...dom].some((d) => d <= MAX_DAYS_PER_MONTH[m]));
  if (!hasValidCalendarDay) {
    throw new Error('Cron day-of-month never occurs in the selected month(s)');
  }
  const domAny = fields[2].startsWith('*');
  const dowAny = fields[4].startsWith('*');
  return { min, hour, dom, mon, dow, domAny, dowAny };
}

export function matches(parsed, date) {
  if (
    !parsed.min.has(date.getMinutes()) ||
    !parsed.hour.has(date.getHours()) ||
    !parsed.mon.has(date.getMonth() + 1)
  ) {
    return false;
  }
  const domOk = parsed.dom.has(date.getDate());
  const dowOk = parsed.dow.has(date.getDay());
  return parsed.domAny || parsed.dowAny ? domOk && dowOk : domOk || dowOk;
}

export function nextRun(expr, from = new Date()) {
  const c = parseCron(expr);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  // Scan up to 4 years (covers leap-day schedules like "0 0 29 2 *") using fast month/day/hour jumps.
  const limitMs = d.getTime() + 4 * 366 * 86_400_000;
  while (d.getTime() <= limitMs) {
    if (!c.mon.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    const domOk = c.dom.has(d.getDate());
    const dowOk = c.dow.has(d.getDay());
    const dayMatches = c.domAny || c.dowAny ? domOk && dowOk : domOk || dowOk;
    if (!dayMatches) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (c.min.has(d.getMinutes())) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

export function describeCron(expr) {
  if (typeof expr !== 'string') return 'Not scheduled';
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return `Cron: ${expr.trim()}`;
  const pad = (n) => String(n).padStart(2, '0');
  if (/^\d+$/.test(f[0]) && /^\d+$/.test(f[1])) {
    const m = Number(f[0]);
    const h = Number(f[1]);
    if (m <= 59 && h <= 23) {
      const t = `${pad(h)}:${pad(m)}`;
      if (f[2] === '*' && f[3] === '*' && f[4] === '*') return `Daily at ${t}`;
      if (f[2] === '*' && f[3] === '*' && /^[0-7]$/.test(f[4])) {
        return `Weekly · ${WEEKDAYS[Number(f[4]) % 7]} ${t}`;
      }
      if (/^\d+$/.test(f[2]) && Number(f[2]) >= 1 && Number(f[2]) <= 31 && f[3] === '*' && f[4] === '*') {
        return `Monthly · day ${f[2]} at ${t}`;
      }
    }
  }
  if (f[0] === '0' && /^\*\/\d+$/.test(f[1]) && f[2] === '*' && f[3] === '*' && f[4] === '*') {
    return `Every ${f[1].slice(2)} hours`;
  }
  return `Cron: ${expr.trim()}`;
}

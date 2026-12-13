// Real-time syslog tailing (/var/log/syslog, bounded 24 MiB window) and Unraid alerts.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { config } from './config.mjs';
import { HttpError, parseIni, readText } from './util.mjs';
import { gqlStatus, mutateFirst, query } from './unraid.mjs';

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const MAX_LOG_ITEMS = 25_000;
const SYSLOG_IDLE_EVICT_MS = 3 * 60_000;
const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };

let syslogCache = {
  file: '',
  key: '',
  ino: 0,
  size: 0,
  items: [],
  sources: [],
  seen: new Map(),
  sourceCounts: new Map(),
};
let syslogEvictTimer = null;

function touchSyslogCache() {
  clearTimeout(syslogEvictTimer);
  syslogEvictTimer = setTimeout(() => {
    syslogCache = {
      file: '',
      key: '',
      ino: 0,
      size: 0,
      items: [],
      sources: [],
      seen: new Map(),
      sourceCounts: new Map(),
    };
  }, SYSLOG_IDLE_EVICT_MS);
  syslogEvictTimer.unref?.();
}

function classifyLevel(source, msg) {
  if (/\b(error|fail(ed|ure)?|fatal|critical|panic|segfault|i\/o error|corrupt|call trace|oops)\b/i.test(msg)) {
    return 'error';
  }
  if (/\b(warn(ing)?|timed? ?out|retry|resetting|denied|invalid|unable|not responding|offline|degraded)\b/i.test(msg)) {
    return 'warn';
  }
  if (/\b(debug)\b/i.test(msg) || source === 'debug') return 'debug';
  return 'info';
}

function toIsoString(raw, fallback = new Date()) {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? fallback.toISOString() : raw.toISOString();
  if (raw === null || raw === undefined || raw === '') return fallback.toISOString();
  const str = String(raw).trim();
  const numeric = Number(str);
  const dt =
    str !== '' && Number.isFinite(numeric)
      ? new Date(Math.abs(numeric) < 1e11 ? numeric * 1000 : numeric)
      : new Date(str);
  return Number.isNaN(dt.getTime()) ? fallback.toISOString() : dt.toISOString();
}

export function parseSyslog(text, now = new Date()) {
  const out = [];
  let seq = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    let ts;
    let rest;
    let m;

    if ((m = line.match(/^(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\S+)\s+(.*)$/))) {
      const d = new Date(
        now.getFullYear(),
        MONTHS[m[1]] ?? 0,
        Number(m[2]),
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
      );
      if (d.getTime() - now.getTime() > 86_400_000) d.setFullYear(d.getFullYear() - 1);
      ts = toIsoString(d, now);
      rest = m[7];
    } else if ((m = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)\s+(\S+)\s+(.*)$/))) {
      ts = toIsoString(m[1], now);
      rest = m[3];
    } else {
      if (out.length > 0) {
        const prev = out[out.length - 1];
        const cont = line.trim();
        prev.message += `\n${cont}`;
        const contLv = classifyLevel(prev.source, cont);
        if (LEVEL_RANK[contLv] > LEVEL_RANK[prev.level]) prev.level = contLv;
      }
      continue;
    }

    const srcMatch = rest.match(/^([\w./@-]+?)(?:\[(\d+)\])?:\s?(.*)$/);
    const source = srcMatch ? srcMatch[1] : 'system';
    const message = srcMatch ? srcMatch[3] : rest;
    out.push({ id: `l${seq++}`, ts, source, level: classifyLevel(source, message), message });
  }
  return out.reverse();
}

async function loadSyslog() {
  let st;
  try {
    st = await fs.stat(config.syslogFile);
  } catch {
    throw new HttpError(
      503,
      `Syslog not found at ${config.syslogFile}. Mount /var/log into the container (see template).`,
    );
  }

  const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
  if (syslogCache.file === config.syslogFile && syslogCache.key === key) {
    touchSyslogCache();
    return syslogCache;
  }

  const fh = await fs.open(config.syslogFile, 'r');
  try {
    const canIncremental =
      syslogCache.file === config.syslogFile &&
      syslogCache.ino === st.ino &&
      st.ino !== 0 &&
      st.size > syslogCache.size &&
      st.size - syslogCache.size <= 2 * 1024 * 1024 &&
      syslogCache.items.length > 0;

    if (canIncremental) {
      const delta = st.size - syslogCache.size;
      const buf = Buffer.alloc(delta);
      let totalRead = 0;
      while (totalRead < delta) {
        const { bytesRead } = await fh.read(buf, totalRead, delta - totalRead, syslogCache.size + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const added = parseSyslog(buf.subarray(0, totalRead).toString('utf8'));
      const seen = syslogCache.seen;
      const sourceCounts = syslogCache.sourceCounts;
      for (let i = added.length - 1; i >= 0; i--) {
        const it = added[i];
        const digest = crypto
          .createHash('sha1')
          .update(`${it.ts}|${it.source}|${it.message}`)
          .digest('base64url')
          .slice(0, 16);
        const count = (seen.get(digest) ?? 0) + 1;
        seen.set(digest, count);
        it.id = count > 1 ? `${digest}-${count}` : digest;
        sourceCounts.set(it.source, (sourceCounts.get(it.source) ?? 0) + 1);
      }
      const nextItems = [...added, ...syslogCache.items];
      if (nextItems.length > MAX_LOG_ITEMS) nextItems.length = MAX_LOG_ITEMS;
      const sources = [...sourceCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 40)
        .map(([src]) => src);
      syslogCache = {
        file: config.syslogFile,
        key,
        ino: st.ino,
        size: st.size,
        items: nextItems,
        sources,
        seen,
        sourceCounts,
      };
      touchSyslogCache();
      return syslogCache;
    }

    // Release previous array before allocating the new full-tail buffer to halve peak heap
    syslogCache = {
      file: '',
      key: '',
      ino: 0,
      size: 0,
      items: [],
      sources: [],
      seen: new Map(),
      sourceCounts: new Map(),
    };

    const start = Math.max(0, st.size - MAX_TAIL_BYTES);
    const want = st.size - start;
    const buf = Buffer.alloc(want);
    let totalRead = 0;
    while (totalRead < want) {
      const { bytesRead } = await fh.read(buf, totalRead, want - totalRead, start + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let text = buf.subarray(0, totalRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }

    const parsed = parseSyslog(text);
    const items = parsed.length > MAX_LOG_ITEMS ? parsed.slice(0, MAX_LOG_ITEMS) : parsed;
    const seen = new Map();
    const sourceCounts = new Map();

    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const digest = crypto
        .createHash('sha1')
        .update(`${it.ts}|${it.source}|${it.message}`)
        .digest('base64url')
        .slice(0, 16);
      const count = (seen.get(digest) ?? 0) + 1;
      seen.set(digest, count);
      it.id = count > 1 ? `${digest}-${count}` : digest;
      sourceCounts.set(it.source, (sourceCounts.get(it.source) ?? 0) + 1);
    }

    const sources = [...sourceCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([src]) => src);

    syslogCache = {
      file: config.syslogFile,
      key,
      ino: st.ino,
      size: st.size,
      items,
      sources,
      seen,
      sourceCounts,
    };
    touchSyslogCache();
    return syslogCache;
  } finally {
    await fh.close();
  }
}

export async function getLogs({ level = 'all', source = 'all', q = '', cursor = 0, limit = 60 } = {}) {
  const { items, sources } = await loadSyslog();
  const needle = String(q ?? '').toLowerCase().trim();
  const filtered =
    level === 'all' && source === 'all' && !needle
      ? items
      : items.filter(
          (entry) =>
            (level === 'all' || entry.level === level) &&
            (source === 'all' || entry.source === source) &&
            (!needle ||
              entry.message.toLowerCase().includes(needle) ||
              entry.source.toLowerCase().includes(needle)),
        );

  const start = Math.max(0, Number(cursor) || 0);
  const pageSize = Math.min(500, Math.max(1, Number(limit) || 60));
  return {
    items: filtered.slice(start, start + pageSize),
    nextCursor: start + pageSize < filtered.length ? start + pageSize : null,
    total: filtered.length,
    sources,
  };
}

/* ------------------------------------------------------------------ Alerts */
const mapSeverity = (imp) => (/alert/i.test(imp ?? '') ? 'alert' : /warn/i.test(imp ?? '') ? 'warning' : 'info');
const ALERT_FIELDS = {
  id: 1,
  title: 1,
  subject: 1,
  description: 1,
  importance: 1,
  timestamp: 1,
  formattedTimestamp: 1,
  link: 1,
};

let alertsCache = { at: 0, p: null };
export const invalidateAlertsCache = () => {
  alertsCache = { at: 0, p: null };
};

async function fetchAlerts() {
  if (gqlStatus.configured) {
    const d = await query('notifications', {
      notifications: {
        'unread: list(filter: { type: UNREAD, offset: 0, limit: 100 })': ALERT_FIELDS,
        'archive: list(filter: { type: ARCHIVE, offset: 0, limit: 50 })': ALERT_FIELDS,
      },
    });
    const toAlert = (n, read) => ({
      id: n.id,
      ts: toIsoString(n.timestamp),
      severity: mapSeverity(n.importance),
      title: n.subject || n.title || 'Notification',
      detail: n.description ?? '',
      source: n.title ?? 'unRAID',
      read,
      link: n.link ?? null,
    });
    return [
      ...(d.notifications?.unread ?? []).map((n) => toAlert(n, false)),
      ...(d.notifications?.archive ?? []).map((n) => toAlert(n, true)),
    ].sort((a, b) => b.ts.localeCompare(a.ts));
  }

  const dir = process.env.NOTIFY_DIR ?? '/host/notifications/unread';
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.notify'));
  } catch {
    throw new HttpError(503, 'Notifications need the unRAID API (UNRAID_URL + UNRAID_API_KEY)');
  }
  const entries = await Promise.all(files.map(async (f) => [f, await readText(path.join(dir, f))]));
  return entries
    .filter(([, text]) => text !== null)
    .map(([file, text]) => {
      const n = parseIni(text);
      return {
        id: file,
        ts: toIsoString(n.timestamp),
        severity: mapSeverity(n.importance ?? ''),
        title: n.subject ?? n.event ?? file,
        detail: n.description ?? '',
        source: n.event ?? 'unRAID',
        read: false,
        link: n.link ?? null,
      };
    })
    .sort((a, b) => b.ts.localeCompare(a.ts));
}

export function listAlerts() {
  const now = Date.now();
  if (!alertsCache.p || now - alertsCache.at > 15_000) {
    const promise = fetchAlerts();
    alertsCache = { at: now, p: promise };
    promise.catch(() => {
      if (alertsCache.p === promise) invalidateAlertsCache();
    });
  }
  return alertsCache.p;
}

export async function markAlerts(ids) {
  if (!gqlStatus.configured) {
    throw new HttpError(503, 'Marking alerts read needs the unRAID API');
  }
  if (ids === 'all') {
    await mutateFirst([
      'mutation { archiveAll { unread { total } } }',
      'mutation { archiveAll { __typename } }',
      'mutation { notifications { archiveAll { __typename } } }',
    ]);
    invalidateAlertsCache();
    return;
  }
  if (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new HttpError(400, 'ids must be "all" or an array of up to 200 alert IDs');
  }
  for (const id of ids) {
    await mutateFirst(
      [
        'mutation($id: PrefixedID!) { archiveNotification(id: $id) { id } }',
        'mutation($id: String!) { archiveNotification(id: $id) { id } }',
        'mutation($id: ID!) { archiveNotification(id: $id) { id } }',
      ],
      { id },
    );
  }
  invalidateAlertsCache();
}

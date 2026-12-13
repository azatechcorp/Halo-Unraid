// Bounded, mutex-serialized JSONL audit log with 5 MiB rotation and multi-file readback.
import fs from 'node:fs/promises';
import { p } from './config.mjs';
import { createMutex, log } from './util.mjs';

const FILE = () => p.conf('audit.log');
const PREV_FILE = () => `${p.conf('audit.log')}.1`;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 20_000;
const CACHE_IDLE_EVICT_MS = 5 * 60_000;

const mutex = createMutex();
let cachedDir = null;
let auditCache = null; // Array<{ item, hay }> ordered newest-first
let evictTimer = null;

function touchAuditCache() {
  clearTimeout(evictTimer);
  evictTimer = setTimeout(() => {
    auditCache = null;
  }, CACHE_IDLE_EVICT_MS);
  evictTimer.unref?.();
}

function sanitizeValue(val, depth = 0) {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'number') return val;
  if (typeof val === 'string') return val.length > 500 ? `${val.slice(0, 500)}…` : val;
  if (depth >= 3) return String(val).slice(0, 200);
  if (Array.isArray(val)) return val.slice(0, 50).map((v) => sanitizeValue(v, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val).slice(0, 32)) {
      out[String(k).slice(0, 64)] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return String(val).slice(0, 200);
}

function sanitizeEntry(entry) {
  const clean = sanitizeValue(entry ?? {});
  const user = clean.user == null ? null : String(clean.user).slice(0, 120);
  return {
    ts: new Date().toISOString(),
    ...clean,
    user,
  };
}

function parseJsonl(text, out) {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      out.push({ item: JSON.parse(line), hay: line.toLowerCase() });
    } catch {
      // Skip malformed partial lines
    }
  }
}

async function ensureLoadedLocked() {
  const dir = p.conf();
  if (auditCache && cachedDir === dir) return auditCache;

  const chronological = [];
  const prevText = await fs.readFile(PREV_FILE(), 'utf8').catch(() => '');
  if (prevText) parseJsonl(prevText, chronological);
  const curText = await fs.readFile(FILE(), 'utf8').catch(() => '');
  if (curText) parseJsonl(curText, chronological);

  chronological.reverse();
  if (chronological.length > MAX_CACHE_ENTRIES) chronological.length = MAX_CACHE_ENTRIES;
  cachedDir = dir;
  auditCache = chronological;
  touchAuditCache();
  return auditCache;
}

export function audit(entry) {
  const item = sanitizeEntry(entry);
  const line = `${JSON.stringify(item)}\n`;
  return mutex(async () => {
    try {
      const dir = p.conf();
      if (cachedDir && cachedDir !== dir) auditCache = null;
      await fs.mkdir(dir, { recursive: true });
      const st = await fs.stat(FILE()).catch(() => null);
      if (st && st.size + Buffer.byteLength(line) > MAX_BYTES) {
        await fs.rename(FILE(), PREV_FILE()).catch(() => {});
        auditCache = null;
      }
      await fs.appendFile(FILE(), line, { mode: 0o600 });
      if (auditCache) {
        auditCache.unshift({ item, hay: line.toLowerCase() });
        if (auditCache.length > MAX_CACHE_ENTRIES) auditCache.length = MAX_CACHE_ENTRIES;
      }
    } catch (err) {
      log('audit write failed:', err.message);
    }
  });
}

export async function readAudit({ limit = 100, cursor = 0, q = '', user = '' } = {}) {
  return mutex(async () => {
    const all = await ensureLoadedLocked();
    touchAuditCache();
    const needle = String(q ?? '').trim().toLowerCase();
    const userFilter = String(user ?? '').trim();

    const matched = !userFilter && !needle
      ? all.map((e) => e.item)
      : all
          .filter((e) => (!userFilter || e.item.user === userFilter) && (!needle || e.hay.includes(needle)))
          .map((e) => e.item);

    const start = Math.max(0, Number(cursor) || 0);
    const pageSize = Math.min(500, Math.max(1, Number(limit) || 100));
    const items = matched.slice(start, start + pageSize);
    const nextCursor = start + pageSize < matched.length ? start + pageSize : null;
    return { items, nextCursor, total: matched.length };
  });
}

export function flushAudit() {
  return mutex(async () => {});
}

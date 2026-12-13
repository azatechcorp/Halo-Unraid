// Per-account synced preferences (dashboard section layout, custom links, app shortcut overrides & ordering).
import crypto from 'node:crypto';
import { p } from './config.mjs';
import { HttpError, createMutex, readJson, validateHttpUrl, writeJson } from './util.mjs';

const FILE = () => p.conf('prefs.json');
export const SECTIONS = ['apps', 'performance', 'services', 'storage', 'zfs', 'activity'];

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const mutex = createMutex();

function normalizeUserPrefs(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const order = [
    ...new Set([
      ...(Array.isArray(src.dashboard?.order) ? src.dashboard.order.filter((s) => SECTIONS.includes(s)) : []),
      ...SECTIONS,
    ]),
  ];
  const hidden = [
    ...new Set(Array.isArray(src.dashboard?.hidden) ? src.dashboard.hidden.filter((s) => SECTIONS.includes(s)) : []),
  ];
  const links = Array.isArray(src.links) ? src.links : [];
  const appOverrides = {};
  if (src.appOverrides && typeof src.appOverrides === 'object' && !Array.isArray(src.appOverrides)) {
    for (const [k, v] of Object.entries(src.appOverrides)) {
      if (!FORBIDDEN_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        appOverrides[k] = v;
      }
    }
  }
  const appOrder = Array.isArray(src.appOrder) ? src.appOrder.filter((x) => typeof x === 'string') : [];
  return { dashboard: { order, hidden }, links, appOverrides, appOrder };
}

export async function getPrefs(uid) {
  const all = await readJson(FILE(), {});
  return normalizeUserPrefs(Object.hasOwn(all, uid) ? all[uid] : undefined);
}

export function setPrefs(uid, patch) {
  if (!uid || FORBIDDEN_KEYS.has(String(uid))) throw new HttpError(400, 'Invalid user id');
  return mutex(async () => {
    const all = await readJson(FILE(), {});
    const cur = normalizeUserPrefs(Object.hasOwn(all, uid) ? all[uid] : undefined);

    if (patch?.dashboard && typeof patch.dashboard === 'object') {
      const order = Array.isArray(patch.dashboard.order)
        ? patch.dashboard.order.filter((s) => SECTIONS.includes(s))
        : cur.dashboard.order;
      const hidden = Array.isArray(patch.dashboard.hidden)
        ? patch.dashboard.hidden.filter((s) => SECTIONS.includes(s))
        : cur.dashboard.hidden;
      cur.dashboard = {
        order: [...new Set([...order, ...SECTIONS])],
        hidden: [...new Set(hidden)],
      };
    }

    if (patch?.links !== undefined) {
      if (!Array.isArray(patch.links) || patch.links.length > 48) {
        throw new HttpError(400, 'Up to 48 links are supported');
      }
      cur.links = patch.links.map((item) => {
        if (!item || typeof item !== 'object') throw new HttpError(400, 'Invalid link');
        const name = String(item.name ?? '').trim().slice(0, 40);
        if (!name) throw new HttpError(400, 'Every link needs a name');
        const url = validateHttpUrl(item.url, name);
        const icon = validateHttpUrl(item.icon, `${name} icon`, { optional: true, maxLen: 500 });
        const id = String(item.id ?? '').trim().slice(0, 40) || crypto.randomBytes(6).toString('hex');
        return {
          id,
          name,
          url,
          ...(icon ? { icon } : {}),
        };
      });
    }

    if (patch?.appOverrides !== undefined) {
      if (!patch.appOverrides || typeof patch.appOverrides !== 'object' || Array.isArray(patch.appOverrides)) {
        throw new HttpError(400, 'Invalid appOverrides');
      }
      const entries = Object.entries(patch.appOverrides);
      if (entries.length > 128) throw new HttpError(400, 'Too many app shortcut overrides');
      const clean = {};
      for (const [rawKey, val] of entries) {
        const key = String(rawKey ?? '').trim().slice(0, 128);
        if (!key || FORBIDDEN_KEYS.has(key) || !val || typeof val !== 'object' || Array.isArray(val)) continue;
        const name = String(val.name ?? '').trim().slice(0, 40);
        const url = validateHttpUrl(val.url, name || key, { optional: true });
        const icon = validateHttpUrl(val.icon, `${name || key} icon`, { optional: true, maxLen: 500 });
        const hidden = val.hidden === true;
        const entry = {};
        if (name) entry.name = name;
        if (url) entry.url = url;
        if (icon) entry.icon = icon;
        if (hidden) entry.hidden = true;
        if (Object.keys(entry).length > 0) clean[key] = entry;
      }
      cur.appOverrides = clean;
    }

    if (patch?.appOrder !== undefined) {
      if (!Array.isArray(patch.appOrder) || patch.appOrder.length > 128) {
        throw new HttpError(400, 'Invalid appOrder');
      }
      cur.appOrder = [
        ...new Set(
          patch.appOrder
            .filter((x) => typeof x === 'string')
            .map((x) => x.trim().slice(0, 160))
            .filter((x) => /^(ctr|link):.+/.test(x)),
        ),
      ];
    }

    all[uid] = cur;
    await writeJson(FILE(), all);
    return cur;
  });
}

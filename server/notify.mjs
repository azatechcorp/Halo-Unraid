// Multi-channel push notifications (ntfy, Discord, Gotify, Telegram, Webhook)
// with AES-256-GCM encrypted tokens at rest, per-source baseline learning, and anti-flap cooldowns.
import crypto from 'node:crypto';
import { config, p } from './config.mjs';
import { HttpError, classifyIpAddress, createMutex, log, readJson, writeJson } from './util.mjs';
import { decryptSecret, encryptSecret } from './vault.mjs';

const FILE = () => p.conf('notify.json');
export const CHANNEL_TYPES = ['ntfy', 'discord', 'gotify', 'telegram', 'webhook'];
export const DEFAULT_RULES = {
  unraidNotifications: true,
  diskHealth: true,
  diskTemp: true,
  arrayStopped: true,
  parityFinished: true,
  backupFailed: true,
  backupSucceeded: false,
  containerStopped: true,
  vmCrashed: true,
  cpuTemp: true,
  cpuTempLimit: 85,
  upsOnBattery: true,
  newSignIn: true,
  securityChanges: true,
  autoUpdate: false,
};

let store = { channels: [], rules: { ...DEFAULT_RULES } };
const recent = [];
const cooldown = new Map(); // key -> { firedAt, until }
const suppressed = new Map();
const storeMutex = createMutex();

async function hydrateChannel(raw) {
  const ch = { ...raw };
  if (ch.tokenEnc) {
    try {
      ch._token = await decryptSecret(ch.tokenEnc);
    } catch {
      ch._token = '';
    }
  } else if (typeof ch.token === 'string') {
    ch._token = ch.token;
    delete ch.token;
  } else {
    ch._token = '';
  }
  return ch;
}

async function serializeStore() {
  const channels = await Promise.all(
    store.channels.map(async (ch) => {
      const { _token, token, ...persisted } = ch;
      const secret = _token ?? token ?? '';
      persisted.tokenEnc = secret ? await encryptSecret(secret) : null;
      return persisted;
    }),
  );
  await writeJson(FILE(), { channels, rules: store.rules });
}

export async function initNotify(sources) {
  const saved = await readJson(FILE(), {});
  const loadedChannels = Array.isArray(saved.channels)
    ? await Promise.all(saved.channels.map(hydrateChannel))
    : [];
  store = {
    channels: loadedChannels,
    rules: { ...DEFAULT_RULES, ...(saved.rules ?? {}) },
  };
  if (Array.isArray(saved.channels) && saved.channels.some((c) => typeof c.token === 'string' && c.token)) {
    await serializeStore().catch(() => {});
  }
  const timer = setInterval(
    () => void evaluate(sources).catch((err) => log('notify rules:', err.message)),
    config.notifyIntervalMs,
  );
  timer.unref?.();
  void evaluate(sources).catch(() => {});
}

/* ---------------------------------------------------------------- Channels */
const maskToken = (tok) => (tok ? `••••${String(tok).slice(-4)}` : '');

function publicChannel(ch) {
  const tok = ch._token ?? '';
  const { _token, token, tokenEnc, ...pub } = ch;
  return { ...pub, tokenSet: Boolean(tok), tokenHint: maskToken(tok) };
}

export function getNotify() {
  return {
    channels: store.channels.map(publicChannel),
    rules: store.rules,
    recent: recent.slice(0, 25),
  };
}

function validChannelUrl(raw, label) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new HttpError(400, `${label}: enter a full address starting with https://`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, `${label}: only http and https are allowed`);
  }
  // Block cloud metadata / link-local / unspecified addresses while still permitting LAN/self-hosted targets
  const cls = classifyIpAddress(url.hostname);
  if (cls.valid && (cls.linkLocal || cls.unspecified)) {
    throw new HttpError(400, `${label}: link-local and metadata addresses are not allowed`);
  }
  return url.toString().replace(/\/$/, '');
}

function originOf(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

export function saveChannel(input) {
  return storeMutex(async () => {
    const type = String(input?.type ?? '');
    if (!CHANNEL_TYPES.includes(type)) throw new HttpError(400, 'Pick a channel type');
    const prevIdx = input?.id ? store.channels.findIndex((c) => c.id === input.id) : -1;
    const prev = prevIdx >= 0 ? store.channels[prevIdx] : null;
    if (input?.id && !prev) throw new HttpError(404, 'Channel not found');

    const ch = {
      id: prev?.id ?? crypto.randomUUID(),
      type,
      name: String(input?.name ?? '').trim().slice(0, 60) || type,
      enabled: input?.enabled !== false,
      minSeverity: ['info', 'warning', 'critical'].includes(input?.minSeverity) ? input.minSeverity : 'warning',
    };

    const sameType = Boolean(prev && prev.type === type);
    if (type === 'ntfy') {
      ch.server = validChannelUrl(input?.server || 'https://ntfy.sh', 'Server');
      ch.topic = String(input?.topic ?? '').trim();
      if (!/^[\w-]{1,64}$/.test(ch.topic)) {
        throw new HttpError(400, 'Topic: letters, digits, - or _ (pick something hard to guess)');
      }
    } else if (type === 'discord') {
      ch.url = validChannelUrl(input?.url ?? (sameType ? prev.url : undefined), 'Webhook URL');
    } else if (type === 'gotify') {
      ch.server = validChannelUrl(input?.server, 'Server');
    } else if (type === 'telegram') {
      ch.server = validChannelUrl(input?.server || 'https://api.telegram.org', 'Bot API');
      ch.chatId = String(input?.chatId ?? '').trim();
      if (!/^-?\d+$|^@\w+$/.test(ch.chatId)) {
        throw new HttpError(400, 'Chat ID: a number like 123456789 (or @channelname)');
      }
    } else if (type === 'webhook') {
      ch.url = validChannelUrl(input?.url ?? (sameType ? prev.url : undefined), 'URL');
    }

    const sameTarget = sameType && originOf(ch.server ?? ch.url ?? '') === originOf(prev.server ?? prev.url ?? '');
    if (input?.clearToken === true) {
      ch._token = '';
    } else if (input?.token === undefined || input?.token === '') {
      ch._token = sameTarget ? prev?._token ?? '' : '';
    } else {
      ch._token = String(input.token).trim();
    }

    if (type === 'gotify' && !ch._token) throw new HttpError(400, 'Gotify needs an application token');
    if (type === 'telegram') {
      if (!ch._token) throw new HttpError(400, 'Telegram needs a bot token from @BotFather');
      if (!/^[A-Za-z0-9:_-]{4,128}$/.test(ch._token)) {
        throw new HttpError(400, 'Telegram bot token contains invalid characters');
      }
    }

    if (sameTarget && prev) {
      if (prev.lastOkAt) ch.lastOkAt = prev.lastOkAt;
      if (prev.lastError) ch.lastError = prev.lastError;
      if (prev.lastErrorAt) ch.lastErrorAt = prev.lastErrorAt;
    }

    if (prevIdx >= 0) store.channels[prevIdx] = ch;
    else store.channels.push(ch);

    await serializeStore();
    return publicChannel(ch);
  });
}

export function deleteChannel(id) {
  return storeMutex(async () => {
    const prevLen = store.channels.length;
    store.channels = store.channels.filter((c) => c.id !== id);
    if (store.channels.length === prevLen) throw new HttpError(404, 'Channel not found');
    await serializeStore();
  });
}

export function setRules(patch) {
  return storeMutex(async () => {
    const next = { ...store.rules };
    for (const key of Object.keys(DEFAULT_RULES)) {
      if (!patch || !(key in patch)) continue;
      if (key === 'cpuTempLimit') {
        const v = Number(patch[key]);
        if (!(v >= 50 && v <= 110)) throw new HttpError(400, 'CPU temperature limit: 50–110 °C');
        next[key] = Math.round(v);
      } else {
        next[key] = Boolean(patch[key]);
      }
    }
    store.rules = next;
    await serializeStore();
    return store.rules;
  });
}

/* ---------------------------------------------------------------- Delivery */
const RANK = { info: 0, warning: 1, critical: 2 };
const COLOR = { info: 0x60a5fa, warning: 0xfbbf24, critical: 0xfb7185 };

function redactSecret(text, secret) {
  const s = String(text ?? '');
  if (!secret || secret.length < 4) return s;
  return s.replaceAll(secret, '[redacted]');
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const detail = await res
      .text()
      .then((t) => (t ? `: ${t.slice(0, 160)}` : ''))
      .catch(() => '');
    throw new Error(`${res.status} ${res.statusText}${detail}`);
  }
  await res.body?.cancel().catch(() => {});
}

async function deliverToChannel(ch, msg) {
  const { title, message, severity } = msg;
  const tok = ch._token ?? '';
  switch (ch.type) {
    case 'ntfy':
      return postJson(
        ch.server,
        {
          topic: ch.topic,
          title,
          message,
          priority: severity === 'critical' ? 5 : severity === 'warning' ? 4 : 3,
          tags: [
            severity === 'critical' ? 'rotating_light' : severity === 'warning' ? 'warning' : 'information_source',
          ],
        },
        tok ? { authorization: `Bearer ${tok}` } : {},
      );
    case 'discord':
      return postJson(ch.url, {
        username: 'Halo',
        embeds: [{ title, description: message, color: COLOR[severity], timestamp: new Date().toISOString() }],
      });
    case 'gotify':
      return postJson(
        `${ch.server}/message`,
        { title, message, priority: severity === 'critical' ? 8 : severity === 'warning' ? 5 : 2 },
        { 'x-gotify-key': tok },
      );
    case 'telegram':
      return postJson(`${ch.server}/bot${tok}/sendMessage`, {
        chat_id: ch.chatId,
        text: `${title}\n\n${message}`,
        disable_web_page_preview: true,
      });
    case 'webhook':
      return postJson(
        ch.url,
        { source: 'halo', title, message, severity, ts: new Date().toISOString() },
        tok ? { authorization: `Bearer ${tok}` } : {},
      );
    default:
      throw new Error('Unknown notification channel');
  }
}

export async function notify(msg, { force = false, channel } = {}) {
  const targets = channel
    ? [channel]
    : store.channels.filter((c) => c.enabled && RANK[msg.severity] >= RANK[c.minSeverity ?? 'warning']);
  const entry = { ...msg, ts: new Date().toISOString(), delivered: [], failed: [] };

  await Promise.all(
    targets.map(async (c) => {
      try {
        await deliverToChannel(c, msg);
        entry.delivered.push(c.name);
        c.lastOkAt = entry.ts;
        c.lastError = null;
      } catch (err) {
        const cleanErr = redactSecret(err.message, c._token);
        entry.failed.push(`${c.name}: ${cleanErr}`);
        c.lastError = cleanErr;
        c.lastErrorAt = entry.ts;
      }
    }),
  );

  if (targets.length > 0 || force) {
    recent.unshift(entry);
    recent.splice(50);
  }
  if (targets.length > 0) {
    await storeMutex(() => serializeStore()).catch(() => {});
  }
  return entry;
}

export async function testChannel(id) {
  const ch = store.channels.find((x) => x.id === id);
  if (!ch) throw new HttpError(404, 'Channel not found');
  const res = await notify(
    {
      title: 'Halo test notification',
      message: `If you can read this, ${ch.name} is set up correctly.`,
      severity: 'info',
      key: 'test',
    },
    { channel: ch, force: true },
  );
  if (res.failed.length > 0) {
    throw new HttpError(502, `Couldn’t deliver: ${res.failed[0].replace(/^[^:]+: /, '')}`);
  }
  return { ok: true };
}

export function event(rule, msg) {
  if (!store.rules[rule]) return;
  void notify(msg).catch(() => {});
}

export function suppress(key, ms = 3 * 60_000) {
  const now = Date.now();
  if (suppressed.size > 200) {
    for (const [k, exp] of suppressed) {
      if (exp < now) suppressed.delete(k);
    }
  }
  suppressed.set(key, now + ms);
}

export function isContainerSuppressed(id, name) {
  const now = Date.now();
  if ((suppressed.get('array') ?? 0) > now) return true;
  if (id && (suppressed.get(`ctr:${id}`) ?? 0) > now) return true;
  if (id && id.length > 12 && (suppressed.get(`ctr:${id.slice(0, 12)}`) ?? 0) > now) return true;
  if (name && (suppressed.get(`ctr:${name}`) ?? 0) > now) return true;
  return false;
}

/* ------------------------------------------------------------- Rule Engine */
const COOLDOWN_MS = 60 * 60_000;
const MIN_FLAP_COOLDOWN_MS = 10 * 60_000;

let prev = null;
let evaluating = false;

function fireRule(key, msg) {
  const now = Date.now();
  const state = cooldown.get(key);
  if (state && now < state.until) return;
  cooldown.set(key, { firedAt: now, until: now + COOLDOWN_MS });
  if (cooldown.size > 500) {
    for (const [k, v] of cooldown) {
      if (v.until < now) cooldown.delete(k);
    }
  }
  void notify({ ...msg, key }).catch((err) => log('notify failed:', err.message));
}

function clearRuleAfterFlapGuard(key) {
  const state = cooldown.get(key);
  if (!state) return;
  const now = Date.now();
  // Keep at least a 10-minute anti-flap guard so crash-looping containers or oscillating sensors cannot spam.
  const minUntil = state.firedAt + MIN_FLAP_COOLDOWN_MS;
  if (now >= minUntil) cooldown.delete(key);
  else if (state.until > minUntil) state.until = minUntil;
}

async function evaluate(src) {
  if (evaluating) return;
  if (!store.channels.some((c) => c.enabled)) {
    prev = null;
    return;
  }
  evaluating = true;
  try {
    const safeFetch = async (fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    };
    const [sys, arr, ctrs, vms, alerts, backups] = await Promise.all([
      safeFetch(src.system),
      safeFetch(src.array),
      safeFetch(src.containers),
      safeFetch(src.vms),
      safeFetch(src.alerts),
      safeFetch(src.backups),
    ]);

    const host = sys?.hostname ?? 'unRAID';
    const r = store.rules;

    if (!prev) {
      prev = {
        hasArray: Boolean(arr),
        hasCtrs: Boolean(ctrs),
        hasVms: Boolean(vms),
        hasAlerts: Boolean(alerts),
        hasBackups: Boolean(backups),
        hasUps: Boolean(sys && sys.ups != null),
        array: arr?.state ?? null,
        disks: arr ? new Map((arr.disks ?? []).map((d) => [d.id, d])) : new Map(),
        parityRunning: arr ? (arr.parity?.running ?? null) : null,
        ctrs: ctrs ? new Map(ctrs.map((c) => [c.id, { name: c.name, state: c.state }])) : new Map(),
        vms: vms ? new Map((vms.vms ?? []).map((v) => [v.name, v.state])) : new Map(),
        alertIds: alerts ? new Set(alerts.filter((a) => !a.read).map((a) => a.id)) : new Set(),
        backups: backups ? new Map(backups.map((b) => [b.id, { status: b.status, lastRun: b.lastRun }])) : new Map(),
        ups: sys?.ups?.onBattery ?? null,
      };
      return;
    }

    const next = {
      hasArray: prev.hasArray || Boolean(arr),
      hasCtrs: prev.hasCtrs || Boolean(ctrs),
      hasVms: prev.hasVms || Boolean(vms),
      hasAlerts: prev.hasAlerts || Boolean(alerts),
      hasBackups: prev.hasBackups || Boolean(backups),
      hasUps: prev.hasUps || Boolean(sys && sys.ups != null),
      array: arr ? (arr.state ?? null) : prev.array,
      disks: arr ? new Map((arr.disks ?? []).map((d) => [d.id, d])) : prev.disks,
      parityRunning: arr ? (arr.parity?.running ?? null) : prev.parityRunning,
      ctrs: ctrs ? new Map(ctrs.map((c) => [c.id, { name: c.name, state: c.state }])) : prev.ctrs,
      vms: vms ? new Map((vms.vms ?? []).map((v) => [v.name, v.state])) : prev.vms,
      alertIds: alerts ? new Set(alerts.filter((a) => !a.read).map((a) => a.id)) : prev.alertIds,
      backups: backups ? new Map(backups.map((b) => [b.id, { status: b.status, lastRun: b.lastRun }])) : prev.backups,
      ups: sys && sys.ups != null ? (sys.ups.onBattery ?? null) : prev.ups,
    };

    if (arr && prev.hasArray) {
      if (r.arrayStopped && next.array && prev.array) {
        if (prev.array === 'STARTED' && next.array !== 'STARTED' && !((suppressed.get('array') ?? 0) > Date.now())) {
          fireRule('array', {
            title: `${host}: array ${next.array.toLowerCase()}`,
            message: 'Shares, Docker and VMs are unavailable until the array is started again.',
            severity: 'critical',
          });
        }
        if (next.array === 'STARTED') clearRuleAfterFlapGuard('array');
      }

      for (const [id, d] of next.disks) {
        const before = prev.disks.get(id);
        if (!before) continue;
        if (r.diskHealth && d.health !== 'ok' && before.health === 'ok') {
          fireRule(`disk-health-${id}`, {
            title: `${host}: ${d.name} needs attention`,
            message: `${d.model} (${d.device}) — ${
              d.errors ? `${d.errors} read/write errors` : d.rawStatus !== 'DISK_OK' ? d.rawStatus : 'SMART reports a problem'
            }.`,
            severity: d.health === 'danger' ? 'critical' : 'warning',
          });
        }
        if (d.health === 'ok') clearRuleAfterFlapGuard(`disk-health-${id}`);

        if (r.diskTemp && d.temp !== null && d.temp >= d.critTemp && (before.temp ?? 0) < d.critTemp) {
          fireRule(`disk-temp-${id}`, {
            title: `${host}: ${d.name} is hot (${d.temp} °C)`,
            message: `Above its ${d.critTemp} °C limit. Check fans and airflow.`,
            severity: 'critical',
          });
        }
        if (d.temp !== null && d.temp < d.warnTemp) clearRuleAfterFlapGuard(`disk-temp-${id}`);
      }

      if (r.parityFinished && prev.parityRunning && next.parityRunning === false) {
        const last = arr.parity?.lastCheck;
        fireRule(`parity-${Date.now()}`, {
          title: `${host}: parity check finished`,
          message: last
            ? `${last.errors} errors · ${Math.round(last.durationSec / 3600)} h`
            : 'Check the Array page for the result.',
          severity: last?.errors ? 'warning' : 'info',
        });
      }
    }

    if (r.containerStopped && ctrs && prev.hasCtrs) {
      for (const [id, { name, state }] of next.ctrs) {
        const before = prev.ctrs.get(id)?.state;
        if (
          before === 'running' &&
          (state === 'exited' || state === 'dead') &&
          !isContainerSuppressed(id, name) &&
          next.array === 'STARTED'
        ) {
          fireRule(`ctr-${id}`, {
            title: `${host}: container ${name} stopped`,
            message: 'It was running and has exited. Open Docker → Logs to see why.',
            severity: 'warning',
          });
        }
        if (state === 'running') clearRuleAfterFlapGuard(`ctr-${id}`);
      }
    }

    if (r.vmCrashed && vms && prev.hasVms) {
      for (const [name, state] of next.vms) {
        if (state === 'crashed' && prev.vms.get(name) !== 'crashed') {
          fireRule(`vm-${name}`, {
            title: `${host}: VM ${name} crashed`,
            message: 'The virtual machine stopped unexpectedly.',
            severity: 'critical',
          });
        }
      }
    }

    if (r.unraidNotifications && alerts && prev.hasAlerts) {
      for (const a of alerts.filter((x) => !x.read && !prev.alertIds.has(x.id))) {
        if (a.severity === 'info') continue;
        fireRule(`unraid-${a.id}`, {
          title: `${host}: ${a.title}`,
          message: a.detail || a.source,
          severity: a.severity === 'alert' ? 'critical' : 'warning',
        });
      }
    }

    if (backups && prev.hasBackups) {
      for (const [id, b] of next.backups) {
        const before = prev.backups.get(id);
        if (!before || b.lastRun === before.lastRun) continue;
        const job = backups.find((x) => x.id === id);
        if (!job) continue;
        if (b.status === 'failed' && r.backupFailed) {
          fireRule(`backup-${id}-${b.lastRun}`, {
            title: `${host}: backup failed — ${job.name}`,
            message: job.lastError ?? 'See Backups for details.',
            severity: 'critical',
          });
        }
        if (b.status === 'success' && r.backupSucceeded) {
          fireRule(`backup-${id}-${b.lastRun}`, {
            title: `${host}: backup finished — ${job.name}`,
            message: `${job.source} → ${job.destination}`,
            severity: 'info',
          });
        }
      }
    }

    if (r.cpuTemp && sys?.cpu?.temp != null) {
      if (sys.cpu.temp >= r.cpuTempLimit) {
        fireRule('cpu-temp', {
          title: `${host}: CPU at ${Math.round(sys.cpu.temp)} °C`,
          message: `Above your ${r.cpuTempLimit} °C limit.`,
          severity: 'critical',
        });
      } else if (sys.cpu.temp < r.cpuTempLimit - 5) {
        clearRuleAfterFlapGuard('cpu-temp');
      }
    }

    if (r.upsOnBattery && sys && prev.hasUps && next.ups !== null && prev.ups !== null) {
      if (next.ups && !prev.ups) {
        fireRule('ups', {
          title: `${host}: running on battery`,
          message: `UPS at ${Math.round(sys.ups?.charge ?? 0)}% · about ${Math.round(sys.ups?.runtimeMin ?? 0)} min left.`,
          severity: 'critical',
        });
      }
      if (!next.ups && prev.ups) {
        cooldown.delete('ups');
        fireRule(`ups-back-${Date.now()}`, {
          title: `${host}: power restored`,
          message: 'The UPS is back on mains power.',
          severity: 'warning',
        });
      }
    }

    prev = next;
  } finally {
    evaluating = false;
  }
}

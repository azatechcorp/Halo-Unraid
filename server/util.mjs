// Shared server utilities: HTTP helpers, atomic persistence, INI parser, proxy/IP resolution, and concurrency locks.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { config } from './config.mjs';

export class HttpError extends Error {
  constructor(status, message, extra = undefined, options = undefined) {
    super(message, options);
    this.name = 'HttpError';
    this.status = status;
    this.extra = extra;
  }
}

export class Ring {
  constructor(limit = 90) {
    this.limit = limit;
    this.buf = [];
  }
  push(value) {
    const v = Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
    this.buf.push(v);
    if (this.buf.length > this.limit) this.buf.shift();
  }
  get values() {
    return this.buf;
  }
  get last() {
    return this.buf.length ? this.buf[this.buf.length - 1] : 0;
  }
}

export function num(value, fallback = 0) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URL');
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SERVER_LOG_LIMIT = 250;
const serverLogs = [];

export function log(...args) {
  const stamp = new Date().toISOString();
  console.log(`[halo ${stamp}]`, ...args);
  const message = args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
  serverLogs.push({ ts: stamp, message: message.slice(0, 1000) });
  if (serverLogs.length > SERVER_LOG_LIMIT) serverLogs.shift();
}

export function getServerLogs(limit = 150) {
  const n = Math.max(1, Math.min(SERVER_LOG_LIMIT, Number(limit) || 150));
  return serverLogs.slice(-n).reverse();
}

/**
 * Checks whether a path or socket exists.
 * On Windows named pipes (\\?\pipe\foo or \\.\pipe\foo), calling fs.existsSync / statSync opens
 * a client handle that triggers spurious socket connections on net.Server; listing \\.\pipe avoids connecting.
 */
export function exists(target) {
  if (!target || typeof target !== 'string') return false;
  const pipeMatch = /^\\\\[?.]\\pipe\\(.+)$/i.exec(target);
  if (pipeMatch && process.platform === 'win32') {
    const want = pipeMatch[1].toLowerCase();
    try {
      return fs.readdirSync('\\\\.\\pipe\\').some((name) => name.toLowerCase() === want);
    } catch {
      return fs.existsSync(target);
    }
  }
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

export async function readText(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export async function readJson(file, fallback) {
  const raw = await readText(file);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const writeQueues = new Map();

/** Serialized atomic JSON file writer (mode 0o600, rename-over-target). */
export function writeJson(file, data) {
  const payload = JSON.stringify(data, null, 2) + '\n';
  const prev = writeQueues.get(file) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const dir = path.dirname(file);
      await fsp.mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        await fsp.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        await fsp.rename(tmp, file);
      } catch (err) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    });
  const tracked = next.finally(() => {
    if (writeQueues.get(file) === tracked) writeQueues.delete(file);
  });
  writeQueues.set(file, tracked);
  return next;
}

/** Await all in-flight atomic JSON writes during graceful shutdown. */
export async function flushWrites() {
  await Promise.allSettled([...writeQueues.values()]);
}

/** Lightweight FIFO async mutex for critical sections (e.g., initial setup, disk ack mutations, audit cache). */
export function createMutex() {
  let tail = Promise.resolve();
  return function runExclusive(fn) {
    const result = tail.then(fn, fn);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}

/** Bounded concurrency semaphore (e.g., capping concurrent KDF / Worker executions). */
export function createSemaphore(limit = 4) {
  const max = Math.max(1, Number(limit) || 1);
  let active = 0;
  const queue = [];
  return function runLimited(fn) {
    return new Promise((resolve, reject) => {
      const start = () => {
        active++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active--;
            const next = queue.shift();
            if (next) next();
          });
      };
      if (active < max) start();
      else queue.push(start);
    });
  };
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Parses Unraid .ini and .cfg files (supports both [section] blocks and top-level key="value" lines). */
export function parseIni(text) {
  const root = Object.create(null);
  if (!text) return root;
  let current = root;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const sec = line.slice(1, -1).trim().replace(/^["']|["']$/g, '');
      if (!sec || UNSAFE_KEYS.has(sec)) {
        current = Object.create(null);
        continue;
      }
      current = root[sec] && typeof root[sec] === 'object' ? root[sec] : (root[sec] = Object.create(null));
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || UNSAFE_KEYS.has(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    current[key] = val;
  }
  return root;
}

/** Reads and parses a JSON request body with both byte-size and time deadlines (defeating Slowloris body holds). */
export function readBody(req, maxBytes = 1_000_000, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      req.destroy();
      finish(new HttpError(408, 'Request body timed out'));
    }, timeoutMs);
    timer.unref?.();

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        finish(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (total === 0) return finish(null, {});
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish(null, {});
      try {
        const parsed = JSON.parse(text);
        finish(null, parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        finish(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('aborted', () => finish(new HttpError(400, 'Request aborted')));
    req.on('close', () => {
      if (!settled && !req.complete) finish(new HttpError(400, 'Connection closed'));
    });
    req.on('error', (err) => finish(new HttpError(400, err.message)));
  });
}

/** Extracts all cookie values matching `name` from a request or raw Cookie header string. */
export function getCookieValues(reqOrHeader, name) {
  const header =
    typeof reqOrHeader === 'string' ? reqOrHeader : String(reqOrHeader?.headers?.cookie ?? '');
  if (!header) return [];
  const prefix = `${name}=`;
  const values = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const val = trimmed.slice(prefix.length).trim();
    if (val) values.push(val);
  }
  return values;
}

export function hasCookie(reqOrHeader, name) {
  const header =
    typeof reqOrHeader === 'string' ? reqOrHeader : String(reqOrHeader?.headers?.cookie ?? '');
  if (!header) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|;\\s*)${escaped}=`).test(header);
}

/** Proxy & client IP resolution. Loopback is trusted (in-container Tailscale Serve); external proxies require TRUST_PROXY. */
export const isLoopback = (addr) => /^(127\.|::1$)/.test(String(addr ?? ''));
export const directIp = (req) => String(req?.socket?.remoteAddress ?? '?').replace(/^::ffff:/, '');
export const isProxied = (req) => config.trustProxy || isLoopback(directIp(req));

export function clientIp(req) {
  const direct = directIp(req);
  if (!isProxied(req)) return direct;
  const xff = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (xff.length > 0) {
    // Strip configured trusted hops from the right to defeat spoofed leftmost X-Forwarded-For entries.
    const idx = Math.max(0, xff.length - config.trustedProxyHops);
    return xff[idx];
  }
  const realIp = String(req.headers['x-real-ip'] ?? '').trim();
  return realIp || direct;
}

export function viaHttps(req) {
  if (req?.socket?.encrypted) return true;
  if (!isProxied(req)) return false;
  const proto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const effective = proto.length ? proto[Math.max(0, proto.length - config.trustedProxyHops)] : '';
  return /^https$/i.test(effective);
}

export function effectiveHost(req) {
  if (isProxied(req) && req.headers['x-forwarded-host']) {
    const hosts = String(req.headers['x-forwarded-host'])
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (hosts.length > 0) {
      const idx = Math.max(0, hosts.length - config.trustedProxyHops);
      return hosts[idx].toLowerCase();
    }
  }
  return String(req.headers.host || '').split(',')[0].trim().toLowerCase();
}

export function withHsts(req, headers) {
  if (!config.secureCookies && !viaHttps(req)) return headers;
  return {
    ...headers,
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
  };
}

export const BASE_SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'SAMEORIGIN',
  'cross-origin-opener-policy': 'same-origin-allow-popups',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

export function buildCsp({ nonce = null, extraScriptHashes = [], scriptExtras = [] } = {}) {
  const scriptTokens = ["'self'"];
  if (nonce) scriptTokens.push(`'nonce-${String(nonce).replace(/^'+|'+$/g, '')}'`);
  for (const token of [...extraScriptHashes, ...scriptExtras]) {
    const clean = String(token ?? '').trim().replace(/^'+|'+$/g, '');
    if (clean) scriptTokens.push(`'${clean}'`);
  }
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https: http:",
    `script-src ${scriptTokens.join(' ')}`,
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'self'",
  ].join('; ');
}

export const API_SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

const gzipAsync = (buf) =>
  new Promise((resolve, reject) =>
    zlib.gzip(buf, { level: 1 }, (err, out) => (err ? reject(err) : resolve(out))),
  );

export async function sendJson(req, res, status, payload, extraHeaders = {}) {
  const isHead = req?.method === 'HEAD';
  if (status === 204) {
    res.writeHead(204, { ...API_SEC_HEADERS, 'cache-control': 'no-store', ...extraHeaders });
    res.end();
    return;
  }
  const json = JSON.stringify(payload);
  const rawBuf = Buffer.from(json, 'utf8');
  const headers = {
    ...API_SEC_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  };
  const acceptEnc = String(req?.headers?.['accept-encoding'] ?? '');
  if (rawBuf.length > 2048 && !headers['content-encoding'] && /\bgzip\b/.test(acceptEnc)) {
    const compressed =
      rawBuf.length <= 32_768 ? zlib.gzipSync(rawBuf, { level: 1 }) : await gzipAsync(rawBuf);
    headers['content-encoding'] = 'gzip';
    headers.vary = 'accept-encoding';
    headers['content-length'] = compressed.length;
    res.writeHead(status, headers);
    res.end(isHead ? undefined : compressed);
    return;
  }
  headers['content-length'] = rawBuf.length;
  res.writeHead(status, headers);
  res.end(isHead ? undefined : rawBuf);
}

export function validateHttpUrl(raw, labelOrOpts = {}, maybeOpts = undefined) {
  const hasLabel = typeof labelOrOpts === 'string';
  const label = hasLabel ? labelOrOpts : '';
  const opts = (hasLabel ? maybeOpts : labelOrOpts) ?? {};
  const maxLen = opts.maxLen ?? 1024;
  const optional = Boolean(opts.optional);
  const prefix = label ? `${label}: ` : '';

  const s = String(raw ?? '').trim();
  if (!s) {
    if (optional) return undefined;
    throw new HttpError(400, `${prefix}Enter a valid http:// or https:// URL`);
  }
  if (s.length > maxLen) {
    throw new HttpError(400, `${prefix}URL is too long (max ${maxLen} characters)`);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new HttpError(400, `${prefix}Enter a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, `${prefix}Only http:// and https:// URLs are allowed`);
  }
  if (!parsed.hostname) throw new HttpError(400, `${prefix}URL is missing a hostname`);
  return parsed.toString();
}

/**
 * Classifies an IPv4/IPv6 address (including IPv4-mapped IPv6 like ::ffff:127.0.0.1 or ::ffff:7f00:1)
 * for outbound SSRF defenses.
 */
export function classifyIpAddress(rawIp) {
  let s = String(rawIp ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);

  // Extract IPv4 from IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:yyyy)
  const mappedDot = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (mappedDot) s = mappedDot[1];
  else {
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      s = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return { valid: false };
    const linkLocal = a === 169 && b === 254;
    const unspecified = a === 0;
    const loopback = a === 127;
    const rfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    const cgnat = a === 100 && b >= 64 && b <= 127;
    const multicast = a >= 224;
    return {
      valid: true,
      family: 4,
      linkLocal,
      unspecified,
      loopback,
      private: loopback || rfc1918 || linkLocal || unspecified || cgnat || multicast,
    };
  }

  if (s.includes(':')) {
    const loopback = s === '::1' || s === '0:0:0:0:0:0:0:1';
    const unspecified = s === '::' || s === '0:0:0:0:0:0:0:0';
    const firstWord = s.split(':')[0] || '0';
    const linkLocal = /^fe[89ab]/i.test(firstWord);
    const ula = /^f[cd]/i.test(firstWord);
    const multicast = /^ff/i.test(firstWord);
    return {
      valid: true,
      family: 6,
      linkLocal,
      unspecified,
      loopback,
      private: loopback || unspecified || linkLocal || ula || multicast,
    };
  }

  return { valid: false };
}

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:PASS|PASSWORD|PASSWD|PWD|SECRET|TOKEN|KEY|AUTH|CREDENTIAL|PRIVATE|COOKIE|SESSION|SIGNING|SALT|JWT|BEARER|CERT|PEM|APIKEY|API_KEY)(?:$|_)|(?:DATABASE|POSTGRES|MYSQL|MONGO|REDIS|AMQP|SMTP|LDAP)_(?:URL|URI|DSN)/i;

export function isSensitiveEnvKey(key) {
  return SENSITIVE_ENV_KEY_RE.test(String(key ?? '').trim());
}

/** Redacts values of sensitive KEY=VALUE entries in a Docker Env array for non-admin sessions. */
export function redactEnvList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((entry) => {
    const s = String(entry ?? '');
    const eq = s.indexOf('=');
    if (eq <= 0) return s;
    const k = s.slice(0, eq);
    const v = s.slice(eq + 1);
    if (!v) return s;
    return isSensitiveEnvKey(k) ? `${k}=[redacted]` : s;
  });
}

/** Masks all non-empty values in a .env file while preserving keys and comments. */
export function redactDotEnv(text) {
  if (!text) return '';
  const out = [];
  let inQuote = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (inQuote) {
      out.push('[redacted]');
      if (line.includes(inQuote)) inQuote = null;
      continue;
    }
    const m = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=)(.*)$/.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const val = m[2].trim();
    if (!val) {
      out.push(line);
      continue;
    }
    if ((val.startsWith('"') && !val.slice(1).includes('"')) || (val.startsWith("'") && !val.slice(1).includes("'"))) {
      inQuote = val[0];
    }
    out.push(`${m[1]}[redacted]`);
  }
  return out.join('\n');
}

let cachedConfigIdentity = null;

async function getConfigDirIdentity() {
  const raw = path.resolve(config.configDir);
  if (cachedConfigIdentity?.raw === raw && Date.now() - cachedConfigIdentity.at < 30_000) {
    return cachedConfigIdentity;
  }
  const real = await fsp.realpath(raw).catch(() => raw);
  const st = await fsp.stat(real, { bigint: true }).catch(() => null);
  cachedConfigIdentity = {
    raw,
    real,
    dev: st?.dev ?? null,
    ino: st && st.ino !== 0n ? st.ino : null,
    at: Date.now(),
  };
  return cachedConfigIdentity;
}

function isSameOrInsidePath(base, target) {
  const a = process.platform === 'win32' ? base.toLowerCase() : base;
  const b = process.platform === 'win32' ? target.toLowerCase() : target;
  return b === a || b.startsWith(a + path.sep);
}

/**
 * Returns true if `targetAbs` resolves to or inside Halo's own CONFIG_DIR — including
 * across Linux bind-mounts (e.g. /mnt/user/appdata/halo mounted as /config) via (dev, ino) matching.
 */
export async function isProtectedConfigPath(targetAbs) {
  const id = await getConfigDirIdentity();
  const realTarget = await fsp.realpath(targetAbs).catch(() => path.resolve(targetAbs));
  if (isSameOrInsidePath(id.real, realTarget) || isSameOrInsidePath(id.raw, path.resolve(targetAbs))) {
    return true;
  }
  if (id.dev !== null && id.ino !== null) {
    let cur = realTarget;
    for (let depth = 0; depth < 40; depth++) {
      const st = await fsp.stat(cur, { bigint: true }).catch(() => null);
      if (st && st.dev === id.dev && st.ino === id.ino) return true;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return false;
}

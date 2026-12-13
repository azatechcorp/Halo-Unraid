// Unraid SSH client: interactive PTY over WebSocket, AES-256-GCM encrypted profile
// via server/vault.mjs, TOFU host-key verification, and allowlisted maintenance execution.
import crypto from 'node:crypto';
import { Client } from 'ssh2';
import { config, p } from './config.mjs';
import { HttpError, createMutex, log, readJson, writeJson } from './util.mjs';
import { decryptSecret, encryptSecret } from './vault.mjs';
import * as auth from './auth.mjs';
import { bridgeWsStream, verifyWsOrigin, writeWsAccept } from './ws.mjs';

const PROFILE_FILE = () => p.conf('ssh.json');
const TICKET_TTL_MS = 60_000;
const MAX_SESSIONS = 12;

const sessions = new Map();
const tickets = new Map();
const profileMutex = createMutex();

export function defaultSshHost() {
  if (!config.unraidUrl) return '';
  try {
    return new URL(config.unraidUrl).hostname;
  } catch {
    return '';
  }
}

async function loadRawProfile() {
  const raw = await readJson(PROFILE_FILE(), {});
  return {
    host: typeof raw.host === 'string' ? raw.host : defaultSshHost(),
    port: Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535 ? raw.port : 22,
    username: typeof raw.username === 'string' && raw.username ? raw.username : 'root',
    authType: raw.authType === 'key' ? 'key' : 'password',
    saveCredentials: Boolean(raw.saveCredentials),
    passwordEnc: typeof raw.passwordEnc === 'string' ? raw.passwordEnc : '',
    privateKeyEnc: typeof raw.privateKeyEnc === 'string' ? raw.privateKeyEnc : '',
    passphraseEnc: typeof raw.passphraseEnc === 'string' ? raw.passphraseEnc : '',
    trustedFingerprints:
      raw.trustedFingerprints && typeof raw.trustedFingerprints === 'object' && !Array.isArray(raw.trustedFingerprints)
        ? raw.trustedFingerprints
        : {},
  };
}

export async function getSshProfile() {
  const raw = await loadRawProfile();
  const hostKey = raw.host ? `${raw.host}:${raw.port}` : '';
  return {
    host: raw.host,
    port: raw.port,
    username: raw.username,
    authType: raw.authType,
    saveCredentials: raw.saveCredentials,
    hasPassword: Boolean(raw.passwordEnc),
    hasPrivateKey: Boolean(raw.privateKeyEnc),
    hasPassphrase: Boolean(raw.passphraseEnc),
    trustedFingerprint: hostKey ? raw.trustedFingerprints[hostKey] ?? null : null,
    trustedFingerprints: raw.trustedFingerprints,
    defaultHost: defaultSshHost(),
    activeSessions: sessions.size,
  };
}

export async function hasSavedSshCredentials() {
  const raw = await loadRawProfile();
  if (!raw.host || !raw.username || !raw.saveCredentials) return false;
  return raw.authType === 'key' ? Boolean(raw.privateKeyEnc) : Boolean(raw.passwordEnc);
}

function cleanHost(h) {
  const s = String(h ?? '').trim();
  if (!s || s.length > 253 || !/^[a-zA-Z0-9._:\[\]-]+$/.test(s)) {
    throw new HttpError(400, 'Enter a valid SSH hostname or IP address');
  }
  return s.replace(/^\[|\]$/g, '');
}

function cleanPort(v) {
  const n = Number(v ?? 22);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new HttpError(400, 'SSH port must be between 1 and 65535');
  }
  return n;
}

function cleanUser(u) {
  const s = String(u ?? 'root').trim();
  if (!s || s.length > 64 || !/^[a-zA-Z0-9_.-]+$/.test(s)) {
    throw new HttpError(400, 'Enter a valid SSH username');
  }
  return s;
}

export function saveSshProfile(input = {}) {
  return profileMutex(async () => {
    const cur = await loadRawProfile();
    const next = { ...cur, trustedFingerprints: { ...cur.trustedFingerprints } };
    if (input.host !== undefined) next.host = input.host ? cleanHost(input.host) : '';
    if (input.port !== undefined) next.port = cleanPort(input.port);
    if (input.username !== undefined) next.username = cleanUser(input.username);
    if (input.authType !== undefined) next.authType = input.authType === 'key' ? 'key' : 'password';
    if (input.saveCredentials !== undefined) next.saveCredentials = Boolean(input.saveCredentials);

    if (!next.saveCredentials || input.clearCredentials) {
      next.passwordEnc = '';
      next.privateKeyEnc = '';
      next.passphraseEnc = '';
    } else {
      if (typeof input.password === 'string' && input.password.length > 0) {
        next.passwordEnc = await encryptSecret(input.password);
      }
      if (typeof input.privateKey === 'string' && input.privateKey.trim().length > 0) {
        next.privateKeyEnc = await encryptSecret(input.privateKey.trim());
      }
      if (typeof input.passphrase === 'string') {
        next.passphraseEnc = input.passphrase.length > 0 ? await encryptSecret(input.passphrase) : '';
      }
    }

    if (input.clearHostKey) {
      if (input.clearHostKey === 'all') next.trustedFingerprints = {};
      else delete next.trustedFingerprints[String(input.clearHostKey)];
    }

    await writeJson(PROFILE_FILE(), next);
    return getSshProfile();
  });
}

function rememberHostKey(host, port, fingerprint) {
  return profileMutex(async () => {
    const cur = await loadRawProfile();
    const key = `${host}:${port}`;
    if (cur.trustedFingerprints[key] === fingerprint) return;
    cur.trustedFingerprints[key] = fingerprint;
    await writeJson(PROFILE_FILE(), cur);
  });
}

async function resolveConnectParams(opts = {}) {
  const saved = await loadRawProfile();
  const host = cleanHost(opts.host !== undefined && opts.host !== '' ? opts.host : saved.host);
  const port = cleanPort(opts.port !== undefined ? opts.port : saved.port);
  const username = cleanUser(opts.username !== undefined && opts.username !== '' ? opts.username : saved.username);
  const authType = opts.authType ? (opts.authType === 'key' ? 'key' : 'password') : saved.authType;

  let password = typeof opts.password === 'string' && opts.password.length > 0 ? opts.password : '';
  let privateKey =
    typeof opts.privateKey === 'string' && opts.privateKey.trim().length > 0 ? opts.privateKey.trim() : '';
  let passphrase = typeof opts.passphrase === 'string' && opts.passphrase.length > 0 ? opts.passphrase : '';

  // Only reuse saved encrypted credentials when connecting to the exact saved host/port/username
  // to prevent credential exfiltration via host/port override.
  const sameSavedTarget =
    Boolean(saved.host) &&
    host.toLowerCase() === saved.host.toLowerCase() &&
    port === saved.port &&
    username === saved.username;

  if (authType === 'password' && !password && saved.passwordEnc && sameSavedTarget) {
    password = await decryptSecret(saved.passwordEnc);
  }
  if (authType === 'key' && sameSavedTarget) {
    if (!privateKey && saved.privateKeyEnc) privateKey = await decryptSecret(saved.privateKeyEnc);
    if (!passphrase && saved.passphraseEnc) passphrase = await decryptSecret(saved.passphraseEnc);
  }

  if (authType === 'password' && !password) {
    throw new HttpError(400, 'Enter the SSH password (or save one in the connection profile)');
  }
  if (authType === 'key' && !privateKey) {
    throw new HttpError(400, 'Paste an SSH private key (or save one in the connection profile)');
  }

  const expectedFp = saved.trustedFingerprints[`${host}:${port}`] ?? null;
  return { host, port, username, authType, password, privateKey, passphrase, expectedFp };
}

function openSshClient(params, { acceptHostKey = '', timeoutMs = 12_000 } = {}) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let fingerprint = '';
    let hostMismatch = null;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          client.destroy();
        } catch {
          // Ignore
        }
        reject(err);
      } else {
        resolve(val);
      }
    };

    const timer = setTimeout(() => {
      finish(new HttpError(504, `SSH connection to ${params.host}:${params.port} timed out`));
    }, timeoutMs);

    client.on('keyboard-interactive', (_name, _instr, _lang, prompts, cb) => {
      if (params.authType === 'password' && params.password) {
        cb(prompts.map(() => params.password));
      } else {
        cb([]);
      }
    });

    client.on('ready', () => finish(null, { client, fingerprint }));
    client.on('error', (err) => {
      if (hostMismatch) {
        return finish(
          new HttpError(409, 'SSH host key has changed — verify the server fingerprint before continuing', {
            code: 'host_key_mismatch',
            expected: hostMismatch.expected,
            actual: hostMismatch.actual,
            host: `${params.host}:${params.port}`,
          }),
        );
      }
      const msg =
        err?.level === 'client-authentication'
          ? 'SSH authentication failed — check your username, password, or private key'
          : err?.code === 'ECONNREFUSED'
            ? `Connection refused by ${params.host}:${params.port} — check that SSH is enabled in unRAID Management Access`
            : err?.code === 'EHOSTUNREACH' || err?.code === 'ENETUNREACH'
              ? `Cannot reach ${params.host}:${params.port}`
              : `SSH error: ${err?.message ?? 'connection failed'}`;
      finish(new HttpError(err?.level === 'client-authentication' ? 401 : 502, msg));
    });
    client.on('close', () => {
      if (!settled) finish(new HttpError(502, 'SSH connection closed before authentication completed'));
    });

    const cfg = {
      host: params.host,
      port: params.port,
      username: params.username,
      readyTimeout: timeoutMs,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 4,
      hostHash: 'sha256',
      hostVerifier: (hexHash) => {
        fingerprint = `SHA256:${Buffer.from(hexHash, 'hex').toString('base64').replace(/=+$/, '')}`;
        if (params.expectedFp && params.expectedFp !== fingerprint && acceptHostKey !== fingerprint) {
          hostMismatch = { expected: params.expectedFp, actual: fingerprint };
          return false;
        }
        return true;
      },
    };
    if (params.authType === 'key') {
      cfg.privateKey = params.privateKey;
      if (params.passphrase) cfg.passphrase = params.passphrase;
    } else {
      cfg.password = params.password;
      cfg.tryKeyboard = true;
    }

    try {
      client.connect(cfg);
    } catch (err) {
      finish(new HttpError(400, `Invalid SSH configuration: ${err.message}`));
    }
  });
}

function cleanupSession(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  sessions.delete(sessionId);
  if (s.gcTimer) clearTimeout(s.gcTimer);
  try {
    s.stream?.close?.();
  } catch {
    // Ignore
  }
  try {
    s.client?.end?.();
  } catch {
    // Ignore
  }
  try {
    s.client?.destroy?.();
  } catch {
    // Ignore
  }
}

export async function connectSsh(opts = {}, sessionKey = null) {
  if (sessions.size >= MAX_SESSIONS) {
    throw new HttpError(429, `Too many open SSH sessions (max ${MAX_SESSIONS}). Close an existing session first.`);
  }
  const params = await resolveConnectParams(opts);
  const cols = Math.min(400, Math.max(20, Math.floor(Number(opts.cols) || 100)));
  const rows = Math.min(200, Math.max(8, Math.floor(Number(opts.rows) || 30)));

  const { client, fingerprint } = await openSshClient(params, {
    acceptHostKey: String(opts.acceptHostKey ?? ''),
  });
  if (fingerprint) await rememberHostKey(params.host, params.port, fingerprint).catch(() => {});

  if (opts.saveProfile) {
    await saveSshProfile({
      host: params.host,
      port: params.port,
      username: params.username,
      authType: params.authType,
      saveCredentials: Boolean(opts.saveCredentials),
      password: opts.saveCredentials && params.authType === 'password' ? params.password : undefined,
      privateKey: opts.saveCredentials && params.authType === 'key' ? params.privateKey : undefined,
      passphrase: opts.saveCredentials && params.authType === 'key' ? params.passphrase : undefined,
    }).catch(() => {});
  }

  const stream = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, ch) => {
      if (settled) {
        if (ch) {
          try {
            ch.close?.();
            ch.destroy?.();
          } catch {
            // Ignore
          }
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      client.off('close', onAbort);
      client.off('error', onAbort);
      if (err) {
        try {
          client.destroy();
        } catch {
          // Ignore
        }
        reject(err);
      } else {
        resolve(ch);
      }
    };
    const onAbort = () => finish(new HttpError(502, 'SSH connection closed while opening PTY shell'));
    const timer = setTimeout(() => finish(new HttpError(504, 'Timed out opening SSH PTY shell')), 12_000);
    timer.unref?.();
    client.once('close', onAbort);
    client.once('error', onAbort);
    client.shell({ term: 'xterm-256color', cols, rows }, (err, ch) => {
      if (err) return finish(new HttpError(502, `Could not open PTY shell: ${err.message}`));
      finish(null, ch);
    });
  });

  const sessionId = crypto.randomBytes(12).toString('base64url');
  const ticket = crypto.randomBytes(24).toString('base64url');
  const entry = {
    id: sessionId,
    client,
    stream,
    host: params.host,
    port: params.port,
    username: params.username,
    fingerprint,
    createdAt: Date.now(),
    attached: false,
    preBuffer: [],
    preBytes: 0,
    gcTimer: null,
    detachEarly: null,
  };

  const onEarlyData = (chunk) => {
    if (entry.attached) return;
    if (entry.preBytes < 64 * 1024) {
      entry.preBuffer.push(Buffer.from(chunk));
      entry.preBytes += chunk.length;
    }
  };
  stream.on('data', onEarlyData);
  entry.detachEarly = () => stream.off('data', onEarlyData);

  stream.on('close', () => cleanupSession(sessionId));
  client.on('close', () => cleanupSession(sessionId));
  client.on('error', () => cleanupSession(sessionId));

  entry.gcTimer = setTimeout(() => {
    if (!entry.attached) {
      tickets.delete(ticket);
      cleanupSession(sessionId);
    }
  }, TICKET_TTL_MS);
  entry.gcTimer.unref?.();

  const now = Date.now();
  for (const [k, v] of tickets) {
    if (now - v.at > TICKET_TTL_MS) tickets.delete(k);
  }
  sessions.set(sessionId, entry);
  tickets.set(ticket, { sessionId, at: now, sessionKey });

  return {
    sessionId,
    ticket,
    host: params.host,
    port: params.port,
    username: params.username,
    fingerprint,
  };
}

export function resizeSsh(sessionId, cols, rows) {
  const s = sessions.get(sessionId);
  if (!s) throw new HttpError(404, 'SSH session not found');
  const w = Math.min(400, Math.max(10, Math.floor(Number(cols) || 80)));
  const h = Math.min(200, Math.max(4, Math.floor(Number(rows) || 24)));
  try {
    s.stream.setWindow(h, w, 0, 0);
  } catch {
    // Channel already closed
  }
  return { ok: true };
}

export function closeSsh(sessionId) {
  cleanupSession(sessionId);
  return { ok: true };
}

export function handleSshUpgrade(req, socket, head) {
  socket.on('error', () => {});
  let url;
  try {
    url = new URL(req.url, 'http://halo');
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/api/tools/ssh/ws') {
    socket.destroy();
    return;
  }

  const wsKey = req.headers['sec-websocket-key'];
  if (!wsKey || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  if (!verifyWsOrigin(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  const ticket = url.searchParams.get('ticket') ?? '';
  const t = tickets.get(ticket);
  tickets.delete(ticket);
  if (!t || Date.now() - t.at > TICKET_TTL_MS) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  const session = auth.sessionFrom(req);
  if (!session || session.mustEnrol) {
    socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  if (auth.rank(session.role) < auth.rank('admin')) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  if (t.sessionKey && t.sessionKey !== session.key) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  const ssh = sessions.get(t.sessionId);
  if (!ssh) {
    socket.end('HTTP/1.1 410 Gone\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  if (ssh.gcTimer) {
    clearTimeout(ssh.gcTimer);
    ssh.gcTimer = null;
  }
  ssh.attached = true;
  ssh.detachEarly?.();
  const pre = ssh.preBuffer;
  ssh.preBuffer = [];

  writeWsAccept(socket, wsKey);
  bridgeWsStream(socket, ssh.stream, {
    initial: head,
    preBuffer: pre,
    onClose: () => cleanupSession(ssh.id),
  });
}

function execOnClient(client, command, timeoutMs = 20_000, stdin = undefined) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let activeStream = null;
    const CAP = 512 * 1024;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        activeStream?.close?.();
        activeStream?.destroy?.();
      } catch {
        // Ignore
      }
      reject(new HttpError(504, 'SSH command timed out'));
    }, timeoutMs);
    timer.unref?.();

    client.exec(command, (err, stream) => {
      if (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        return reject(new HttpError(502, `SSH exec failed: ${err.message}`));
      }
      if (settled) {
        try {
          stream.close?.();
          stream.destroy?.();
        } catch {
          // Ignore
        }
        return;
      }
      activeStream = stream;
      stream.on('data', (d) => {
        if (stdout.length < CAP) stdout += d.toString('utf8');
      });
      stream.stderr.on('data', (d) => {
        if (stderr.length < CAP) stderr += d.toString('utf8');
      });
      stream.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 0, stdout: stdout.slice(0, CAP), stderr: stderr.slice(0, CAP) });
      });
      if (stdin !== undefined) stream.end(stdin);
    });
  });
}

export async function testSsh(opts = {}) {
  const params = await resolveConnectParams(opts);
  const { client, fingerprint } = await openSshClient(params, {
    acceptHostKey: String(opts.acceptHostKey ?? ''),
    timeoutMs: 10_000,
  });
  try {
    if (fingerprint) await rememberHostKey(params.host, params.port, fingerprint).catch(() => {});
    const res = await execOnClient(client, 'uname -srm; cat /etc/unraid-version 2>/dev/null || true', 8000);
    return {
      ok: true,
      host: params.host,
      port: params.port,
      username: params.username,
      fingerprint,
      info: res.stdout.trim(),
    };
  } finally {
    try {
      client.destroy();
    } catch {
      // Ignore
    }
  }
}

export async function execSavedSsh(command, { timeoutMs = 30_000, stdin } = {}) {
  if (!(await hasSavedSshCredentials())) {
    throw new HttpError(
      501,
      'Save your SSH connection credentials in Tools → SSH Terminal to run host commands from Halo',
    );
  }
  const params = await resolveConnectParams({});
  const { client } = await openSshClient(params, { timeoutMs: Math.min(timeoutMs, 12_000) });
  try {
    return await execOnClient(client, command, timeoutMs, stdin);
  } finally {
    try {
      client.destroy();
    } catch {
      // Ignore
    }
  }
}

export function closeAllSsh() {
  for (const id of [...sessions.keys()]) cleanupSession(id);
  log('closed all SSH sessions');
}

// Authentication, RBAC, sessions, TOTP 2FA + recovery codes, and security policy.
import crypto from 'node:crypto';
import { config, p } from './config.mjs';
import {
  HttpError,
  createMutex,
  createSemaphore,
  getCookieValues,
  hasCookie,
  log,
  readJson,
  readText,
  writeJson,
} from './util.mjs';
import { decryptSecret, encryptSecret } from './vault.mjs';
import { verifyShaCryptAsync } from './shacrypt.mjs';
import { hashRecovery, newRecoveryCodes, newSecret, otpauthUri, verifyTotp } from './totp.mjs';
import { qrSvg } from './qr.mjs';
import { event } from './notify.mjs';

const USERS_FILE = () => p.conf('users.json');
const SESSIONS_FILE = () => p.conf('sessions.json');
const TWOFA_FILE = () => p.conf('twofactor.json');
const SECURITY_FILE = () => p.conf('security.json');

const ROLES = ['viewer', 'operator', 'admin'];
export const rank = (role) => ROLES.indexOf(role);

let users = [];
let usersById = new Map();
let sessions = {};
let twofa = {}; // uid -> { secret, enabledAt, lastStep, recovery: string[] }
let security = { require2faForAdmins: false };

const pendingEnrol = new Map(); // sessionKey -> { secret, exp }
const tickets = new Map(); // sha256(ticket) -> { user, remember, exp, tries, busy }
const attempts = new Map(); // ip -> timestamp[]
const setupMutex = createMutex();
const userMutex = createMutex();
const kdfGate = createSemaphore(4);
const ipAuthLocks = new Map(); // ip -> mutex (engaged when an IP already has recent failures)
const MAX_PASSWORD_BYTES = 256;

const runSerializedForIp = (ip, fn) => {
  if (!ip) return fn();
  let lock = ipAuthLocks.get(ip);
  if (!lock) {
    if (ipAuthLocks.size > 2000) {
      const oldest = ipAuthLocks.keys().next().value;
      if (oldest) ipAuthLocks.delete(oldest);
    }
    lock = createMutex();
    ipAuthLocks.set(ip, lock);
  }
  return lock(fn);
};

const syncUserIndex = () => {
  usersById = new Map(users.map((u) => [u.id, u]));
};

const scryptAsync = (pw, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))),
  );

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(pw, salt);
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function checkPassword(pw, stored) {
  const [, saltB64, hashB64] = String(stored ?? '').split('$');
  if (!saltB64 || !hashB64) return false;
  const got = await scryptAsync(pw, Buffer.from(saltB64, 'base64'));
  const want = Buffer.from(hashB64, 'base64');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters';
  if (Buffer.byteLength(pw, 'utf8') > MAX_PASSWORD_BYTES) return `Password must be at most ${MAX_PASSWORD_BYTES} bytes`;
  let classes = 0;
  if (/[a-z]/.test(pw)) classes++;
  if (/[A-Z]/.test(pw)) classes++;
  if (/\d/.test(pw)) classes++;
  if (/[^A-Za-z0-9]/.test(pw)) classes++;
  if (classes < 2) return 'Mix at least two of: lowercase, uppercase, digits, symbols';
  return null;
}

const USERNAME_RE = /^[a-z_][a-z0-9_.-]{1,31}$/;
const DUMMY_HASH = `scrypt$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(64).toString('base64')}`;

const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  role: u.role,
  description: u.description ?? '',
  createdAt: u.createdAt,
  lastLogin: u.lastLogin ?? null,
  disabled: Boolean(u.disabled),
  source: 'halo',
  twoFactor: Boolean(twofa[u.id]),
});

const saveUsers = () => writeJson(USERS_FILE(), { users });
const saveSessions = () =>
  writeJson(
    SESSIONS_FILE(),
    Object.fromEntries(Object.entries(sessions).map(([k, { _lastSeenMs, ...rest }]) => [k, rest])),
  );
const saveTwofa = async () => {
  const persisted = {};
  for (const [uid, rec] of Object.entries(twofa)) {
    if (!rec) continue;
    const { secret, ...rest } = rec;
    persisted[uid] = {
      ...rest,
      secretEnc: secret ? await encryptSecret(secret) : rec.secretEnc ?? '',
    };
  }
  return writeJson(TWOFA_FILE(), persisted);
};

let saveTimer = null;
function saveSessionsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void saveSessions().catch((err) => log('saving sessions failed:', err.message));
  }, 5000);
  saveTimer.unref?.();
}

export function flush() {
  clearTimeout(saveTimer);
  return saveSessions().catch(() => {});
}

export async function initAuth() {
  users = (await readJson(USERS_FILE(), { users: [] })).users ?? [];
  syncUserIndex();
  sessions = await readJson(SESSIONS_FILE(), {});
  const rawTwofa = await readJson(TWOFA_FILE(), {});
  twofa = {};
  let migratedTwofa = false;
  for (const [uid, rec] of Object.entries(rawTwofa ?? {})) {
    if (!rec || typeof rec !== 'object') continue;
    let secret = '';
    if (typeof rec.secretEnc === 'string' && rec.secretEnc) {
      secret = await decryptSecret(rec.secretEnc);
    } else if (typeof rec.secret === 'string' && rec.secret) {
      secret = rec.secret;
      migratedTwofa = true;
    }
    if (!secret) continue;
    twofa[uid] = {
      secret,
      enabledAt: rec.enabledAt ?? null,
      lastStep: rec.lastStep ?? -1,
      recovery: Array.isArray(rec.recovery) ? rec.recovery : [],
    };
  }
  if (migratedTwofa) await saveTwofa().catch(() => {});
  security = { require2faForAdmins: false, ...(await readJson(SECURITY_FILE(), {})) };

  const now = Date.now();
  for (const [k, s] of Object.entries(sessions)) {
    if (!s || s.exp < now) {
      delete sessions[k];
      continue;
    }
    s.id ??= crypto.randomBytes(6).toString('hex');
    if (s.lastSeen && !s._lastSeenMs) s._lastSeenMs = Date.parse(s.lastSeen) || 0;
  }

  if (
    config.seedAdminUser &&
    config.seedAdminPassword &&
    !users.some((u) => u.name === config.seedAdminUser.toLowerCase())
  ) {
    const seedName = config.seedAdminUser.trim().toLowerCase();
    const problem = passwordProblem(config.seedAdminPassword);
    if (problem) {
      log('HALO_ADMIN_PASSWORD rejected:', problem);
    } else if (!USERNAME_RE.test(seedName)) {
      log('HALO_ADMIN_USER rejected: invalid username format');
    } else {
      users.push({
        id: crypto.randomUUID(),
        name: seedName,
        role: 'admin',
        description: 'Created from HALO_ADMIN_USER',
        hash: await hashPassword(config.seedAdminPassword),
        createdAt: new Date().toISOString(),
        disabled: false,
      });
      syncUserIndex();
      await saveUsers();
      log(`Seeded admin account "${seedName}"`);
    }
  }
}

function pruneTransientState() {
  const now = Date.now();
  for (const [k, s] of Object.entries(sessions)) {
    if (s.exp < now) delete sessions[k];
  }
  const live = Object.entries(sessions);
  if (live.length > 500) {
    live.sort((a, b) => (a[1]._lastSeenMs ?? 0) - (b[1]._lastSeenMs ?? 0));
    for (let i = 0; i < live.length - 500; i++) delete sessions[live[i][0]];
  }
  for (const [k, v] of pendingEnrol) {
    if (v.exp < now) pendingEnrol.delete(k);
  }
  if (pendingEnrol.size > 200) {
    const first = pendingEnrol.keys().next().value;
    if (first) pendingEnrol.delete(first);
  }
  for (const [k, t] of tickets) {
    if (t.exp < now) tickets.delete(k);
  }
  if (tickets.size > 500) {
    const first = tickets.keys().next().value;
    if (first) tickets.delete(first);
  }
  for (const [ip, arr] of attempts) {
    if (!arr.some((ts) => now - ts < 10 * 60_000)) attempts.delete(ip);
  }
  if (attempts.size > 2000) {
    const first = attempts.keys().next().value;
    if (first) attempts.delete(first);
  }
}

async function unraidRootHash() {
  if (!config.allowUnraidLogin) return null;
  const shadow = (await readText(p.boot('shadow'))) ?? (await readText('/etc/shadow'));
  const line = shadow?.split('\n').find((l) => l.startsWith('root:'));
  const hash = line?.split(':')[1]?.trim() || null;
  if (!hash || hash === '*' || hash === '!' || hash === '!!') return null;
  return hash;
}

export async function authStatus() {
  const rootHash = await unraidRootHash();
  return {
    needsSetup: users.length === 0 && !rootHash,
    unraidLogin: Boolean(rootHash && /^\$[56]\$/.test(rootHash)),
    unraidLoginUnsupported: Boolean(rootHash && !/^\$[56]\$/.test(rootHash)),
  };
}

/* ----------------------------------------------------------- Rate Limiting */
function checkThrottle(ip) {
  if (!ip) return;
  const now = Date.now();
  const list = (attempts.get(ip) ?? []).filter((ts) => now - ts < 10 * 60_000);
  if (list.length > 0) attempts.set(ip, list);
  else attempts.delete(ip);
  if (list.length >= 10) {
    throw new HttpError(429, 'Too many failed sign-in attempts. Try again in a few minutes.');
  }
}

function recordFailure(ip) {
  if (!ip) return;
  const now = Date.now();
  const list = [...(attempts.get(ip) ?? []).filter((ts) => now - ts < 10 * 60_000), now];
  attempts.set(ip, list);
  if (attempts.size > 2000) {
    for (const [k, arr] of attempts) {
      if (!arr.some((ts) => now - ts < 10 * 60_000)) attempts.delete(k);
    }
    while (attempts.size > 2000) {
      const first = attempts.keys().next().value;
      if (!first) break;
      attempts.delete(first);
    }
  }
  if (list.length === 10) {
    event('securityChanges', {
      title: 'Sign-ins blocked after 10 failed attempts',
      message: `From ${ip}. Sign-ins from this address are paused for 10 minutes.`,
      severity: 'critical',
    });
  }
}

/* ---------------------------------------------------------------- Sessions */
const hashToken = (tok) => crypto.createHash('sha256').update(String(tok)).digest('hex');

export const mustEnrol = (uid, role) => Boolean(security.require2faForAdmins && role === 'admin' && !twofa[uid]);

export const publicSession = (s) => ({
  name: s.name,
  role: s.role,
  source: s.source,
  since: s.created,
  twoFactor: Boolean(twofa[s.uid]),
  mustEnrol: mustEnrol(s.uid, s.role),
});

function formatSessionCookie(token, { remember = false, ttlMs = 0, secure = false } = {}) {
  return [
    `halo_session=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    remember && ttlMs > 0 ? `Max-Age=${Math.floor(ttlMs / 1000)}` : '',
    config.secureCookies || secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

export const clearCookie = (secure = false) =>
  [
    'halo_session=',
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    config.secureCookies || secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');

async function createSession(userObj, remember, meta = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttlMs = remember ? config.sessionDays * 86_400_000 : 12 * 3_600_000;
  const nowMs = Date.now();
  const iso = new Date(nowMs).toISOString();
  pruneTransientState();

  const sess = {
    id: crypto.randomBytes(6).toString('hex'),
    uid: userObj.id,
    name: userObj.name,
    role: userObj.role,
    source: userObj.source ?? 'halo',
    exp: nowMs + ttlMs,
    created: iso,
    lastSeen: iso,
    _lastSeenMs: nowMs,
    ip: meta.ip ?? '',
    ua: String(meta.ua ?? '').slice(0, 300),
  };
  sessions[hashToken(token)] = sess;
  await saveSessions();

  const cookie = formatSessionCookie(token, { remember: Boolean(remember), ttlMs, secure: Boolean(meta.secure) });
  return { cookie, session: publicSession(sess) };
}

async function issueLoginOrTicket(userObj, remember, meta) {
  if (!twofa[userObj.id]) return createSession(userObj, remember, meta);
  const ticket = crypto.randomBytes(24).toString('base64url');
  pruneTransientState();
  tickets.set(hashToken(ticket), {
    user: { id: userObj.id, name: userObj.name, role: userObj.role, source: userObj.source ?? 'halo' },
    remember: Boolean(remember),
    exp: Date.now() + 5 * 60_000,
    tries: 0,
    busy: false,
  });
  return { twoFactor: { ticket } };
}

async function consumeSecondFactor(uid, code) {
  const rec = twofa[uid];
  if (!rec) return false;
  const cleaned = String(code ?? '').trim();
  if (/^\d{3}\s?\d{3}$/.test(cleaned)) {
    const step = verifyTotp(rec.secret, cleaned.replace(/\s+/g, ''), rec.lastStep ?? -1);
    if (step === null) return false;
    rec.lastStep = step;
    await saveTwofa();
    return true;
  }
  const digest = hashRecovery(cleaned);
  const idx = (rec.recovery ?? []).indexOf(digest);
  if (idx < 0) return false;
  rec.recovery.splice(idx, 1);
  await saveTwofa();
  return 'recovery';
}

export async function verifyLoginTicket(ip, ticket, code, meta = {}) {
  checkThrottle(ip);
  const key = hashToken(String(ticket ?? ''));
  const t = tickets.get(key);
  if (!t || t.exp < Date.now()) {
    tickets.delete(key);
    recordFailure(ip);
    throw new HttpError(401, 'That sign-in attempt expired. Enter your password again.');
  }
  if (t.busy) {
    throw new HttpError(409, 'Verification already in progress');
  }
  t.busy = true;
  try {
    const ok = await consumeSecondFactor(t.user.id, code);
    if (!ok) {
      recordFailure(ip);
      if (++t.tries >= 5) {
        tickets.delete(key);
        throw new HttpError(401, 'Too many wrong codes. Enter your password again.');
      }
      throw new HttpError(401, 'That code didn’t work. Use the current 6-digit code or a recovery code.');
    }
    tickets.delete(key);
    if (t.user.source === 'halo') {
      const u = users.find((x) => x.id === t.user.id);
      if (!u || u.disabled) throw new HttpError(401, 'Account unavailable');
      u.lastLogin = new Date().toISOString();
      await saveUsers();
    }
    const created = await createSession(t.user, t.remember, { ip, ...meta });
    return {
      ...created,
      usedRecovery: ok === 'recovery',
      recoveryLeft: twofa[t.user.id]?.recovery?.length ?? 0,
    };
  } finally {
    t.busy = false;
  }
}

export async function login(ip, username, password, remember, meta = {}) {
  const fullMeta = { ip, ...meta };
  checkThrottle(ip);
  const name = String(username ?? '').trim().toLowerCase();
  const pw = String(password ?? '');
  if (!name || !pw) throw new HttpError(400, 'Enter your username and password');
  if (Buffer.byteLength(pw, 'utf8') > MAX_PASSWORD_BYTES) {
    recordFailure(ip);
    throw new HttpError(401, 'Invalid username or password');
  }

  const verify = async () => {
    checkThrottle(ip);
    const u = users.find((x) => x.name === name);
    if (u) {
      const ok = u.disabled
        ? (await kdfGate(() => checkPassword(pw, DUMMY_HASH)), false)
        : await kdfGate(() => checkPassword(pw, u.hash));
      if (!ok) {
        recordFailure(ip);
        throw new HttpError(401, 'Invalid username or password');
      }
      if (!twofa[u.id]) {
        u.lastLogin = new Date().toISOString();
        await saveUsers();
      }
      return issueLoginOrTicket(u, remember, fullMeta);
    }

    const rootHash = name === 'root' ? await unraidRootHash() : null;
    if (rootHash) {
      const ok = await kdfGate(() => verifyShaCryptAsync(pw, rootHash));
      if (ok === null) {
        recordFailure(ip);
        throw new HttpError(
          400,
          'This server uses a password hash Halo cannot verify. Create a Halo admin with HALO_ADMIN_USER / HALO_ADMIN_PASSWORD.',
        );
      }
      if (ok) {
        return issueLoginOrTicket({ id: 'unraid:root', name: 'root', role: 'admin', source: 'unraid' }, remember, fullMeta);
      }
    } else {
      await kdfGate(() => checkPassword(pw, DUMMY_HASH));
    }

    recordFailure(ip);
    throw new HttpError(401, 'Invalid username or password');
  };

  // Once an IP has recent failures, serialize its attempts so concurrent bursts cannot outpace the 10-try lockout.
  if ((attempts.get(ip)?.length ?? 0) > 0) {
    return runSerializedForIp(ip, verify);
  }
  return verify();
}

export function setupAdmin(ip, { name, password } = {}, meta = {}) {
  return setupMutex(async () => {
    if (!(await authStatus()).needsSetup) throw new HttpError(409, 'Setup is already complete');
    const cleanName = String(name ?? '').trim().toLowerCase();
    if (!USERNAME_RE.test(cleanName)) {
      throw new HttpError(400, 'Username: 2–32 lowercase letters, digits, . _ or -');
    }
    const problem = passwordProblem(password);
    if (problem) throw new HttpError(400, problem);

    const u = {
      id: crypto.randomUUID(),
      name: cleanName,
      role: 'admin',
      description: 'Owner',
      hash: await hashPassword(password),
      createdAt: new Date().toISOString(),
      disabled: false,
    };
    users.push(u);
    syncUserIndex();
    await saveUsers();
    return createSession(u, true, { ip, ...meta });
  });
}

export const hasSessionCookie = (req) => hasCookie(req?.headers?.cookie, 'halo_session');

export async function revokeCookieToken(req) {
  let changed = false;
  for (const tok of getCookieValues(req?.headers?.cookie, 'halo_session')) {
    const key = hashToken(tok);
    if (sessions[key]) {
      delete sessions[key];
      changed = true;
    }
  }
  if (changed) await saveSessions();
}

export function sessionFrom(req) {
  const tokens = getCookieValues(req?.headers?.cookie, 'halo_session');
  if (tokens.length === 0) return null;
  const now = Date.now();
  for (const tok of tokens) {
    const key = hashToken(tok);
    const s = sessions[key];
    if (!s || s.exp < now) continue;
    if (s.source === 'unraid' && !config.allowUnraidLogin) continue;
    if (s.source === 'halo') {
      const u = usersById.get(s.uid);
      if (!u || u.disabled) continue;
      s.role = u.role;
      s.name = u.name;
    }
    if (!s._lastSeenMs || now - s._lastSeenMs > 60_000) {
      s._lastSeenMs = now;
      s.lastSeen = new Date(now).toISOString();
      saveSessionsSoon();
    }
    return { ...s, key, mustEnrol: mustEnrol(s.uid, s.role) };
  }
  return null;
}

export async function logout(req, secure = false) {
  await revokeCookieToken(req);
  return clearCookie(secure);
}

export function require(session, role) {
  if (!session) throw new HttpError(401, 'Sign in required');
  if (rank(session.role) < rank(role)) {
    throw new HttpError(403, `This action needs the ${role} role`);
  }
}

/* ------------------------------------------------------ Account Management */
export const listUsers = () => users.map(publicUser);

export function saveUser(actor, input = {}) {
  return userMutex(async () => {
    const role = ROLES.includes(input.role) ? input.role : 'viewer';
    if (input.id) {
      const u = users.find((x) => x.id === input.id);
      if (!u) throw new HttpError(404, 'User not found');
      if (u.id === actor.uid && role !== 'admin') {
        throw new HttpError(400, 'You cannot remove your own admin role');
      }
      const nextDisabled = Boolean(input.disabled) && u.id !== actor.uid;
      if (
        u.role === 'admin' &&
        (role !== 'admin' || nextDisabled) &&
        !u.disabled &&
        users.filter((x) => x.role === 'admin' && !x.disabled).length === 1 &&
        !(await authStatus()).unraidLogin
      ) {
        throw new HttpError(400, 'Keep at least one admin account');
      }

      let sessionsChanged = false;
      if (input.password) {
        const problem = passwordProblem(input.password);
        if (problem) throw new HttpError(400, problem);
        u.hash = await hashPassword(input.password);
        for (const [k, s] of Object.entries(sessions)) {
          if (s.uid === u.id && k !== actor.key) {
            delete sessions[k];
            sessionsChanged = true;
          }
        }
      }
      Object.assign(u, {
        role,
        description: String(input.description ?? '').slice(0, 200),
        disabled: nextDisabled,
      });
      if (nextDisabled) {
        for (const [k, s] of Object.entries(sessions)) {
          if (s.uid === u.id) {
            delete sessions[k];
            sessionsChanged = true;
          }
        }
      }
      if (sessionsChanged) await saveSessions();
      await saveUsers();
      return publicUser(u);
    }

    const name = String(input.name ?? '').trim().toLowerCase();
    if (!USERNAME_RE.test(name)) {
      throw new HttpError(400, 'Username: 2–32 lowercase letters, digits, . _ or -');
    }
    if (name === 'root' || users.some((u) => u.name === name)) {
      throw new HttpError(409, `The username "${name}" is taken`);
    }
    const problem = passwordProblem(input.password);
    if (problem) throw new HttpError(400, problem);

    const u = {
      id: crypto.randomUUID(),
      name,
      role,
      description: String(input.description ?? '').slice(0, 200),
      hash: await hashPassword(input.password),
      createdAt: new Date().toISOString(),
      disabled: false,
    };
    users.push(u);
    syncUserIndex();
    await saveUsers();
    return publicUser(u);
  });
}

export function deleteUser(actor, id) {
  return userMutex(async () => {
    const u = users.find((x) => x.id === id);
    if (!u) throw new HttpError(404, 'User not found');
    if (u.id === actor.uid) throw new HttpError(400, 'You cannot delete your own account');
    if (
      u.role === 'admin' &&
      !u.disabled &&
      users.filter((x) => x.role === 'admin' && !x.disabled).length === 1 &&
      !(await authStatus()).unraidLogin
    ) {
      throw new HttpError(400, 'Keep at least one admin account');
    }
    users = users.filter((x) => x.id !== id);
    syncUserIndex();
    delete twofa[id];
    for (const [k, s] of Object.entries(sessions)) {
      if (s.uid === id) delete sessions[k];
    }
    await Promise.all([saveUsers(), saveSessions(), saveTwofa()]);
  });
}

export async function changeOwnPassword(actor, current, next, ip = '') {
  checkThrottle(ip);
  const curStr = String(current ?? '');
  if (Buffer.byteLength(curStr, 'utf8') > MAX_PASSWORD_BYTES) {
    recordFailure(ip);
    throw new HttpError(400, 'Current password is incorrect');
  }
  const u = users.find((x) => x.id === actor.uid);
  if (!u) throw new HttpError(400, 'The root account password is managed in unRAID');
  if (!(await kdfGate(() => checkPassword(curStr, u.hash)))) {
    recordFailure(ip);
    throw new HttpError(400, 'Current password is incorrect');
  }
  const problem = passwordProblem(next);
  if (problem) throw new HttpError(400, problem);
  u.hash = await hashPassword(next);
  await saveUsers();
  await revokeOthers(actor);
}

/* ---------------------------------------------------- Two-Factor & Policy */
export function twoFactorStatus(actor) {
  const rec = twofa[actor.uid];
  return {
    enabled: Boolean(rec),
    enabledAt: rec?.enabledAt ?? null,
    recoveryLeft: rec?.recovery?.length ?? 0,
    required: Boolean(security.require2faForAdmins && actor.role === 'admin'),
  };
}

export function startEnrol(actor) {
  if (twofa[actor.uid]) {
    throw new HttpError(409, 'Two-factor authentication is already on. Turn it off first to switch devices.');
  }
  pruneTransientState();
  const secret = newSecret();
  pendingEnrol.set(actor.key, { secret, exp: Date.now() + 15 * 60_000 });
  const account = actor.source === 'unraid' ? 'root' : actor.name;
  const uri = otpauthUri({ secret, account, issuer: 'Halo' });
  return {
    secret: secret.replace(/(.{4})/g, '$1 ').trim(),
    uri,
    qrSvg: qrSvg(uri),
  };
}

export async function finishEnrol(actor, code) {
  const pend = pendingEnrol.get(actor.key);
  if (!pend || pend.exp < Date.now()) {
    throw new HttpError(400, 'Setup timed out. Start again to get a new code.');
  }
  const step = verifyTotp(pend.secret, code);
  if (step === null) {
    throw new HttpError(400, 'That code didn’t match. Check the time on your phone and try the newest code.');
  }
  const codes = newRecoveryCodes();
  twofa[actor.uid] = {
    secret: pend.secret,
    enabledAt: new Date().toISOString(),
    lastStep: step,
    recovery: codes.map(hashRecovery),
  };
  pendingEnrol.delete(actor.key);
  await saveTwofa();
  await revokeOthers(actor);
  return { recoveryCodes: codes };
}

export async function disableTwoFactor(actor, code, ip = '') {
  checkThrottle(ip);
  if (!twofa[actor.uid]) throw new HttpError(409, 'Two-factor authentication is not on');
  if (security.require2faForAdmins && actor.role === 'admin') {
    throw new HttpError(
      400,
      'Two-factor is required for admins on this server. An admin can turn off that policy first.',
    );
  }
  if (!(await consumeSecondFactor(actor.uid, code))) {
    recordFailure(ip);
    throw new HttpError(400, 'That code didn’t work');
  }
  delete twofa[actor.uid];
  await saveTwofa();
}

export async function regenerateRecovery(actor, code, ip = '') {
  checkThrottle(ip);
  if (!twofa[actor.uid]) throw new HttpError(409, 'Two-factor authentication is not on');
  if (!(await consumeSecondFactor(actor.uid, code))) {
    recordFailure(ip);
    throw new HttpError(400, 'That code didn’t work');
  }
  const codes = newRecoveryCodes();
  twofa[actor.uid].recovery = codes.map(hashRecovery);
  await saveTwofa();
  return { recoveryCodes: codes };
}

export async function resetTwoFactor(actor, uid) {
  if (uid === actor.uid) {
    throw new HttpError(400, 'Use Settings → Security to change your own two-factor');
  }
  if (!twofa[uid]) throw new HttpError(404, 'That account has no two-factor set up');
  delete twofa[uid];
  for (const [k, s] of Object.entries(sessions)) {
    if (s.uid === uid) delete sessions[k];
  }
  await Promise.all([saveTwofa(), saveSessions()]);
}

export const getSecurity = () => ({ ...security, rootTwoFactor: Boolean(twofa['unraid:root']) });

export async function setSecurity(actor, patch = {}) {
  const next = { ...security };
  if (typeof patch.require2faForAdmins === 'boolean') {
    if (patch.require2faForAdmins && !twofa[actor.uid]) {
      throw new HttpError(
        400,
        'Turn on two-factor for your own account first, so you don’t lock yourself out',
      );
    }
    next.require2faForAdmins = patch.require2faForAdmins;
  }
  security = next;
  await writeJson(SECURITY_FILE(), security);
  return getSecurity();
}

/* ----------------------------------------------------- Session Management */
function describeSession(s, key, currentKey) {
  return {
    id: s.id,
    user: s.name,
    source: s.source,
    created: s.created,
    lastSeen: s.lastSeen ?? s.created,
    expires: new Date(s.exp).toISOString(),
    ip: s.ip ?? '',
    ua: s.ua ?? '',
    current: key === currentKey,
  };
}

export function listSessions(actor, all = false) {
  const now = Date.now();
  return Object.entries(sessions)
    .filter(([, s]) => s.exp > now && (all && actor.role === 'admin' ? true : s.uid === actor.uid))
    .map(([k, s]) => describeSession(s, k, actor.key))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeen.localeCompare(a.lastSeen));
}

export async function revokeSession(actor, id) {
  const found = Object.entries(sessions).find(([, s]) => s.id === id);
  if (!found) throw new HttpError(404, 'Session not found');
  const [key, s] = found;
  if (s.uid !== actor.uid && actor.role !== 'admin') {
    throw new HttpError(403, 'You can only sign out your own sessions');
  }
  delete sessions[key];
  await saveSessions();
  return { self: key === actor.key };
}

export async function revokeOthers(actor) {
  let count = 0;
  for (const [k, s] of Object.entries(sessions)) {
    if (s.uid === actor.uid && k !== actor.key) {
      delete sessions[k];
      count++;
    }
  }
  await saveSessions();
  return { revoked: count };
}

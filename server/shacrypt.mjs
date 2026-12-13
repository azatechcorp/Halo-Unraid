// Ulrich Drepper SHA-crypt ($5$ SHA-256 / $6$ SHA-512) password verification
// for Unraid /boot/config/shadow and /etc/shadow, with worker-thread offloading.
import crypto from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const B64_CHARS = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const PERM_512 = [
  [0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48],
  [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13],
  [56, 14, 35], [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41],
];

const PERM_256 = [
  [0, 10, 20], [21, 1, 11], [12, 22, 2], [3, 13, 23], [24, 4, 14],
  [15, 25, 5], [6, 16, 26], [27, 7, 17], [18, 28, 8], [9, 19, 29],
];

const MAX_ROUNDS = 1_000_000;
const MIN_ROUNDS = 1_000;
const DEFAULT_ROUNDS = 5_000;
const MAX_PASSWORD_BYTES = 256;
const MAX_CONCURRENT_WORKERS = 4;

let activeWorkers = 0;
const workerQueue = [];

function runWorkerSlot(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeWorkers++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activeWorkers--;
          const next = workerQueue.shift();
          if (next) next();
        });
    };
    if (activeWorkers < MAX_CONCURRENT_WORKERS) start();
    else workerQueue.push(start);
  });
}

function encodeB64(b2, b1, b0, count) {
  let word = (b2 << 16) | (b1 << 8) | b0;
  let out = '';
  for (let i = 0; i < count; i++) {
    out += B64_CHARS[word & 0x3f];
    word >>= 6;
  }
  return out;
}

function tileBuffer(src, targetLen) {
  const out = Buffer.alloc(targetLen);
  if (!src.length || !targetLen) return out;
  for (let offset = 0; offset < targetLen; offset += src.length) {
    src.copy(out, offset, 0, Math.min(src.length, targetLen - offset));
  }
  return out;
}

export function shaCrypt(password, setting) {
  const match = String(setting).match(/^\$(5|6)\$(?:rounds=(\d+)\$)?([^$]{0,16})/);
  if (!match) throw new Error('Unsupported SHA-crypt hash format');

  const id = match[1];
  const algo = id === '6' ? 'sha512' : 'sha256';
  const digestLen = id === '6' ? 64 : 32;
  const hasRounds = match[2] !== undefined;
  const rounds = hasRounds
    ? Math.min(MAX_ROUNDS, Math.max(MIN_ROUNDS, Number(match[2])))
    : DEFAULT_ROUNDS;

  const pw = Buffer.from(String(password), 'utf8');
  if (pw.length > MAX_PASSWORD_BYTES) throw new Error('Password exceeds maximum length');
  const salt = Buffer.from(match[3], 'utf8');

  const digestB = crypto.createHash(algo).update(pw).update(salt).update(pw).digest();

  const hashA = crypto.createHash(algo);
  hashA.update(pw);
  hashA.update(salt);
  hashA.update(tileBuffer(digestB, pw.length));
  for (let len = pw.length; len > 0; len >>= 1) {
    hashA.update(len & 1 ? digestB : pw);
  }
  const digestA = hashA.digest();

  const hashDP = crypto.createHash(algo);
  for (let i = 0; i < pw.length; i++) hashDP.update(pw);
  const seqP = tileBuffer(hashDP.digest(), pw.length);

  const hashDS = crypto.createHash(algo);
  for (let i = 0; i < 16 + digestA[0]; i++) hashDS.update(salt);
  const seqS = tileBuffer(hashDS.digest(), salt.length);

  let cur = digestA;
  for (let r = 0; r < rounds; r++) {
    const h = crypto.createHash(algo);
    h.update(r & 1 ? seqP : cur);
    if (r % 3 !== 0) h.update(seqS);
    if (r % 7 !== 0) h.update(seqP);
    h.update(r & 1 ? cur : seqP);
    cur = h.digest();
  }

  let encoded = '';
  if (digestLen === 64) {
    for (const [x, y, z] of PERM_512) encoded += encodeB64(cur[x], cur[y], cur[z], 4);
    encoded += encodeB64(0, 0, cur[63], 2);
  } else {
    for (const [x, y, z] of PERM_256) encoded += encodeB64(cur[x], cur[y], cur[z], 4);
    encoded += encodeB64(0, cur[31], cur[30], 3);
  }

  const roundsPrefix = hasRounds ? `rounds=${rounds}$` : '';
  return `$${id}$${roundsPrefix}${match[3]}$${encoded}`;
}

export function verifyShaCrypt(password, hash) {
  if (typeof hash !== 'string' || !/^\$[56]\$/.test(hash)) return null;
  if (Buffer.byteLength(String(password ?? ''), 'utf8') > MAX_PASSWORD_BYTES) return false;
  const computed = Buffer.from(shaCrypt(password, hash), 'utf8');
  const expected = Buffer.from(hash, 'utf8');
  return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
}

if (!isMainThread && workerData?.__haloShaCryptWorker) {
  try {
    parentPort?.postMessage({ ok: true, result: verifyShaCrypt(workerData.password, workerData.hash) });
  } catch (err) {
    parentPort?.postMessage({ ok: false, error: err?.message || String(err) });
  }
}

export function verifyShaCryptAsync(password, hash) {
  if (typeof hash !== 'string' || !/^\$[56]\$/.test(hash)) return Promise.resolve(null);
  const pwStr = String(password ?? '');
  if (Buffer.byteLength(pwStr, 'utf8') > MAX_PASSWORD_BYTES) return Promise.resolve(false);
  if (!isMainThread) return Promise.resolve(verifyShaCrypt(pwStr, hash));

  return runWorkerSlot(
    () =>
      new Promise((resolve, reject) => {
        let settled = false;
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { __haloShaCryptWorker: true, password: pwStr, hash },
        });
        worker.once('message', (msg) => {
          if (settled) return;
          settled = true;
          if (msg?.ok) resolve(msg.result);
          else reject(new Error(msg?.error || 'SHA-crypt verification failed'));
        });
        worker.once('error', (err) => {
          if (settled) return;
          settled = true;
          // Fallback cleanly if worker initialization fails in constrained environments
          try {
            resolve(verifyShaCrypt(pwStr, hash));
          } catch (e) {
            reject(e || err);
          }
        });
        worker.once('exit', (code) => {
          if (settled) return;
          settled = true;
          if (code !== 0) reject(new Error(`SHA-crypt worker exited with code ${code}`));
          else resolve(false);
        });
      }),
  );
}

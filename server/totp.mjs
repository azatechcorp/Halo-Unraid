// RFC 4226 (HOTP) and RFC 6238 (TOTP) 6-digit HMAC-SHA1 authenticator codes
// plus unbiased single-use recovery codes.
import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // 31 unambiguous chars

export function base32Encode(buf) {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of buf) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(acc << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input) {
  const cleaned = String(input ?? '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let acc = 0;
  const bytes = [];
  for (const ch of cleaned) {
    const val = BASE32_ALPHABET.indexOf(ch);
    if (val < 0) throw new Error('Invalid Base32 secret');
    acc = (acc << 5) | val;
    bits += 5;
    if (bits >= 8) {
      bytes.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function hotp(key, counter, digits = 6) {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export const timeStep = (now = Date.now()) => Math.floor(now / 1000 / 30);

export function totp(secretB32, now = Date.now()) {
  return hotp(base32Decode(secretB32), timeStep(now));
}

/**
 * Verifies a 6-digit TOTP code across [cur, cur - 1, cur + 1] (30 s clock skew).
 * Rejects any step <= lastStep to prevent TOTP replay within the validity window.
 */
export function verifyTotp(secretB32, code, lastStep = -1, now = Date.now()) {
  const candidate = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(candidate)) return null;
  let key;
  try {
    key = base32Decode(secretB32);
  } catch {
    return null;
  }
  const candidateBuf = Buffer.from(candidate, 'utf8');
  const cur = timeStep(now);
  for (const step of [cur, cur - 1, cur + 1]) {
    if (step <= lastStep) continue;
    const expectedBuf = Buffer.from(hotp(key, step), 'utf8');
    if (crypto.timingSafeEqual(expectedBuf, candidateBuf)) return step;
  }
  return null;
}

export const newSecret = () => base32Encode(crypto.randomBytes(20));

export function otpauthUri({ secret, account, issuer = 'Halo' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function randomRecoveryCode() {
  // Rejection sampling: 31 * 8 = 248, avoiding modulo bias on uint8.
  const limit = Math.floor(256 / RECOVERY_ALPHABET.length) * RECOVERY_ALPHABET.length;
  let chars = '';
  while (chars.length < 12) {
    const pool = crypto.randomBytes(24);
    for (const byte of pool) {
      if (byte < limit) {
        chars += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length];
        if (chars.length === 12) break;
      }
    }
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function newRecoveryCodes(count = 10) {
  const seen = new Set();
  const out = [];
  while (out.length < count) {
    const code = randomRecoveryCode();
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

export function hashRecovery(code) {
  const normalized = String(code ?? '').trim().toLowerCase().replace(/[\s-]/g, '');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

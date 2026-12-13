// Unified AES-256-GCM credential vault for secrets stored in CONFIG_DIR (SSH keys/passwords, push tokens).
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { p } from './config.mjs';
import { createMutex, readText } from './util.mjs';

const MASTER_KEY_FILE = () => p.conf('.ssh-master.key');
const keyLock = createMutex();
let cachedKey = null;

async function getMasterKey() {
  const file = MASTER_KEY_FILE();
  if (cachedKey?.file === file) return cachedKey.key;
  return keyLock(async () => {
    if (cachedKey?.file === file) return cachedKey.key;
    const existing = await readText(file);
    if (existing) {
      const buf = Buffer.from(existing.trim(), 'base64');
      if (buf.length === 32) {
        cachedKey = { file, key: buf };
        return buf;
      }
    }
    const key = crypto.randomBytes(32);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, `${key.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600 });
    cachedKey = { file, key };
    return key;
  });
}

export async function encryptSecret(plain) {
  const str = String(plain ?? '');
  if (!str) return '';
  const key = await getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `gcm$1$${iv.toString('base64')}$${tag.toString('base64')}$${enc.toString('base64')}`;
}

export async function decryptSecret(stored) {
  const str = String(stored ?? '');
  if (!str) return '';
  if (!str.startsWith('gcm$1$')) return str; // backwards-compatible read if migrating plain string
  const parts = str.split('$');
  if (parts.length !== 5) return '';
  try {
    const key = await getMasterKey();
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const data = Buffer.from(parts[4], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

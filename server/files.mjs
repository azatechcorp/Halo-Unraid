// Confined Unraid file manager: realpath-verified roots, HTTP range streaming,
// backpressure-safe folder ZIPs, conflict-checked text editing, atomic uploads,
// Unraid user-share/disk alias & mount-point guards, recursive permissions, and scoped public share links.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { config, p } from './config.mjs';
import {
  HttpError,
  createMutex,
  getCookieValues,
  isProtectedConfigPath,
  readJson,
  readText,
  writeJson,
} from './util.mjs';
import { streamFolderZip } from './zip.mjs';

/* ------------------------------------------------------------------- Roots */
const slug = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'root';

export const ROOTS = config.fileRoots.map((r, i) => ({
  id: `${slug(r.name)}${config.fileRoots.findIndex((x) => slug(x.name) === slug(r.name)) === i ? '' : `-${i}`}`,
  name: r.name,
  path: path.resolve(r.path),
}));

const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;
const SKIP_AGGREGATE_MOUNTS = new Set(['user', 'user0', 'rootshare', 'addons', 'remotes']);

export function aggregateMountStats(parentDev, entries) {
  const seenDevs = new Set();
  let total = 0;
  let free = 0;
  let count = 0;
  for (const e of entries) {
    if (!e || e.dev === parentDev) continue;
    if (seenDevs.has(e.dev)) continue;
    if (!(e.total > 0)) continue;
    seenDevs.add(e.dev);
    total += e.total;
    free += e.free;
    count += 1;
  }
  return count > 0 ? { total, free, count } : null;
}

async function statRootSpace(rootPath) {
  const [rootFs, rootStat] = await Promise.all([fs.statfs(rootPath), fs.stat(rootPath)]);
  const directTotal = rootFs.blocks * rootFs.bsize;
  const directFree = rootFs.bavail * rootFs.bsize;

  const isMountContainer =
    path.resolve(rootPath) === path.resolve(config.mntBase) ||
    rootFs.type === TMPFS_MAGIC ||
    rootFs.type === RAMFS_MAGIC;

  if (!isMountContainer) {
    return { total: directTotal, free: directFree };
  }

  // On Unraid, /mnt sits on an in-memory tmpfs (~half RAM) while real array disks and pools
  // are mounted directly underneath (/mnt/disk1, /mnt/cache, /mnt/disks/*). Sum unique child
  // mounts and skip FUSE overlays (user/user0/rootshare) so capacity isn't double-counted.
  try {
    const dirents = await fs.readdir(rootPath, { withFileTypes: true });
    const candidates = [];
    let userMountPath = null;

    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      const full = path.join(rootPath, d.name);
      if (d.name === 'user') {
        userMountPath = full;
        continue;
      }
      if (SKIP_AGGREGATE_MOUNTS.has(d.name)) continue;
      candidates.push(full);
    }

    const probed = [];
    await Promise.all(
      candidates.map(async (full) => {
        try {
          const st = await fs.stat(full);
          if (st.dev !== rootStat.dev) {
            const sfs = await fs.statfs(full);
            probed.push({
              dev: st.dev,
              total: sfs.blocks * sfs.bsize,
              free: sfs.bavail * sfs.bsize,
            });
          } else if (path.basename(full) === 'disks') {
            const sub = await fs.readdir(full, { withFileTypes: true }).catch(() => []);
            await Promise.all(
              sub
                .filter((x) => x.isDirectory())
                .map(async (x) => {
                  try {
                    const subPath = path.join(full, x.name);
                    const subSt = await fs.stat(subPath);
                    if (subSt.dev !== rootStat.dev) {
                      const subFs = await fs.statfs(subPath);
                      probed.push({
                        dev: subSt.dev,
                        total: subFs.blocks * subFs.bsize,
                        free: subFs.bavail * subFs.bsize,
                      });
                    }
                  } catch {
                    // Ignore unreadable sub-mount
                  }
                }),
            );
          }
        } catch {
          // Ignore unreadable or stale mountpoint
        }
      }),
    );

    const agg = aggregateMountStats(rootStat.dev, probed);
    if (agg) return { total: agg.total, free: agg.free };

    if (userMountPath) {
      try {
        const uSt = await fs.stat(userMountPath);
        if (uSt.dev !== rootStat.dev) {
          const uFs = await fs.statfs(userMountPath);
          const uTotal = uFs.blocks * uFs.bsize;
          if (uTotal > 0) return { total: uTotal, free: uFs.bavail * uFs.bsize };
        }
      } catch {
        // Fall through to rootFs
      }
    }
  } catch {
    // Fall through to direct rootFs stat
  }

  return { total: directTotal, free: directFree };
}

export async function listRoots() {
  return Promise.all(
    ROOTS.map(async (r) => {
      try {
        const { total, free } = await statRootSpace(r.path);
        return {
          id: r.id,
          name: r.name,
          path: r.path,
          available: true,
          total,
          free,
        };
      } catch {
        return { id: r.id, name: r.name, path: r.path, available: false, total: 0, free: 0 };
      }
    }),
  );
}

const isWithin = (base, target) => target === base || target.startsWith(base + path.sep);

function cleanRelSegments(rel) {
  const s = String(rel ?? '');
  if (s.includes('\0')) throw new HttpError(400, 'Invalid path');
  const parts = s.split(/[/\\]+/).filter((x) => x && x !== '.');
  if (parts.some((x) => x === '..')) throw new HttpError(400, 'Invalid path');
  return parts;
}

async function resolveConfined(rootId, rel, { mustExist = true } = {}) {
  const root = ROOTS.find((r) => r.id === rootId);
  if (!root) throw new HttpError(404, 'Unknown location');
  const parts = cleanRelSegments(rel);
  const abs = path.join(root.path, ...parts);
  if (!isWithin(root.path, abs)) throw new HttpError(403, 'Outside the allowed folders');

  let rootReal;
  try {
    rootReal = await fs.realpath(root.path);
  } catch {
    throw new HttpError(404, `${root.name} isn’t available (is ${root.path} mounted?)`);
  }

  let probe = abs;
  let existsOnDisk = true;
  try {
    await fs.lstat(abs);
  } catch {
    existsOnDisk = false;
  }

  if (!existsOnDisk) {
    if (mustExist) throw new HttpError(404, 'That file or folder no longer exists');
    probe = path.dirname(abs);
  }

  let real;
  try {
    real = await fs.realpath(probe);
  } catch {
    throw new HttpError(404, 'Folder not found');
  }
  if (!isWithin(rootReal, real)) {
    throw new HttpError(403, 'That link points outside the allowed folders');
  }
  if (await isProtectedConfigPath(real)) {
    throw new HttpError(403, 'Halo’s own configuration folder is protected and cannot be accessed here');
  }
  return { root, abs, rel: parts.join('/'), exists: existsOnDisk };
}

export function validName(name) {
  const n = String(name ?? '');
  if (!n.trim() || n === '.' || n === '..' || /[/\\\0]/.test(n) || Buffer.byteLength(n, 'utf8') > 255) {
    throw new HttpError(
      400,
      'Names can’t be empty, “.”/“..”, contain “/”, or be longer than 255 bytes',
    );
  }
  return n;
}

/* ----------------------------------------------------- Ownership & Chmod */
const [OWN_UID, OWN_GID] = String(config.fileOwner).split(':').map(Number);

async function applyDefaultOwner(target, isDir, { isSymlink = false } = {}) {
  if (!isSymlink) {
    try {
      await fs.chmod(target, isDir ? 0o777 : 0o666);
    } catch {
      // Host filesystem or platform may not support chmod
    }
  }
  if (process.getuid?.() === 0 && Number.isInteger(OWN_UID) && Number.isInteger(OWN_GID)) {
    try {
      await fs.lchown(target, OWN_UID, OWN_GID);
    } catch {
      // Ignore unpermitted chown
    }
  }
}

async function applyDefaultOwnerTree(target) {
  const st = await fs.lstat(target);
  const isSymlink = st.isSymbolicLink();
  await applyDefaultOwner(target, st.isDirectory(), { isSymlink });
  if (st.isDirectory() && !isSymlink) {
    for (const entry of await fs.readdir(target)) {
      await applyDefaultOwnerTree(path.join(target, entry));
    }
  }
}

let idTableCache = { at: 0, users: new Map(), groups: new Map(), list: null };

async function loadIdTables() {
  const now = Date.now();
  if (idTableCache.list && now - idTableCache.at < 60_000) return idTableCache;

  const users = new Map([
    [0, 'root'],
    [99, 'nobody'],
  ]);
  const groups = new Map([
    [0, 'root'],
    [100, 'users'],
  ]);

  const parseTable = (txt, map) => {
    for (const line of String(txt ?? '').split('\n')) {
      const cols = line.trim().split(':');
      if (cols.length >= 3 && /^\d+$/.test(cols[2])) {
        const id = Number(cols[2]);
        if (cols[0] && !map.has(id)) map.set(id, cols[0]);
      }
    }
  };

  const [bootPw, etcPw, bootGrp, etcGrp] = await Promise.all([
    readText(p.boot('passwd')),
    readText('/etc/passwd'),
    readText(p.boot('group')),
    readText('/etc/group'),
  ]);
  parseTable(bootPw, users);
  parseTable(etcPw, users);
  parseTable(bootGrp, groups);
  parseTable(etcGrp, groups);

  const userList = [...users.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => (a.id === 99 ? -1 : b.id === 99 ? 1 : a.id === 0 ? -1 : b.id === 0 ? 1 : a.id - b.id));
  const groupList = [...groups.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => (a.id === 100 ? -1 : b.id === 100 ? 1 : a.id === 0 ? -1 : b.id === 0 ? 1 : a.id - b.id));

  idTableCache = { at: now, users, groups, list: { users: userList, groups: groupList } };
  return idTableCache;
}

export async function listOwners() {
  return (await loadIdTables()).list;
}

function parseOctalMode(val, label) {
  if (val === undefined || val === null || val === '') return null;
  const s = String(val).trim();
  if (!/^[0-7]{3,4}$/.test(s)) {
    throw new HttpError(400, `${label} must be a 3- or 4-digit octal mode (e.g. 0777 or 644)`);
  }
  return parseInt(s, 8);
}

function parseNumericId(val, label) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 2_147_483_647) {
    throw new HttpError(400, `${label} must be a non-negative integer`);
  }
  return n;
}

export async function setPermissions({ root, paths, mode, fileMode, uid, gid, recursive = false } = {}) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 1000) {
    throw new HttpError(400, 'Choose 1–1000 items');
  }
  const dirMode = parseOctalMode(mode, 'Permissions');
  const fMode = parseOctalMode(fileMode, 'File permissions');
  const nextUid = parseNumericId(uid, 'Owner UID');
  const nextGid = parseNumericId(gid, 'Group GID');

  if (dirMode === null && fMode === null && nextUid === null && nextGid === null) {
    throw new HttpError(400, 'Choose at least one permission or owner change');
  }

  const targets = [];
  for (const rel of paths) {
    const t = await resolveConfined(root, rel);
    if (!t.rel) throw new HttpError(400, 'The top location root can’t be changed from here');
    targets.push(t);
  }

  let updated = 0;
  const MAX_ITEMS = 50_000;
  const isWin = process.platform === 'win32';

  const applyOne = async (abs, st) => {
    if (updated >= MAX_ITEMS) {
      throw new HttpError(413, `Stopped after ${MAX_ITEMS.toLocaleString()} items — apply to smaller subfolders instead`);
    }
    const isDir = st.isDirectory();
    const targetMode = isDir ? dirMode : fMode ?? dirMode;
    if (targetMode !== null && !st.isSymbolicLink()) {
      try {
        await fs.chmod(abs, targetMode);
      } catch (err) {
        if (!isWin) throw new HttpError(403, `chmod failed on ${path.basename(abs)}: ${err.message}`);
      }
    }
    if (nextUid !== null || nextGid !== null) {
      try {
        await fs.lchown(abs, nextUid ?? st.uid, nextGid ?? st.gid);
      } catch (err) {
        if (!isWin) throw new HttpError(403, `chown failed on ${path.basename(abs)}: ${err.message}`);
      }
    }
    updated++;
  };

  const walk = async (abs) => {
    const st = await fs.lstat(abs);
    await applyOne(abs, st);
    if (recursive && st.isDirectory() && !st.isSymbolicLink()) {
      const dirents = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        await walk(path.join(abs, d.name));
      }
    }
  };

  for (const t of targets) await walk(t.abs);
  return { updated };
}

/* ----------------------------------------------------------------- Listing */
function kindOfFile(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico|svg|heic)$/.test(ext)) return 'image';
  if (/^(mp4|webm|mov|m4v|mkv|avi|ts)$/.test(ext)) return 'video';
  if (/^(mp3|flac|wav|ogg|opus|m4a|aac)$/.test(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (/^(zip|7z|rar|tar|gz|tgz|bz2|xz|zst)$/.test(ext)) return 'archive';
  if (
    /^(txt|md|log|json|ya?ml|xml|ini|conf|cfg|toml|env|sh|py|js|mjs|cjs|ts|tsx|jsx|css|html?|csv|php|sql|nfo|srt|plg|page|cron|service|properties|go|rs|c|h|cpp|java|lua|rb)$/.test(
      ext,
    ) ||
    /^(dockerfile|makefile|readme|license)$/i.test(name)
  ) {
    return 'text';
  }
  return 'file';
}

export async function list(rootId, rel, { hidden = false } = {}) {
  const r = await resolveConfined(rootId, rel);
  const st = await fs.stat(r.abs);
  if (!st.isDirectory()) throw new HttpError(400, 'Not a folder');

  const [names, ids] = await Promise.all([fs.readdir(r.abs), loadIdTables()]);
  const visible = names.filter((n) => hidden || !n.startsWith('.')).slice(0, 10_000);
  const entries = [];

  for (let i = 0; i < visible.length; i += 64) {
    const chunk = await Promise.all(
      visible.slice(i, i + 64).map(async (name) => {
        const full = path.join(r.abs, name);
        try {
          if (await isProtectedConfigPath(full)) return null;
          const lstat = await fs.lstat(full);
          let stat = lstat;
          let link = null;
          if (lstat.isSymbolicLink()) {
            link = await fs.readlink(full).catch(() => '');
            stat = await fs.stat(full).catch(() => lstat);
          }
          const isDir = stat.isDirectory();
          const modeBits = stat.mode & 0o7777;
          const mode = modeBits.toString(8).padStart(modeBits > 0o777 ? 4 : 3, '0');
          return {
            name,
            type: isDir ? 'dir' : 'file',
            kind: isDir ? 'folder' : kindOfFile(name),
            size: isDir ? null : stat.size,
            mtime: stat.mtime.toISOString(),
            mode,
            uid: stat.uid,
            gid: stat.gid,
            owner: ids.users.get(stat.uid) ?? String(stat.uid),
            group: ids.groups.get(stat.gid) ?? String(stat.gid),
            link,
          };
        } catch {
          return null;
        }
      }),
    );
    entries.push(...chunk);
  }

  const sorted = entries
    .filter(Boolean)
    .sort((a, b) =>
      a.type === b.type
        ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
        : a.type === 'dir'
          ? -1
          : 1,
    );

  return {
    root: rootId,
    path: r.rel,
    entries: sorted,
    truncated: names.length > 10_000,
    hiddenCount: names.filter((n) => n.startsWith('.')).length,
  };
}

/* --------------------------------------------------------------- Downloads */
const DOWNLOAD_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  pdf: 'application/pdf',
};

const SANDBOXED_FILE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy':
    "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
  'cache-control': 'private, no-store',
};

const contentDisposition = (dispositionType, filename) =>
  `${dispositionType}; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`;

export async function download(req, res, rootId, rel, inline = false) {
  const target = await resolveConfined(rootId, rel);
  return sendFileOrFolderZip(req, res, target, inline);
}

async function sendFileOrFolderZip(req, res, target, inline) {
  const st = await fs.stat(target.abs);
  if (st.isDirectory()) {
    const baseName = path.basename(target.abs) || target.root.name;
    return streamFolderZip(res, target.abs, baseName, {
      headers: SANDBOXED_FILE_HEADERS,
      headOnly: req.method === 'HEAD',
      skipEntry: isProtectedConfigPath,
    });
  }

  const name = path.basename(target.abs);
  const kind = kindOfFile(name);
  const ext = path.extname(name).slice(1).toLowerCase();
  const mime = inline && kind === 'text' ? 'text/plain; charset=utf-8' : DOWNLOAD_MIME[ext] ?? 'application/octet-stream';
  const secHeaders =
    ext === 'pdf' && inline
      ? {
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
          'x-frame-options': 'SAMEORIGIN',
          'content-security-policy': "frame-ancestors 'self'",
          'referrer-policy': 'no-referrer',
          'cross-origin-resource-policy': 'same-origin',
        }
      : SANDBOXED_FILE_HEADERS;

  const headers = {
    ...secHeaders,
    'content-type': mime,
    'accept-ranges': 'bytes',
    'last-modified': st.mtime.toUTCString(),
    'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
  };

  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  let start = 0;
  let end = st.size - 1;
  let status = 200;

  if (rangeMatch && st.size > 0) {
    if (rangeMatch[1] === '' && rangeMatch[2] === '') {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    start = rangeMatch[1] === '' ? Math.max(0, st.size - Number(rangeMatch[2])) : Number(rangeMatch[1]);
    end = rangeMatch[1] !== '' && rangeMatch[2] !== '' ? Math.min(Number(rangeMatch[2]), st.size - 1) : st.size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }

  headers['content-length'] = st.size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  await pipeline(createReadStream(target.abs, { start, end }), res).catch(() => {});
}

/* -------------------------------------------------------------- Text Files */
const TEXT_MAX_BYTES = 2 * 1024 * 1024;

export async function readTextFile(rootId, rel) {
  const r = await resolveConfined(rootId, rel);
  const st = await fs.stat(r.abs);
  if (!st.isFile()) throw new HttpError(400, 'Not a file');
  if (st.size > TEXT_MAX_BYTES) {
    return { tooLarge: true, size: st.size, mtime: st.mtime.toISOString() };
  }
  const buf = await fs.readFile(r.abs);
  if (buf.subarray(0, 8000).includes(0)) {
    return { binary: true, size: st.size, mtime: st.mtime.toISOString() };
  }
  return { text: buf.toString('utf8'), size: st.size, mtime: st.mtime.toISOString() };
}

export async function writeTextFile(rootId, rel, text, expectedMtime) {
  const r = await resolveConfined(rootId, rel);
  const st = await fs.stat(r.abs);
  if (!st.isFile()) throw new HttpError(400, 'Not a file');
  if (expectedMtime && st.mtime.toISOString() !== expectedMtime) {
    throw new HttpError(
      409,
      'This file changed on the server since you opened it. Reload it before saving.',
    );
  }
  const str = String(text ?? '');
  if (Buffer.byteLength(str, 'utf8') > TEXT_MAX_BYTES) {
    throw new HttpError(413, 'Text files over 2 MB can’t be edited here');
  }

  const realTarget = await fs.realpath(r.abs);
  const tmp = path.join(path.dirname(realTarget), `.halo-save-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.writeFile(tmp, str, { flag: 'wx' });
    await fs.chmod(tmp, st.mode & 0o7777).catch(() => {});
    await fs.chown(tmp, st.uid, st.gid).catch(() => {});
    await fs.rename(tmp, realTarget);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { mtime: (await fs.stat(realTarget)).mtime.toISOString() };
}

/* ------------------------------------------------------------------ Upload */
export async function upload(req, rootId, dirRel, name, overwrite = false) {
  const dir = await resolveConfined(rootId, dirRel);
  if (!(await fs.stat(dir.abs)).isDirectory()) {
    throw new HttpError(400, 'Upload target is not a folder');
  }
  validName(name);

  const target = await resolveConfined(rootId, [dir.rel, name].filter(Boolean).join('/'), {
    mustExist: false,
  });
  if (target.exists) {
    if (!overwrite) throw new HttpError(409, `“${name}” already exists here`);
    if ((await fs.stat(target.abs)).isDirectory()) {
      throw new HttpError(409, `A folder named “${name}” already exists here`);
    }
  }

  const expectedLen = Number(req.headers['content-length'] ?? NaN);
  try {
    const sf = await fs.statfs(dir.abs);
    if (Number.isFinite(expectedLen) && expectedLen > sf.bavail * sf.bsize) {
      throw new HttpError(507, 'Not enough free space on this disk');
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }

  const tmp = path.join(dir.abs, `.halo-upload-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await pipeline(req, createWriteStream(tmp, { flags: 'wx' }));
    const written = (await fs.stat(tmp)).size;
    if (Number.isFinite(expectedLen) && written !== expectedLen) {
      throw new HttpError(400, 'Upload was interrupted');
    }
    await fs.rename(tmp, target.abs);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err instanceof HttpError ? err : new HttpError(500, `Upload failed: ${err.message}`);
  }

  await applyDefaultOwner(target.abs, false);
  const st = await fs.stat(target.abs);
  return { name, size: st.size, mtime: st.mtime.toISOString() };
}

/* --------------------------------------------------------- Mkdir & Rename */
export async function mkdir(rootId, dirRel, name) {
  validName(name);
  const target = await resolveConfined(
    rootId,
    [cleanRelSegments(dirRel).join('/'), name].filter(Boolean).join('/'),
    { mustExist: false },
  );
  if (target.exists) throw new HttpError(409, `“${name}” already exists here`);
  await fs.mkdir(target.abs);
  await applyDefaultOwner(target.abs, true);
  return { ok: true };
}

export async function rename(rootId, rel, newName) {
  validName(newName);
  const src = await resolveConfined(rootId, rel);
  if (!src.rel) throw new HttpError(400, 'The top folder can’t be renamed');
  await guardMountPoint(src.abs, 'renamed');
  const parent = cleanRelSegments(rel).slice(0, -1).join('/');
  const dst = await resolveConfined(rootId, [parent, newName].filter(Boolean).join('/'), {
    mustExist: false,
  });
  if (dst.exists) throw new HttpError(409, `“${newName}” already exists here`);
  await fs.rename(src.abs, dst.abs);
  return { ok: true };
}

/* ------------------------------------------------------------ Copy & Move */
function sameFileViaUnraidShares(a, b) {
  const mntPrefix = path.resolve(config.mntBase) + path.sep;
  if (!a.startsWith(mntPrefix) || !b.startsWith(mntPrefix)) return false;
  const [topA, ...restA] = a.slice(mntPrefix.length).split(path.sep);
  const [topB, ...restB] = b.slice(mntPrefix.length).split(path.sep);
  const isUserFuse = (t) => t === 'user' || t === 'user0';
  return (
    topA !== topB &&
    restA.length > 0 &&
    restA.join('/') === restB.join('/') &&
    (isUserFuse(topA) || isUserFuse(topB))
  );
}

async function guardMountPoint(abs, verb) {
  const parent = path.dirname(abs);
  let isMount = parent === path.resolve(config.mntBase);
  if (!isMount) {
    try {
      isMount = (await fs.lstat(abs)).dev !== (await fs.lstat(parent)).dev;
    } catch {
      // Ignore vanished path
    }
  }
  if (isMount) {
    throw new HttpError(
      400,
      `“${path.basename(abs)}” is a disk, pool or share mount — it can’t be ${verb} from here`,
    );
  }
}

async function findFreeCopyName(dirAbs, name) {
  const ext = path.extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  const suffix = stem === name ? '' : ext;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${stem} (copy${i > 1 ? ` ${i}` : ''})${suffix}`;
    try {
      await fs.lstat(path.join(dirAbs, candidate));
    } catch {
      return candidate;
    }
  }
  throw new HttpError(409, 'Too many copies already');
}

export async function transfer({ root, paths, destRoot, destPath, copy = false, overwrite = false } = {}) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 1000) {
    throw new HttpError(400, 'Choose 1–1000 items');
  }
  const dest = await resolveConfined(destRoot ?? root, destPath);
  if (!(await fs.stat(dest.abs)).isDirectory()) {
    throw new HttpError(400, 'Destination is not a folder');
  }

  const plan = [];
  for (const rel of paths) {
    const src = await resolveConfined(root, rel);
    if (!src.rel) throw new HttpError(400, 'The top folder can’t be moved');
    let name = path.basename(src.abs);
    let target = await resolveConfined(destRoot ?? root, [dest.rel, name].filter(Boolean).join('/'), {
      mustExist: false,
    });

    if (isWithin(src.abs, target.abs) && target.abs !== src.abs) {
      throw new HttpError(400, `Can’t put “${name}” inside itself`);
    }
    if (target.abs === src.abs) {
      if (!copy) continue;
      name = await findFreeCopyName(dest.abs, name);
      target = await resolveConfined(destRoot ?? root, [dest.rel, name].filter(Boolean).join('/'), {
        mustExist: false,
      });
    }
    if (!copy) await guardMountPoint(src.abs, 'moved');
    if (sameFileViaUnraidShares(src.abs, target.abs)) {
      throw new HttpError(
        400,
        `“${name}” is the same file seen through a user share and a disk. unRAID would destroy it if Halo copied it onto itself — pick a different folder.`,
      );
    }
    if (target.exists) {
      if (!overwrite) throw new HttpError(409, `“${name}” already exists in the destination`);
      if (isWithin(target.abs, src.abs)) {
        throw new HttpError(400, `Can’t replace “${name}”: it contains what you’re moving`);
      }
    }
    if (plan.some((pItem) => pItem.target.abs === target.abs)) {
      throw new HttpError(400, `Two selected items are both named “${name}”`);
    }
    plan.push({ src, target, name });
  }

  const done = [];
  for (const { src, target, name } of plan) {
    if (target.exists) await fs.rm(target.abs, { recursive: true, force: true });
    if (copy) {
      await fs.cp(src.abs, target.abs, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
      await applyDefaultOwnerTree(target.abs);
    } else {
      try {
        await fs.rename(src.abs, target.abs);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await fs.cp(src.abs, target.abs, {
          recursive: true,
          errorOnExist: true,
          force: false,
          preserveTimestamps: true,
          verbatimSymlinks: true,
        });
        await fs.rm(src.abs, { recursive: true, force: true });
      }
    }
    done.push(name);
  }
  return { done };
}

export async function remove(rootId, paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 1000) {
    throw new HttpError(400, 'Choose 1–1000 items');
  }
  const targets = [];
  for (const rel of paths) {
    const t = await resolveConfined(rootId, rel);
    if (!t.rel) throw new HttpError(400, 'The top folder can’t be deleted');
    await guardMountPoint(t.abs, 'deleted');
    targets.push(t);
  }
  for (const t of targets) {
    await fs.rm(t.abs, { recursive: true, force: true });
  }
  return { deleted: targets.length };
}

/* ------------------------------------------------------------------ Search */
export async function search(rootId, rel, q, { hidden = false } = {}) {
  const needle = String(q ?? '').trim().toLowerCase();
  if (needle.length < 2) throw new HttpError(400, 'Type at least 2 characters');
  const start = await resolveConfined(rootId, rel);
  const deadline = Date.now() + 5000;
  const results = [];
  let scanned = 0;
  let timedOut = false;
  const queue = [{ abs: start.abs, rel: start.rel }];

  while (queue.length > 0 && results.length < 200) {
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    const { abs, rel: curRel } = queue.shift();
    let dirents;
    try {
      dirents = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      scanned++;
      if (!hidden && d.name.startsWith('.')) continue;
      if (d.isSymbolicLink()) continue;
      const fullPath = path.join(abs, d.name);
      if (await isProtectedConfigPath(fullPath)) continue;
      const itemRel = curRel ? `${curRel}/${d.name}` : d.name;
      const isDir = d.isDirectory();
      if (d.name.toLowerCase().includes(needle)) {
        let size = null;
        let mtime = null;
        try {
          const st = await fs.stat(path.join(abs, d.name));
          size = isDir ? null : st.size;
          mtime = st.mtime.toISOString();
        } catch {
          // Ignore vanished entry
        }
        results.push({
          name: d.name,
          path: itemRel,
          type: isDir ? 'dir' : 'file',
          kind: isDir ? 'folder' : kindOfFile(d.name),
          size,
          mtime,
        });
        if (results.length >= 200) break;
      }
      if (isDir) queue.push({ abs: path.join(abs, d.name), rel: itemRel });
    }
  }

  return { results, scanned, timedOut, capped: results.length >= 200 };
}

/* ------------------------------------------------------ Public Share Links */
const SHARES_FILE = () => p.conf('file-shares.json');
const SHARE_SECRET_FILE = () => p.conf('.share-secret');
const shareMutex = createMutex();
let cachedShareSecret = null;

async function getShareSecret() {
  const file = SHARE_SECRET_FILE();
  if (cachedShareSecret?.file === file) return cachedShareSecret.key;
  try {
    const hex = (await fs.readFile(file, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      const key = Buffer.from(hex, 'hex');
      cachedShareSecret = { file, key };
      return key;
    }
  } catch {
    // Generate below
  }
  const key = crypto.randomBytes(32);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${key.toString('hex')}\n`, { mode: 0o600 }).catch(() => {});
  cachedShareSecret = { file, key };
  return key;
}

const pwFails = new Map();
const UNLOCK_TTL_SEC = 43_200; // 12 hours

const scryptAsync = (pw, salt) =>
  new Promise((resolve, reject) => crypto.scrypt(pw, salt, 32, (err, key) => (err ? reject(err) : resolve(key))));

const MAX_SHARE_PW_BYTES = 256;

async function hashSharePw(pw) {
  const str = String(pw);
  if (Buffer.byteLength(str, 'utf8') > MAX_SHARE_PW_BYTES) {
    throw new HttpError(400, `Share password must be at most ${MAX_SHARE_PW_BYTES} bytes`);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scryptAsync(str, salt)).toString('hex');
  return `${salt}:${hash}`;
}

async function verifySharePw(pw, stored) {
  const str = String(pw ?? '');
  if (Buffer.byteLength(str, 'utf8') > MAX_SHARE_PW_BYTES) return false;
  const [salt, hex] = String(stored ?? '').split(':');
  if (!salt || !hex) return false;
  const derived = await scryptAsync(str, salt);
  const expected = Buffer.from(hex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

async function signUnlockToken(shareId, expSec = Math.floor(Date.now() / 1000) + UNLOCK_TTL_SEC) {
  const secret = await getShareSecret();
  const mac = crypto.createHmac('sha256', secret).update(`${shareId}:${expSec}`).digest('base64url');
  return `${expSec}.${mac}`;
}

async function hasValidUnlockCookie(req, shareId) {
  const cookieName = `halo_sh_${shareId.slice(0, 12)}`;
  const values = getCookieValues(req?.headers?.cookie, cookieName);
  if (values.length === 0) return false;
  const secret = await getShareSecret();
  const nowSec = Math.floor(Date.now() / 1000);

  for (const val of values) {
    const dot = val.indexOf('.');
    if (dot <= 0) continue;
    const expSec = Number(val.slice(0, dot));
    const gotMac = val.slice(dot + 1);
    if (!Number.isInteger(expSec) || expSec < nowSec || !gotMac) continue;
    const expectedMac = crypto.createHmac('sha256', secret).update(`${shareId}:${expSec}`).digest('base64url');
    const a = Buffer.from(gotMac, 'utf8');
    const b = Buffer.from(expectedMac, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

async function readShares() {
  const raw = await readJson(SHARES_FILE(), []);
  return Array.isArray(raw) ? raw : [];
}

const saveShares = (list) => writeJson(SHARES_FILE(), list);

function computeShareStatus(s) {
  const expired = Boolean(s.expiresAt && Date.parse(s.expiresAt) <= Date.now());
  const exhausted = s.maxDownloads != null && s.downloads >= s.maxDownloads;
  return { expired, exhausted, active: !expired && !exhausted };
}

function publicShareSummary(s) {
  const { passwordHash, ...rest } = s;
  return { ...rest, hasPassword: Boolean(passwordHash), ...computeShareStatus(s) };
}

export async function listShareLinks() {
  const all = await readShares();
  return all.map(publicShareSummary).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function createShareLink({
  root,
  path: rel,
  expiresInHours,
  maxDownloads,
  password,
  note,
  createdBy,
} = {}) {
  return shareMutex(async () => {
    const r = await resolveConfined(root, rel);
    if (!r.rel) throw new HttpError(400, 'Select a specific folder or file to share');
    const st = await fs.stat(r.abs);
    const type = st.isDirectory() ? 'dir' : 'file';

    let expiresAt = null;
    if (expiresInHours !== undefined && expiresInHours !== null && expiresInHours !== '') {
      const hrs = Number(expiresInHours);
      if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 24 * 365) {
        throw new HttpError(400, 'Expiration must be between 1 hour and 365 days');
      }
      expiresAt = new Date(Date.now() + hrs * 3_600_000).toISOString();
    }

    let maxDl = null;
    if (maxDownloads !== undefined && maxDownloads !== null && maxDownloads !== '') {
      const n = Number(maxDownloads);
      if (!Number.isInteger(n) || n < 1 || n > 100_000) {
        throw new HttpError(400, 'Max downloads must be a positive whole number');
      }
      maxDl = n;
    }

    const pw = String(password ?? '');
    const entry = {
      id: crypto.randomBytes(18).toString('base64url'),
      root: r.root.id,
      path: r.rel,
      name: path.basename(r.abs),
      type,
      size: type === 'file' ? st.size : null,
      createdAt: new Date().toISOString(),
      createdBy: createdBy ?? null,
      expiresAt,
      maxDownloads: maxDl,
      downloads: 0,
      note: String(note ?? '').trim().slice(0, 300) || null,
      passwordHash: pw ? await hashSharePw(pw) : null,
    };

    const all = await readShares();
    all.push(entry);
    await saveShares(all);
    return publicShareSummary(entry);
  });
}

export function deleteShareLink(id) {
  return shareMutex(async () => {
    const all = await readShares();
    const next = all.filter((s) => s.id !== id);
    if (next.length === all.length) throw new HttpError(404, 'Share link not found');
    await saveShares(next);
    return { ok: true };
  });
}

async function resolveActiveShare(token) {
  const id = String(token ?? '').trim();
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(id)) throw new HttpError(404, 'Share link not found');
  const all = await readShares();
  const share = all.find((x) => x.id === id);
  if (!share) throw new HttpError(404, 'Share link not found or revoked');
  const st = computeShareStatus(share);
  if (st.expired) throw new HttpError(410, 'This share link has expired');
  if (st.exhausted) throw new HttpError(410, 'This share link has reached its download limit');
  const target = await resolveConfined(share.root, share.path);
  const fstat = await fs.stat(target.abs);
  return { all, share, target, stat: fstat };
}

function checkPwThrottle(ip, token) {
  const now = Date.now();
  const key = `${ip}:${token}`;
  const rec = pwFails.get(key);
  if (rec && rec.until <= now) pwFails.delete(key);
  else if (rec && rec.n >= 10) {
    throw new HttpError(429, 'Too many wrong passwords — wait a few minutes and try again');
  }
  return key;
}

function recordPwFail(key) {
  const now = Date.now();
  const prev = pwFails.get(key);
  const n = prev && prev.until > now ? prev.n + 1 : 1;
  pwFails.set(key, { n, until: now + 10 * 60_000 });
  if (pwFails.size > 2000) {
    for (const [k, v] of pwFails) {
      if (v.until <= now) pwFails.delete(k);
    }
    while (pwFails.size > 2000) {
      const oldest = pwFails.keys().next().value;
      if (!oldest) break;
      pwFails.delete(oldest);
    }
  }
}

async function listSharedFolder(abs) {
  const items = [];
  let totalSize = 0;
  let totalFiles = 0;

  const walk = async (dir, prefix) => {
    const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const d of dirents) {
      if (d.name.startsWith('.') || d.isSymbolicLink()) continue;
      const full = path.join(dir, d.name);
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (items.length < 500) await walk(full, rel);
      } else if (d.isFile()) {
        try {
          const st = await fs.stat(full);
          totalFiles++;
          totalSize += st.size;
          if (items.length < 500) {
            items.push({
              path: rel,
              name: d.name,
              size: st.size,
              kind: kindOfFile(d.name),
              mtime: st.mtime.toISOString(),
            });
          }
        } catch {
          // Ignore vanished entry
        }
      }
    }
  };
  await walk(abs, '');
  items.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
  return { items, totalFiles, totalSize, truncated: totalFiles > items.length };
}

export async function getPublicShareInfo(token, req) {
  const { share, target, stat } = await resolveActiveShare(token);
  const unlocked = !share.passwordHash || (await hasValidUnlockCookie(req, share.id));
  const base = {
    id: share.id,
    name: share.name,
    type: stat.isDirectory() ? 'dir' : 'file',
    size: stat.isDirectory() ? null : stat.size,
    note: share.note,
    expiresAt: share.expiresAt,
    maxDownloads: share.maxDownloads,
    downloads: share.downloads,
    requiresPassword: Boolean(share.passwordHash),
    unlocked,
  };
  if (!unlocked) return base;
  if (stat.isDirectory()) return { ...base, ...(await listSharedFolder(target.abs)) };
  return base;
}

export async function unlockPublicShare(token, password, ip, res, secure = false) {
  const { share } = await resolveActiveShare(token);
  let signedVal = '';
  if (share.passwordHash) {
    const key = checkPwThrottle(ip, share.id);
    if (!(await verifySharePw(password, share.passwordHash))) {
      recordPwFail(key);
      throw new HttpError(401, 'Incorrect password');
    }
    pwFails.delete(key);
    signedVal = await signUnlockToken(share.id);
    const cookie = [
      `halo_sh_${share.id.slice(0, 12)}=${signedVal}`,
      `Path=/api/public/shares/${share.id}`,
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${UNLOCK_TTL_SEC}`,
      config.secureCookies || secure ? 'Secure' : '',
    ]
      .filter(Boolean)
      .join('; ');
    res.setHeader('set-cookie', cookie);
  }
  return getPublicShareInfo(token, {
    headers: { cookie: signedVal ? `halo_sh_${share.id.slice(0, 12)}=${signedVal}` : '' },
  });
}

function shouldCountShareDownload(req, fileSize) {
  if (req.method === 'HEAD') return false;
  const rangeHdr = String(req.headers.range ?? '').trim();
  if (!rangeHdr) return true;
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr);
  if (!m) return true;
  if (m[1] === '' && m[2] === '') return false;
  // Resolve effective start byte (including suffix ranges like bytes=-999999999 that download from byte 0)
  const start = m[1] === '' ? Math.max(0, (fileSize ?? 0) - Number(m[2])) : Number(m[1]);
  return start === 0;
}

export async function downloadPublicShare(req, res, token, sub, ip) {
  // Verify password BEFORE acquiring shareMutex so slow scrypt checks cannot block all share operations.
  const precheck = await resolveActiveShare(token);
  if (precheck.share.passwordHash && !(await hasValidUnlockCookie(req, precheck.share.id))) {
    const pw = req.headers['x-share-password'];
    const key = checkPwThrottle(ip, precheck.share.id);
    if (!pw || !(await verifySharePw(pw, precheck.share.passwordHash))) {
      if (pw) recordPwFail(key);
      throw new HttpError(401, 'Password required');
    }
    pwFails.delete(key);
  }

  const prepared = await shareMutex(async () => {
    const { all, share, target, stat } = await resolveActiveShare(token);

    let dlTarget = target;
    let dlSize = stat.size;
    if (sub && stat.isDirectory()) {
      const subParts = cleanRelSegments(sub);
      const subAbs = path.join(target.abs, ...subParts);
      const shareReal = await fs.realpath(target.abs);
      let subReal;
      try {
        subReal = await fs.realpath(subAbs);
      } catch {
        throw new HttpError(404, 'File not found in shared folder');
      }
      if (!isWithin(shareReal, subReal) || (await isProtectedConfigPath(subReal))) {
        throw new HttpError(403, 'Outside shared folder');
      }
      const subSt = await fs.stat(subReal);
      dlSize = subSt.size;
      dlTarget = {
        root: target.root,
        abs: subReal,
        rel: [target.rel, ...subParts].filter(Boolean).join('/'),
      };
    }

    if (shouldCountShareDownload(req, dlSize)) {
      share.downloads = (share.downloads ?? 0) + 1;
      await saveShares(all);
    }
    return dlTarget;
  });

  return sendFileOrFolderZip(req, res, prepared, false);
}

const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function renderPublicSharePage(token, nonce = '') {
  const tok = String(token ?? '');
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(tok)) throw new HttpError(400, 'Invalid share token');
  const safeTok = escHtml(tok);
  const nonceAttr = nonce ? ` nonce="${escHtml(nonce)}"` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>Shared download · Halo</title>
<style>
  :root{--bg:#09090f;--card:#13131d;--card2:#1b1b29;--line:rgba(255,255,255,.1);--ink:#f4f4f8;--muted:#a4a6ba;--accent:#2dd4bf;--accent2:#38bdf8;--danger:#fb7185;}
  *{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:20px;background:radial-gradient(ellipse at top,#162030 0%,var(--bg) 60%);color:var(--ink);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
  .card{width:min(680px,100%);background:rgba(19,19,29,.9);backdrop-filter:blur(16px);border:1px solid var(--line);border-radius:20px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
  .top{display:flex;align-items:center;gap:14px}.ico{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;background:var(--card2);border:1px solid var(--line);font-size:22px;flex:none}
  h1{margin:0;font-size:20px;word-break:break-word}.meta{margin:4px 0 0;color:var(--muted);font-size:13px}
  .note{margin:18px 0 0;padding:12px 14px;border-radius:12px;background:var(--card2);border:1px solid var(--line);color:var(--muted);white-space:pre-wrap}
  .actions{margin-top:20px;display:flex;flex-wrap:wrap;gap:10px}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:10px 18px;border-radius:12px;border:1px solid var(--line);background:var(--card2);color:var(--ink);font:500 14px/1 inherit;text-decoration:none;cursor:pointer}
  .btn-primary{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#041317;border-color:transparent;font-weight:600}
  .btn:hover{filter:brightness(1.08)}
  .btn:focus-visible,.pw input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .pw{margin-top:20px;display:flex;gap:10px}.pw input{flex:1;padding:10px 14px;border-radius:12px;border:1px solid var(--line);background:var(--card2);color:var(--ink);font:inherit}
  .err{color:var(--danger);margin-top:10px;font-size:13px}
  .list{margin:20px 0 0;padding:0;list-style:none;max-height:360px;overflow:auto;border:1px solid var(--line);border-radius:14px;background:var(--card2)}
  .list li{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line)}.list li:last-child{border-bottom:0}
  .list .fn{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
  .list .sz{color:var(--muted);font-size:12px;white-space:nowrap}.list a{color:var(--accent);text-decoration:none;font-size:12.5px;font-weight:500}
  .foot{margin-top:18px;color:var(--muted);font-size:12px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
</style>
</head>
<body>
<main class="card" id="app"><p class="meta">Loading shared item…</p></main>
<script${nonceAttr}>
const token = ${JSON.stringify(tok)};
const app = document.getElementById('app');
const fmtBytes = (n) => { if (!n || n <= 0) return '0 B'; const u = ['B','KB','MB','GB','TB']; const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1000))); return (n / 1000 ** i).toFixed(i === 0 ? 0 : 1) + ' ' + u[i]; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const dlUrl = (sub) => '/api/public/shares/' + encodeURIComponent(token) + '/download' + (sub ? '?sub=' + encodeURIComponent(sub) : '');
function render(d, err) {
  if (!d) { app.innerHTML = '<div class="top"><div class="ico" aria-hidden="true">🔒</div><div><h1>Unavailable</h1><p class="meta">' + esc(err || 'This share link is invalid or has expired.') + '</p></div></div>'; return; }
  document.title = d.name + ' · Halo Share';
  const metaParts = [d.type === 'dir' ? (d.totalFiles != null ? d.totalFiles + ' file' + (d.totalFiles === 1 ? '' : 's') + ' · ' + fmtBytes(d.totalSize) : 'Shared folder') : fmtBytes(d.size)];
  if (d.expiresAt) metaParts.push('Expires ' + new Date(d.expiresAt).toLocaleString());
  if (d.maxDownloads) metaParts.push(d.downloads + ' / ' + d.maxDownloads + ' downloads');
  let body = '<div class="top"><div class="ico" aria-hidden="true">' + (d.type === 'dir' ? '📁' : '📄') + '</div><div><h1>' + esc(d.name) + '</h1><p class="meta">' + esc(metaParts.join(' · ')) + '</p></div></div>';
  if (d.note) body += '<div class="note">' + esc(d.note) + '</div>';
  if (!d.unlocked) {
    body += '<form class="pw" id="pwf"><label for="pwi" class="sr-only">Share password</label><input type="password" id="pwi" name="password" autocomplete="current-password" placeholder="Enter password to unlock…" required autofocus /><button class="btn btn-primary" type="submit">Unlock</button></form>';
    if (err) body += '<p class="err" role="alert">' + esc(err) + '</p>';
  } else {
    body += '<div class="actions"><a class="btn btn-primary" href="' + dlUrl() + '" download>' + (d.type === 'dir' ? '⬇ Download folder (.zip)' : '⬇ Download file') + '</a></div>';
    if (d.type === 'dir' && Array.isArray(d.items) && d.items.length) {
      body += '<ul class="list">' + d.items.map((f) => '<li><span class="fn" title="' + esc(f.path) + '">' + esc(f.path) + '</span><span class="sz">' + fmtBytes(f.size) + '</span><a href="' + dlUrl(f.path) + '" aria-label="Download ' + esc(f.name || f.path) + '" download>Download</a></li>').join('') + '</ul>';
      if (d.truncated) body += '<p class="meta" style="margin-top:8px">Showing first 500 files — download the folder .zip to get everything.</p>';
    }
  }
  body += '<div class="foot"><span>Shared via Halo</span><span>Link ID: ${safeTok.slice(0, 8)}…</span></div>';
  app.innerHTML = body;
  const f = document.getElementById('pwf');
  if (f) f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = document.getElementById('pwi').value;
    const r = await fetch('/api/public/shares/' + encodeURIComponent(token) + '/unlock', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-halo': '1' }, body: JSON.stringify({ password: pw }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) render(d, j.error || 'Incorrect password');
    else render(j);
  });
}
fetch('/api/public/shares/' + encodeURIComponent(token), { credentials: 'same-origin' }).then(async (r) => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) render(null, j.error);
  else render(j);
}).catch(() => render(null, 'Could not reach the server.'));
</script>
</body>
</html>`;
}

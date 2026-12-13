// Unified zero-dependency ZIP archive writer:
// - buildZipBuffer(entries) for bounded in-memory bundles (diagnostics, flash config backup)
// - streamFolderZip(res, dirAbs, baseName, headers) for streaming multi-GB folder downloads with backpressure
import fsp from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { HttpError } from './util.mjs';

const MIN_DOS_MS = Date.UTC(1980, 0, 2);
const MAX_DOS_MS = Date.UTC(2107, 11, 30);

function toDosDateTime(rawDate) {
  const ms = rawDate instanceof Date && !Number.isNaN(rawDate.getTime()) ? rawDate.getTime() : Date.now();
  const d = new Date(Math.min(Math.max(ms, MIN_DOS_MS), MAX_DOS_MS));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export function buildZipBuffer(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const { time, date } = toDosDateTime(new Date());

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const crc = zlib.crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename
    local.writeUInt16LE(0, 8); // Stored (no compression)
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const cdStart = offset;
  let cdLen = 0;
  for (const buf of central) {
    parts.push(buf);
    cdLen += buf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdLen, 12);
  eocd.writeUInt32LE(cdStart, 16);
  parts.push(eocd);

  return Buffer.concat(parts);
}

const zipContentDisposition = (filename) =>
  `attachment; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`;

export async function streamFolderZip(res, dirAbs, baseName, optsOrHeaders = {}) {
  // Support both ({ headers, headOnly, skipEntry }) and legacy direct headers map
  const isOpts =
    optsOrHeaders &&
    typeof optsOrHeaders === 'object' &&
    ('headers' in optsOrHeaders || 'headOnly' in optsOrHeaders || 'skipEntry' in optsOrHeaders);
  const headers = isOpts ? optsOrHeaders.headers ?? {} : optsOrHeaders ?? {};
  const headOnly = isOpts ? Boolean(optsOrHeaders.headOnly) : false;
  const skipEntry = isOpts && typeof optsOrHeaders.skipEntry === 'function' ? optsOrHeaders.skipEntry : null;

  const files = [];
  let totalBytes = 0;

  const walk = async (dir, prefix) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isSymbolicLink()) continue; // never traverse symlinks inside folder downloads
      const full = path.join(dir, e.name);
      if (skipEntry && (await skipEntry(full))) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const entryOverhead = 92 + Buffer.byteLength(`${baseName}/${rel}/`, 'utf8') * 2;
      if (e.isDirectory()) {
        files.push({ rel: `${rel}/`, dir: true, mtime: new Date() });
        totalBytes += entryOverhead;
        await walk(full, rel);
      } else if (e.isFile()) {
        const st = await fsp.stat(full);
        files.push({ rel, full, dir: false, size: st.size, mtime: st.mtime });
        totalBytes += st.size + entryOverhead;
      }
      if (files.length > 65_000) {
        throw new HttpError(413, 'Too many files for one zip (over 65,000). Download smaller folders.');
      }
    }
  };

  await walk(dirAbs, '');
  if (totalBytes + 64 > 4 * 2 ** 30 - 1) {
    throw new HttpError(413, 'Folders over 4 GB cannot be zipped in the browser. Use an SMB share for large copies.');
  }

  const outHeaders = {
    ...headers,
    'content-type': 'application/zip',
    'content-disposition': headers['content-disposition'] ?? zipContentDisposition(`${baseName}.zip`),
  };
  res.writeHead(200, outHeaders);
  if (headOnly) {
    res.end();
    return;
  }
  const central = [];
  let offset = 0;
  let closed = false;
  res.once('close', () => {
    closed = true;
  });

  const writeChunk = (buf) =>
    new Promise((resolve, reject) => {
      if (closed || res.destroyed) return reject(new Error('Download cancelled'));
      offset += buf.length;
      if (res.write(buf)) return resolve();
      const onDrain = () => {
        res.off('close', onClose);
        resolve();
      };
      const onClose = () => {
        res.off('drain', onDrain);
        reject(new Error('Download cancelled'));
      };
      res.once('drain', onDrain);
      res.once('close', onClose);
    });

  for (const f of files) {
    const nameBuf = Buffer.from(`${baseName}/${f.rel}`, 'utf8');
    const { time, date } = toDosDateTime(f.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6); // UTF-8 + Data Descriptor
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt16LE(nameBuf.length, 26);

    const localOffset = offset;
    await writeChunk(local);
    await writeChunk(nameBuf);

    let crc = 0;
    let written = 0;
    if (!f.dir) {
      for await (const chunk of createReadStream(f.full)) {
        crc = zlib.crc32(chunk, crc);
        written += chunk.length;
        await writeChunk(chunk);
      }
    }

    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc >>> 0, 4);
    desc.writeUInt32LE(written, 8);
    desc.writeUInt32LE(written, 12);
    await writeChunk(desc);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0808, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(written, 20);
    cd.writeUInt32LE(written, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE((((f.dir ? 0o40755 : 0o100644) << 16) | (f.dir ? 0x10 : 0)) >>> 0, 38);
    cd.writeUInt32LE(localOffset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
  }

  const cdStart = offset;
  for (const cd of central) await writeChunk(cd);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(offset - cdStart, 12);
  eocd.writeUInt32LE(cdStart, 16);
  await writeChunk(eocd);
  res.end();
}

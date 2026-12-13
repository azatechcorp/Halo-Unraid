// Docker Image Builds: build workspaces (/config/builds), directory browser,
// workspace file editor, live docker build / buildx execution (local workspace or Git repo),
// job cancellation, and persistent build history.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config, p } from './config.mjs';
import {
  HttpError,
  createMutex,
  isProtectedConfigPath,
  isSensitiveEnvKey,
  log,
  readJson,
  writeJson,
} from './util.mjs';
import { dockerSocketAvailable, invalidateContainersCache } from './docker.mjs';
import { invalidateUsageIndex } from './resources.mjs';
import { getDockerConfigDir } from './docker-settings.mjs';

const BUILDS_DIR = () => config.buildsDir;
const TMP_BUILDS_DIR = () => p.conf('.tmp-builds');
const STACKS_DIR = () => p.conf('stacks');
const HISTORY_FILE = () => p.conf('build-history.json');
const MAX_FILE_BYTES = 512 * 1024;
const BUILD_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_LINES = 2000;
const MAX_HISTORY = 50;

const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const IMAGE_TAG_RE = /^[a-z0-9][a-z0-9._/:@-]{0,200}$/i;
const PLATFORM_RE = /^[a-z0-9_-]+\/[a-z0-9_/-]+$/i;
const TARGET_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const ARG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const LABEL_KEY_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const NET_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const SHM_RE = /^\d+[bkmg]?$/i;
const HOST_RE = /^[a-zA-Z0-9._-]+:[a-zA-Z0-9.:-]+$/;
const ULIMIT_RE = /^[a-z]+=\d+(?::\d+)?$/i;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const CACHE_SPEC_RE = /^[a-zA-Z0-9._/:=,@-]+$/;
const ISOLATION_MODES = new Set(['', 'default', 'process', 'hyperv']);
const SKIP_ENTRIES = new Set(['.git', 'node_modules']);
const SECRET_ENV_KEYS = ['UNRAID_API_KEY', 'HALO_ADMIN_PASSWORD', 'HALO_ADMIN_USER'];

const STARTER_DOCKERFILE = `# Starter Dockerfile — customize for your image
FROM alpine:3.21

WORKDIR /app
RUN apk add --no-cache curl ca-certificates

CMD ["sh", "-c", "echo 'Image built with Halo'"]
`;

const jobs = new Map(); // id -> job object
const activeChildren = new Map(); // id -> ChildProcess
const historyMutex = createMutex();
let buildxAvailableCache = null;

const fileExists = (target) => fs.access(target).then(() => true, () => false);

async function withinReal(rootDir, target) {
  try {
    const [rRoot, rTarget] = await Promise.all([fs.realpath(rootDir), fs.realpath(target)]);
    return rTarget === rRoot || rTarget.startsWith(rRoot + path.sep);
  } catch {
    return false;
  }
}

export async function initBuilds() {
  const dir = BUILDS_DIR();
  await fs.mkdir(dir, { recursive: true });
  const entries = await fs.readdir(dir).catch(() => []);
  if (entries.length === 0) {
    await fs.writeFile(path.join(dir, 'Dockerfile'), STARTER_DOCKERFILE, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
}

/* ----------------------------------------------------- Context Resolution */
function getAllowedRoots() {
  const roots = [
    { id: 'builds', alias: '/builds', label: 'Builds workspace', path: path.resolve(BUILDS_DIR()) },
    { id: 'stacks', alias: '/stacks', label: 'Stacks', path: path.resolve(STACKS_DIR()) },
  ];
  if (config.mntBase) {
    roots.push({ id: 'mnt', alias: '/mnt', label: 'Host storage (/mnt)', path: path.resolve(config.mntBase) });
  }
  return roots;
}

/**
 * Resolves a user-supplied build context path into an absolute host directory
 * strictly within one of the allowed roots (`/builds`, `/stacks`, or `/mnt`).
 * Returns `{ absPath, displayPath, root }`.
 */
export async function resolveBuildContext(rawContext, { mustExist = true } = {}) {
  await initBuilds();
  const raw = String(rawContext ?? '/builds').trim().replace(/\\/g, '/') || '/builds';
  if (raw.includes('\0') || raw.length > 512) throw new HttpError(400, 'Invalid build context path');

  const roots = getAllowedRoots();
  let matchedRoot = null;
  let rel = '';

  const normalized = raw.replace(/\/+$/, '') || '/';
  for (const r of roots) {
    const rootPosix = r.path.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized === r.alias || normalized.startsWith(`${r.alias}/`)) {
      matchedRoot = r;
      rel = normalized.slice(r.alias.length).replace(/^\/+/, '');
      break;
    }
    if (normalized === rootPosix || normalized.startsWith(`${rootPosix}/`)) {
      matchedRoot = r;
      rel = normalized.slice(rootPosix.length).replace(/^\/+/, '');
      break;
    }
  }

  // Relative workspace name like "my-app" resolves under /builds/my-app
  if (!matchedRoot && !raw.startsWith('/')) {
    matchedRoot = roots[0];
    rel = raw.replace(/^\/+|\/+$/g, '');
  }

  if (!matchedRoot) {
    throw new HttpError(
      400,
      'Build context must be inside /builds, /stacks, or /mnt (e.g. /builds or /builds/my-app)',
    );
  }

  const segs = rel ? rel.split('/').filter(Boolean) : [];
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || seg.startsWith('.tmp-')) {
      throw new HttpError(400, 'Build context path cannot contain traversal segments');
    }
  }

  const absPath = path.resolve(matchedRoot.path, ...segs);
  if (absPath !== matchedRoot.path && !absPath.startsWith(matchedRoot.path + path.sep)) {
    throw new HttpError(400, 'Build context escapes allowed root');
  }

  if (mustExist) {
    if (!(await fileExists(absPath))) throw new HttpError(404, `Build context folder not found: ${raw}`);
    const st = await fs.stat(absPath);
    if (!st.isDirectory()) throw new HttpError(400, 'Build context must be a directory');
    if (!(await withinReal(matchedRoot.path, absPath))) {
      throw new HttpError(400, 'Build context symlink escapes allowed root');
    }
  }
  if (matchedRoot.id === 'mnt' && (await isProtectedConfigPath(absPath))) {
    throw new HttpError(403, 'Halo’s own configuration folder is protected and cannot be used as a build context');
  }

  const displayPath = segs.length ? `${matchedRoot.alias}/${segs.join('/')}` : matchedRoot.alias;
  return { absPath, displayPath, root: matchedRoot };
}

function sanitizeRelPath(raw) {
  const s = String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  if (!s || s.includes('\0') || s.length > 260) throw new HttpError(400, 'Invalid file path');
  const segs = s.split('/').filter(Boolean);
  if (segs.length === 0 || segs.length > 8) throw new HttpError(400, 'Invalid file path depth');
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || seg === '.git' || /[\x00-\x1f<>:"|?*]/.test(seg)) {
      throw new HttpError(400, `Invalid path segment "${seg}"`);
    }
  }
  return segs.join('/');
}

async function resolveContextFile(contextAbs, relPath, { createParents = false } = {}) {
  const clean = sanitizeRelPath(relPath);
  const full = path.resolve(contextAbs, ...clean.split('/'));
  if (full !== contextAbs && !full.startsWith(contextAbs + path.sep)) {
    throw new HttpError(400, 'File path escapes build context');
  }
  const parentDir = path.dirname(full);
  if (createParents) {
    let cur = contextAbs;
    const parts = clean.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      await fs.mkdir(cur, { recursive: true });
      if (!(await withinReal(contextAbs, cur))) throw new HttpError(400, 'Path escapes build context');
    }
  } else if (await fileExists(parentDir)) {
    if (!(await withinReal(contextAbs, parentDir))) throw new HttpError(400, 'Path escapes build context');
  }
  // Always lstat unconditionally so dangling symlinks are caught even when their target does not exist.
  let st = null;
  try {
    st = await fs.lstat(full);
  } catch {
    // File does not exist yet
  }
  if (st) {
    if (st.isSymbolicLink() || !(await withinReal(contextAbs, full))) {
      throw new HttpError(400, 'Symlinks and escaping paths are not allowed');
    }
  }
  return { clean, full };
}

/* ------------------------------------------- Workspaces & Folder Browser */
export async function listBuildWorkspaces() {
  await initBuilds();
  const roots = [];
  for (const r of getAllowedRoots()) {
    const available = await fileExists(r.path);
    roots.push({ id: r.id, alias: r.alias, label: r.label, available });
  }
  const dir = BUILDS_DIR();
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const workspaces = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.tmp-')) continue;
    const full = path.join(dir, e.name);
    const hasDockerfile = await fileExists(path.join(full, 'Dockerfile'));
    workspaces.push({
      name: e.name,
      context: `/builds/${e.name}`,
      hasDockerfile,
    });
  }
  workspaces.sort((a, b) => a.name.localeCompare(b.name));
  const rootHasDockerfile = await fileExists(path.join(dir, 'Dockerfile'));
  return {
    defaultContext: '/builds',
    rootHasDockerfile,
    roots,
    workspaces,
    buildxAvailable: await detectBuildx(),
  };
}

export async function browseBuildDirs(rawPath = '/builds') {
  const { absPath, displayPath, root } = await resolveBuildContext(rawPath, { mustExist: true });
  const entries = await fs.readdir(absPath, { withFileTypes: true }).catch(() => []);
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.tmp-') || SKIP_ENTRIES.has(e.name) || e.isSymbolicLink()) {
      continue;
    }
    const full = path.join(absPath, e.name);
    if (root.id === 'mnt' && (await isProtectedConfigPath(full))) continue;
    const hasDockerfile = await fileExists(path.join(full, 'Dockerfile'));
    dirs.push({
      name: e.name,
      path: `${displayPath}/${e.name}`,
      hasDockerfile,
    });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parent =
    displayPath !== root.alias
      ? displayPath.split('/').slice(0, -1).join('/') || root.alias
      : null;
  const hasDockerfile = await fileExists(path.join(absPath, 'Dockerfile'));
  return { path: displayPath, parent, root: root.alias, hasDockerfile, dirs };
}

export async function createBuildWorkspace(rawName) {
  await initBuilds();
  const name = String(rawName ?? '').trim();
  if (!WORKSPACE_NAME_RE.test(name) || name.includes('..') || name.startsWith('.')) {
    throw new HttpError(400, 'Workspace name may only use letters, numbers, dots, dashes and underscores');
  }
  const dir = path.join(BUILDS_DIR(), name);
  if (await fileExists(dir)) throw new HttpError(409, `Workspace "${name}" already exists`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Dockerfile'), STARTER_DOCKERFILE, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return { name, context: `/builds/${name}` };
}

/* ----------------------------------------------------- Build Context Files */
function rankBuildRoot(entry) {
  if (entry.name === 'Dockerfile') return 0;
  if (entry.name === '.dockerignore') return 1;
  return entry.isDirectory() ? 2 : 3;
}

async function walkFiles(baseDir, relPrefix, out, depth = 0, limit = 800, skipProtected = false) {
  if (depth > 4 || out.length >= limit) return;
  const entries = await fs.readdir(baseDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => {
    if (depth === 0) {
      const d = rankBuildRoot(a) - rankBuildRoot(b);
      if (d !== 0) return d;
    } else if (a.isDirectory() !== b.isDirectory()) {
      return a.isDirectory() ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
  for (const e of entries) {
    if (out.length >= limit) break;
    if (SKIP_ENTRIES.has(e.name) || e.name.startsWith('.tmp-') || e.isSymbolicLink()) continue;
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    const full = path.join(baseDir, e.name);
    if (skipProtected && (await isProtectedConfigPath(full))) continue;
    if (e.isDirectory()) {
      out.push({ path: rel, name: e.name, type: 'dir', size: 0, locked: false });
      const childLimit = depth === 0 ? Math.min(limit, out.length + 150) : limit;
      await walkFiles(full, rel, out, depth + 1, childLimit, skipProtected);
    } else if (e.isFile()) {
      const st = await fs.stat(full).catch(() => null);
      out.push({ path: rel, name: e.name, type: 'file', size: st?.size ?? 0, locked: false });
    }
  }
}

export async function listBuildFiles(rawContext = '/builds') {
  const { absPath, displayPath, root } = await resolveBuildContext(rawContext, { mustExist: true });
  const files = [];
  await walkFiles(absPath, '', files, 0, 800, root.id === 'mnt');
  return { context: displayPath, files };
}

export async function readBuildFile(rawContext, relPath) {
  const { absPath } = await resolveBuildContext(rawContext, { mustExist: true });
  const { clean, full } = await resolveContextFile(absPath, relPath);
  if (!(await fileExists(full))) throw new HttpError(404, 'File not found');
  const st = await fs.stat(full);
  if (st.isDirectory()) throw new HttpError(400, 'Cannot open a folder as a text file');
  if (st.size > MAX_FILE_BYTES) throw new HttpError(413, 'File exceeds 512 KiB editor limit');
  const buf = await fs.readFile(full);
  if (buf.subarray(0, 8192).includes(0)) {
    throw new HttpError(415, 'Binary files cannot be edited in the text editor');
  }
  return { path: clean, content: buf.toString('utf8'), size: st.size };
}

export async function writeBuildFile(rawContext, relPath, content) {
  const { absPath } = await resolveBuildContext(rawContext, { mustExist: true });
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
    throw new HttpError(413, 'File exceeds 512 KiB editor limit');
  }
  const { clean, full } = await resolveContextFile(absPath, relPath, { createParents: true });
  const tmp = `${full}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, full);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return { ok: true, path: clean, size: Buffer.byteLength(text, 'utf8') };
}

export async function mkdirBuildDir(rawContext, relPath) {
  const { absPath } = await resolveBuildContext(rawContext, { mustExist: true });
  const { clean, full } = await resolveContextFile(absPath, relPath, { createParents: true });
  await fs.mkdir(full, { recursive: true });
  if (!(await withinReal(absPath, full))) throw new HttpError(400, 'Path escapes build context');
  return { ok: true, path: clean };
}

export async function renameBuildFile(rawContext, oldPath, newPath) {
  const { absPath } = await resolveBuildContext(rawContext, { mustExist: true });
  const src = await resolveContextFile(absPath, oldPath);
  if (!(await fileExists(src.full))) throw new HttpError(404, 'Source file not found');
  const dst = await resolveContextFile(absPath, newPath, { createParents: true });
  if (await fileExists(dst.full)) throw new HttpError(409, 'A file with that name already exists');
  await fs.rename(src.full, dst.full);
  return { ok: true, path: dst.clean };
}

export async function deleteBuildFile(rawContext, relPath) {
  const { absPath } = await resolveBuildContext(rawContext, { mustExist: true });
  const { full } = await resolveContextFile(absPath, relPath);
  if (!(await fileExists(full))) throw new HttpError(404, 'File not found');
  await fs.rm(full, { recursive: true, force: true });
  return { ok: true };
}

/* --------------------------------------------------------- Build Validation */
function validateGitUrl(raw) {
  const url = String(raw ?? '').trim();
  if (!url || url.length > 512 || /[\s\0]/.test(url)) throw new HttpError(400, 'Invalid git URL');
  if (/^https?:\/\//i.test(url) || /^ssh:\/\//i.test(url)) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new HttpError(400, 'Invalid git URL');
    }
    if (!u.hostname || u.hostname.startsWith('-') || u.username.startsWith('-')) {
      throw new HttpError(400, 'Invalid git hostname');
    }
    return url;
  }
  if (/^git@[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9._/-]+$/.test(url) && !url.includes('..')) {
    return url;
  }
  throw new HttpError(400, 'Git URL must be http(s) or ssh (git@host:repo.git)');
}

function validateGitBranch(raw) {
  if (raw == null || raw === '') return null;
  const b = String(raw).trim();
  if (!BRANCH_RE.test(b) || b.startsWith('-') || b.includes('..') || b.includes('@{')) {
    throw new HttpError(400, 'Invalid git branch name');
  }
  return b;
}

function parseList(raw) {
  if (Array.isArray(raw)) return raw.map((s) => String(s ?? '').trim()).filter(Boolean);
  return String(raw ?? '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function validateBuildInput(input = {}) {
  const source = input.source === 'git' ? 'git' : 'workspace';
  const tags = parseList(input.tags);
  if (tags.length === 0) {
    throw new HttpError(400, 'Provide at least one image tag (e.g. my-image:latest)');
  }
  if (tags.length > 20) throw new HttpError(400, 'Too many image tags (max 20)');
  for (const t of tags) {
    if (!IMAGE_TAG_RE.test(t) || t.startsWith('-')) {
      throw new HttpError(400, `Invalid image tag: "${t}"`);
    }
  }

  const dockerfile = String(input.dockerfile ?? '').trim();
  let cleanDockerfile = '';
  if (dockerfile) {
    if (dockerfile.startsWith('-')) throw new HttpError(400, 'Invalid Dockerfile path');
    cleanDockerfile = sanitizeRelPath(dockerfile);
  }

  const target = String(input.target ?? '').trim();
  if (target && (!TARGET_RE.test(target) || target.startsWith('-'))) {
    throw new HttpError(400, `Invalid target stage: "${target}"`);
  }

  const platforms = parseList(input.platforms);
  for (const pl of platforms) {
    if (!PLATFORM_RE.test(pl) || pl.startsWith('-')) {
      throw new HttpError(400, `Invalid platform "${pl}" (e.g. linux/amd64, linux/arm64)`);
    }
  }

  const buildArgs = [];
  for (const row of Array.isArray(input.buildArgs) ? input.buildArgs : []) {
    const key = String(row?.key ?? '').trim();
    if (!key) continue;
    if (!ARG_KEY_RE.test(key)) throw new HttpError(400, `Invalid build arg name "${key}"`);
    const value = String(row?.value ?? '');
    if (/[\r\n\0]/.test(value)) throw new HttpError(400, `Build arg "${key}" cannot contain newlines`);
    buildArgs.push({ key, value });
  }

  const labels = [];
  for (const row of Array.isArray(input.labels) ? input.labels : []) {
    const key = String(row?.key ?? '').trim();
    if (!key) continue;
    if (!LABEL_KEY_RE.test(key) || key.startsWith('-')) {
      throw new HttpError(400, `Invalid label key "${key}"`);
    }
    const value = String(row?.value ?? '');
    if (/[\r\n\0]/.test(value)) throw new HttpError(400, `Label "${key}" cannot contain newlines`);
    labels.push({ key, value });
  }

  const network = String(input.network ?? '').trim();
  if (network && (!NET_RE.test(network) || network.startsWith('-'))) {
    throw new HttpError(400, `Invalid network mode "${network}"`);
  }

  const shmSize = String(input.shmSize ?? '').trim();
  if (shmSize && !SHM_RE.test(shmSize)) {
    throw new HttpError(400, `Invalid shm-size "${shmSize}" (e.g. 64m, 256m, 1g)`);
  }

  const isolation = String(input.isolation ?? '').trim();
  if (!ISOLATION_MODES.has(isolation)) throw new HttpError(400, `Invalid isolation "${isolation}"`);

  const cacheFrom = parseList(input.cacheFrom);
  const cacheTo = parseList(input.cacheTo);
  for (const c of [...cacheFrom, ...cacheTo]) {
    if (!CACHE_SPEC_RE.test(c) || c.startsWith('-')) {
      throw new HttpError(400, `Invalid cache specification "${c}"`);
    }
  }

  const extraHosts = parseList(input.extraHosts);
  for (const h of extraHosts) {
    if (!HOST_RE.test(h) || h.startsWith('-')) {
      throw new HttpError(400, `Invalid extra host "${h}" (expected host:ip)`);
    }
  }

  const ulimits = parseList(input.ulimits);
  for (const u of ulimits) {
    if (!ULIMIT_RE.test(u)) {
      throw new HttpError(400, `Invalid ulimit "${u}" (expected name=soft or name=soft:hard)`);
    }
  }

  const git =
    source === 'git'
      ? {
          url: validateGitUrl(input.git?.url),
          branch: validateGitBranch(input.git?.branch),
          path: input.git?.path ? sanitizeRelPath(input.git.path) : '',
        }
      : null;

  return {
    source,
    context: source === 'workspace' ? String(input.context ?? '/builds').trim() || '/builds' : '',
    git,
    tags,
    load: input.load !== undefined ? Boolean(input.load) : true,
    push: Boolean(input.push),
    noCache: Boolean(input.noCache),
    pull: Boolean(input.pull),
    dockerfile: cleanDockerfile,
    target,
    platforms,
    buildArgs,
    labels,
    network,
    shmSize,
    isolation,
    cacheFrom,
    cacheTo,
    extraHosts,
    ulimits,
  };
}

async function detectBuildx() {
  if (buildxAvailableCache !== null) return buildxAvailableCache;
  buildxAvailableCache = await new Promise((resolve) => {
    const child = spawn('docker', ['buildx', 'version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  return buildxAvailableCache;
}

/* ----------------------------------------------------------- Build Runner */
function pruneJobs() {
  const now = Date.now();
  for (const [k, j] of jobs) {
    if (j.state !== 'running' && now - (j.finishedAt ?? j.startedAt) > 60 * 60_000) {
      jobs.delete(k);
    }
  }
  while (jobs.size > 50) {
    const oldest = [...jobs.entries()].find(([, j]) => j.state !== 'running');
    if (!oldest) break;
    jobs.delete(oldest[0]);
  }
}

function appendLines(job, chunk) {
  const text = String(chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    job.output.push(line.length > 500 ? `${line.slice(0, 500)}…` : line);
  }
  if (job.output.length > MAX_OUTPUT_LINES) {
    job.output.splice(0, job.output.length - MAX_OUTPUT_LINES);
  }
}

function runSubprocess(jobId, bin, args, cwd, job, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', DOCKER_BUILDKIT: '1', ...extraEnv };
    for (const k of SECRET_ENV_KEYS) delete env[k];
    if (config.dockerSocket.startsWith('/') && !process.env.DOCKER_HOST) {
      env.DOCKER_HOST = `unix://${config.dockerSocket}`;
    }
    const dockerCfgDir = getDockerConfigDir();
    if (dockerCfgDir && !process.env.DOCKER_CONFIG) {
      env.DOCKER_CONFIG = dockerCfgDir;
    }

    let settled = false;
    let killTimer = null;
    const child = spawn(bin, args, { cwd, env });
    activeChildren.set(jobId, child);

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (activeChildren.get(jobId) === child) activeChildren.delete(jobId);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (activeChildren.get(jobId) === child) activeChildren.delete(jobId);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }, 5000);
      killTimer.unref?.();
      reject(new HttpError(504, `${bin} timed out after 30 minutes`));
    }, BUILD_TIMEOUT_MS);
    timer.unref?.();

    const onChunk = (chunk) => {
      if (!settled) appendLines(job, chunk);
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(
        new HttpError(502, err.code === 'ENOENT' ? `${bin} is not installed on the server` : err.message),
      );
    });
    child.on('close', (code, signal) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (job.cancelled || signal === 'SIGTERM' || signal === 'SIGKILL') {
        reject(new HttpError(499, 'Build cancelled'));
      } else if (code === 0) {
        resolve();
      } else {
        const tail = job.output.slice(-4).join(' | ');
        reject(new HttpError(502, `${bin} exited with code ${code}${tail ? `: ${tail}` : ''}`));
      }
    });
  });
}

async function appendHistory(entry) {
  return historyMutex(async () => {
    const list = await readJson(HISTORY_FILE(), []);
    const next = [entry, ...(Array.isArray(list) ? list : [])].slice(0, MAX_HISTORY);
    await writeJson(HISTORY_FILE(), next);
  });
}

export async function startImageBuild(rawInput = {}) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Image builds need the Docker socket mounted (/var/run/docker.sock)');
  }
  const spec = validateBuildInput(rawInput);

  let workspaceResolved = null;
  if (spec.source === 'workspace') {
    workspaceResolved = await resolveBuildContext(spec.context, { mustExist: true });
    spec.context = workspaceResolved.displayPath;
  }

  pruneJobs();
  const id = `build-${crypto.randomBytes(5).toString('hex')}`;
  const startedAt = Date.now();
  const job = {
    id,
    state: 'running',
    cancelled: false,
    startedAt,
    finishedAt: null,
    durationMs: 0,
    spec,
    output: [],
    error: null,
  };
  jobs.set(id, job);

  void (async () => {
    let tmpDir = null;
    try {
      let contextDir;
      if (spec.source === 'git') {
        const tmpBase = TMP_BUILDS_DIR();
        tmpDir = path.join(tmpBase, id);
        await fs.mkdir(tmpBase, { recursive: true });
        const gitArgs = ['-c', 'protocol.file.allow=never', 'clone', '--depth', '1'];
        if (spec.git.branch) gitArgs.push('--branch', spec.git.branch);
        gitArgs.push('--', spec.git.url, tmpDir);
        job.output.push(`$ git clone ${spec.git.url}${spec.git.branch ? ` (${spec.git.branch})` : ''}`);
        await runSubprocess(id, 'git', gitArgs, tmpBase, job);
        contextDir = spec.git.path ? path.resolve(tmpDir, ...spec.git.path.split('/')) : tmpDir;
        if (!(await fileExists(contextDir)) || !(await withinReal(tmpDir, contextDir))) {
          throw new HttpError(400, `Subfolder not found in repository: ${spec.git.path}`);
        }
      } else {
        contextDir = workspaceResolved.absPath;
      }

      const useBuildx = await detectBuildx();
      const args = useBuildx ? ['buildx', 'build', '--progress=plain'] : ['build', '--progress=plain'];

      for (const tag of spec.tags) args.push('-t', tag);
      if (spec.dockerfile) {
        const dfFull = path.resolve(contextDir, ...spec.dockerfile.split('/'));
        if (!(await fileExists(dfFull)) || !(await withinReal(contextDir, dfFull))) {
          throw new HttpError(400, `Dockerfile not found: ${spec.dockerfile}`);
        }
        args.push('-f', dfFull);
      }
      if (spec.target) args.push('--target', spec.target);
      if (spec.platforms.length > 0) args.push('--platform', spec.platforms.join(','));
      if (spec.noCache) args.push('--no-cache');
      if (spec.pull) args.push('--pull');
      for (const a of spec.buildArgs) args.push('--build-arg', `${a.key}=${a.value}`);
      for (const l of spec.labels) args.push('--label', `${l.key}=${l.value}`);
      if (spec.network && spec.network !== 'default') args.push('--network', spec.network);
      if (spec.shmSize) args.push('--shm-size', spec.shmSize);
      if (spec.isolation && spec.isolation !== 'default') args.push('--isolation', spec.isolation);
      for (const cf of spec.cacheFrom) args.push('--cache-from', cf);
      for (const h of spec.extraHosts) args.push('--add-host', h);
      for (const u of spec.ulimits) args.push('--ulimit', u);

      if (useBuildx) {
        for (const ct of spec.cacheTo) args.push('--cache-to', ct);
        if (spec.push) args.push('--push');
        if (spec.load && !spec.push) args.push('--load');
      }

      args.push('.');
      job.output.push(`$ docker ${args.join(' ')}`);
      await runSubprocess(id, 'docker', args, contextDir, job);

      if (!useBuildx && spec.push) {
        for (const tag of spec.tags) {
          job.output.push(`$ docker push ${tag}`);
          await runSubprocess(id, 'docker', ['push', tag], contextDir, job);
        }
      }

      job.state = 'done';
      job.finishedAt = Date.now();
      job.durationMs = job.finishedAt - startedAt;
      invalidateUsageIndex();
      invalidateContainersCache();
      log('builds:', `built ${spec.tags.join(', ')} in ${Math.round(job.durationMs / 1000)}s`);
    } catch (err) {
      job.state = job.cancelled ? 'cancelled' : 'failed';
      job.error = err.message;
      job.finishedAt = Date.now();
      job.durationMs = job.finishedAt - startedAt;
      job.output.push(`ERROR: ${err.message}`);
      log('builds:', `build ${id} ${job.state}: ${err.message}`);
    } finally {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      await appendHistory({
        id,
        state: job.state,
        tags: spec.tags,
        source: spec.source,
        context: spec.source === 'workspace' ? spec.context : spec.git?.url ?? '',
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : new Date().toISOString(),
        durationMs: job.durationMs,
        error: job.error,
        spec,
        output: job.output.slice(-400),
      }).catch(() => {});
      // Trim completed job output in memory and schedule TTL eviction
      if (job.output.length > 400) job.output = job.output.slice(-400);
      const evict = setTimeout(() => {
        if (jobs.get(id)?.state !== 'running') jobs.delete(id);
      }, 60 * 60_000);
      evict.unref?.();
    }
  })();

  return { job: id };
}

export function getBuildJob(id) {
  const j = jobs.get(String(id ?? ''));
  if (!j) throw new HttpError(404, 'Build job not found (Halo may have restarted)');
  return {
    id: j.id,
    state: j.state,
    startedAt: new Date(j.startedAt).toISOString(),
    finishedAt: j.finishedAt ? new Date(j.finishedAt).toISOString() : null,
    durationMs: j.finishedAt ? j.durationMs : Date.now() - j.startedAt,
    tags: j.spec.tags,
    output: j.output,
    error: j.error,
  };
}

export function cancelBuildJob(id) {
  const j = jobs.get(String(id ?? ''));
  if (!j) throw new HttpError(404, 'Build job not found');
  if (j.state !== 'running') return { ok: true, state: j.state };
  j.cancelled = true;
  const child = activeChildren.get(j.id);
  if (child) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
  return { ok: true, state: 'cancelling' };
}

export function killAllBuilds() {
  for (const [id, child] of [...activeChildren]) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
    activeChildren.delete(id);
  }
}

export async function listBuildHistory({ includeSecrets = true } = {}) {
  const list = await readJson(HISTORY_FILE(), []);
  const arr = Array.isArray(list) ? list : [];
  if (includeSecrets) return arr;
  return arr.map((item) => {
    if (!item?.spec?.buildArgs?.length) return item;
    return {
      ...item,
      spec: {
        ...item.spec,
        buildArgs: item.spec.buildArgs.map((a) =>
          isSensitiveEnvKey(a?.key) && a?.value ? { ...a, value: '[redacted]' } : a,
        ),
      },
    };
  });
}

export function deleteBuildHistory(id) {
  const target = String(id ?? '');
  return historyMutex(async () => {
    const list = await readJson(HISTORY_FILE(), []);
    const arr = Array.isArray(list) ? list : [];
    const next = arr.filter((item) => item.id !== target);
    if (next.length === arr.length) throw new HttpError(404, 'Build history entry not found');
    await writeJson(HISTORY_FILE(), next);
    return { ok: true };
  });
}

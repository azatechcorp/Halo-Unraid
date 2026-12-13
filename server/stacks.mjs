// Docker Compose stacks & projects (/config/stacks/<name>), Git-synced stacks,
// Unraid Appstore template deployments, and shared environment variables.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { config, p } from './config.mjs';
import { HttpError, createMutex, log, readJson, redactDotEnv, writeJson } from './util.mjs';
import { dockerSocketAvailable, engine, invalidateContainersCache } from './docker.mjs';
import { buildUnraidCompose, renderAppStoreCompose, resolveDeployTemplate } from './appstore.mjs';
import { suppress } from './notify.mjs';
import { getAutoInjectEnv, getDockerConfigDir } from './docker-settings.mjs';

const DIR = () => p.conf('stacks');
const VAR_FILE = () => p.conf('variables.json');
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const EXTERNAL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const COMPOSE_FILES = ['docker-compose.yml', 'compose.yaml', 'compose.yml'];
const COMPOSE_BASENAME_RE = /^(?:docker-)?compose(?:\.[a-z0-9_-]+)?\.ya?ml$/i;
const SUBPROC_TIMEOUT_MS = 15 * 60_000;
const MAX_EXTERNAL_FILE_BYTES = 512 * 1024;

const jobs = new Map();
const activeChildren = new Set();
let jobSeq = 0;
const varMutex = createMutex();

const FORBIDDEN_VAR_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'HOME',
  'SHELL',
  'IFS',
  'ENV',
  'BASH_ENV',
  'SSLKEYLOGFILE',
  'UNRAID_API_KEY',
  'HALO_ADMIN_PASSWORD',
  'HALO_ADMIN_USER',
]);

const isDotEnvName = (rel) => {
  const base = path.posix.basename(String(rel ?? '').replace(/\\/g, '/')).toLowerCase();
  return base === '.env' || base.startsWith('.env.');
};

const fileExists = (f) => fs.access(f).then(() => true, () => false);

function safeId(id) {
  const s = String(id ?? '');
  if (!NAME_RE.test(s)) {
    throw new HttpError(
      400,
      'Invalid stack name: lowercase letters, numbers, dashes and underscores only (max 64)',
    );
  }
  return s;
}

function safeExternalId(id) {
  const s = String(id ?? '');
  if (!EXTERNAL_NAME_RE.test(s) || s.includes('..')) {
    throw new HttpError(400, 'Invalid stack name');
  }
  return s;
}

const stackDir = (id) => path.join(DIR(), safeId(id));

async function resolveExternalHostFile(hostPath, { allowEnv = false } = {}) {
  const raw = String(hostPath ?? '').trim();
  if (!raw || !raw.startsWith('/') || raw.includes('\0')) return null;
  const norm = path.posix.normalize(raw);
  if (norm.includes('..')) return null;
  const base = path.posix.basename(norm);
  if (allowEnv ? base !== '.env' : !COMPOSE_BASENAME_RE.test(base)) return null;

  const mappings = [
    ['/boot/config', config.bootConfig],
    ['/mnt', config.mntBase],
    [config.configDir, config.configDir],
  ];
  for (const [hostRoot, localRoot] of mappings) {
    if (!localRoot) continue;
    const cleanHost = hostRoot.replace(/\/+$/, '');
    if (norm === cleanHost || norm.startsWith(`${cleanHost}/`)) {
      const rel = norm.slice(cleanHost.length).replace(/^\/+/, '');
      const candidate = path.resolve(localRoot, rel);
      if ((await fileExists(candidate)) && (await withinReal(localRoot, candidate))) {
        return candidate;
      }
    }
  }
  return null;
}

async function readExternalComposeFiles(labels = {}) {
  const configFiles = String(labels['com.docker.compose.project.config_files'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const workingDir = String(labels['com.docker.compose.project.working_dir'] ?? '').trim();
  const candidates = [...configFiles];
  if (workingDir) {
    for (const f of COMPOSE_FILES) candidates.push(path.posix.join(workingDir, f));
  }

  let composeFile = null;
  for (const hostFile of candidates) {
    composeFile = await resolveExternalHostFile(hostFile);
    if (composeFile) break;
  }
  if (!composeFile) return { compose: '', env: undefined, hasCompose: false, hasEnv: false };

  let compose = '';
  try {
    const st = await fs.stat(composeFile);
    if (st.size <= MAX_EXTERNAL_FILE_BYTES) {
      compose = await fs.readFile(composeFile, 'utf8');
    }
  } catch {
    return { compose: '', env: undefined, hasCompose: false, hasEnv: false };
  }

  let env;
  let hasEnv = false;
  const envCandidate = workingDir
    ? await resolveExternalHostFile(path.posix.join(workingDir, '.env'), { allowEnv: true })
    : null;
  if (envCandidate) {
    try {
      const st = await fs.stat(envCandidate);
      if (st.size <= MAX_EXTERNAL_FILE_BYTES) {
        env = await fs.readFile(envCandidate, 'utf8');
        hasEnv = true;
      }
    } catch {
      // Ignore unreadable .env
    }
  }

  return { compose, env, hasCompose: Boolean(compose), hasEnv };
}

async function fetchExternalProjectContainers(projectId) {
  if (!dockerSocketAvailable()) return [];
  let containers = [];
  try {
    containers = await engine('GET', '/containers/json?all=1');
  } catch {
    return [];
  }
  return (Array.isArray(containers) ? containers : []).filter(
    (c) => c.Labels?.['com.docker.compose.project'] === projectId,
  );
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatEnvLine(key, rawVal) {
  const k = String(key ?? '').trim();
  if (!ENV_KEY_RE.test(k)) return null;
  const v = String(rawVal ?? '');
  if (/[\r\n"'`\\$\s#]/.test(v)) {
    const escaped = v
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    return `${k}="${escaped}"`;
  }
  return `${k}=${v}`;
}

async function withinReal(rootDir, target) {
  try {
    const [rRoot, rTarget] = await Promise.all([fs.realpath(rootDir), fs.realpath(target)]);
    return rTarget === rRoot || rTarget.startsWith(rRoot + path.sep);
  } catch {
    return false;
  }
}

async function findComposeFile(dir, meta) {
  const root = path.resolve(dir);
  let base = root;
  if (meta?.source?.type === 'git' && meta.source.path) {
    const sub = path.resolve(root, String(meta.source.path));
    if (sub !== root && !sub.startsWith(root + path.sep)) return null;
    if (!(await withinReal(root, sub))) return null;
    base = sub;
  }
  for (const filename of COMPOSE_FILES) {
    const candidate = path.join(base, filename);
    if ((await fileExists(candidate)) && (await withinReal(root, candidate))) return candidate;
  }
  return null;
}

function pruneJobs() {
  const now = Date.now();
  for (const [k, j] of jobs) {
    if (j.state !== 'running' && now - (j.finishedAt ?? j.at) > 15 * 60_000) jobs.delete(k);
  }
  while (jobs.size > 100) {
    const oldest = [...jobs.entries()].find(([, j]) => j.state !== 'running');
    if (!oldest) break;
    jobs.delete(oldest[0]);
  }
}

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;

function validateGitUrl(raw) {
  const url = String(raw ?? '').trim();
  if (!url || url.length > 512 || /[\s\0]/.test(url)) throw new HttpError(400, 'Invalid git URL');
  if (/^https?:\/\//i.test(url)) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new HttpError(400, 'Invalid git URL');
    }
    if (!u.hostname || u.hostname.startsWith('-')) throw new HttpError(400, 'Invalid git hostname');
    return url;
  }
  if (/^ssh:\/\//i.test(url)) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new HttpError(400, 'Invalid ssh git URL');
    }
    if (!u.hostname || u.hostname.startsWith('-') || u.username.startsWith('-')) {
      throw new HttpError(400, 'Invalid ssh git hostname');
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

export async function initStacks() {
  await fs.mkdir(DIR(), { recursive: true });
}

/* ----------------------------------------------------------------- Listing */
export async function listStacks() {
  await initStacks();
  const entries = await fs.readdir(DIR(), { withFileTypes: true }).catch(() => []);
  const out = [];

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(DIR(), e.name);
    const meta = await readJson(path.join(dir, 'meta.json'), {});
    const compose = await findComposeFile(dir, meta);
    out.push({
      id: e.name,
      name: meta.name ?? e.name,
      source: meta.source ?? { type: 'local' },
      templateId: meta.templateId ?? null,
      templateName: meta.templateName ?? null,
      templateIcon: meta.templateIcon ?? null,
      createdAt: meta.createdAt ?? null,
      updatedAt: meta.updatedAt ?? null,
      hasCompose: Boolean(compose),
      hasEnv: await fileExists(path.join(dir, '.env')),
      readOnly: meta.source?.type === 'git',
      lastAction: meta.lastAction ?? null,
      services: 0,
      running: 0,
      containers: [],
    });
  }

  if (dockerSocketAvailable()) {
    let containers = [];
    try {
      containers = await engine('GET', '/containers/json?all=1');
    } catch {
      // Best-effort decoration
    }
    const byId = new Map(out.map((s) => [s.id, s]));
    const externalMeta = new Map();

    for (const c of Array.isArray(containers) ? containers : []) {
      const proj = String(c.Labels?.['com.docker.compose.project'] ?? '').trim();
      if (!proj) continue;
      let stack = byId.get(proj);
      if (!stack) {
        if (!EXTERNAL_NAME_RE.test(proj) || proj.includes('..')) continue;
        const workingDir = String(c.Labels?.['com.docker.compose.project.working_dir'] ?? '').trim() || null;
        const configFiles = String(c.Labels?.['com.docker.compose.project.config_files'] ?? '').trim() || null;
        const createdIso = c.Created ? new Date(Number(c.Created) * 1000).toISOString() : null;
        stack = {
          id: proj,
          name: proj,
          source: { type: 'external', path: workingDir, configFiles },
          templateId: null,
          templateName: null,
          templateIcon: null,
          createdAt: createdIso,
          updatedAt: null,
          hasCompose: false,
          hasEnv: false,
          readOnly: true,
          lastAction: null,
          services: 0,
          running: 0,
          containers: [],
        };
        byId.set(proj, stack);
        out.push(stack);
        externalMeta.set(proj, c.Labels ?? {});
      } else if (stack.source?.type === 'external' && c.Created) {
        const createdIso = new Date(Number(c.Created) * 1000).toISOString();
        if (!stack.createdAt || createdIso < stack.createdAt) stack.createdAt = createdIso;
      }
      stack.services += 1;
      if (c.State === 'running') stack.running += 1;
      stack.containers.push({
        id: c.Id.slice(0, 12),
        name: String((c.Names ?? [])[0] ?? '').replace(/^\//, '') || c.Id.slice(0, 12),
        state: c.State,
      });
    }

    await Promise.all(
      [...externalMeta.entries()].map(async ([proj, labels]) => {
        const stack = byId.get(proj);
        if (!stack) return;
        const ext = await readExternalComposeFiles(labels);
        stack.hasCompose = ext.hasCompose;
        stack.hasEnv = ext.hasEnv;
      }),
    );
  }

  for (const s of out) {
    s.containers.sort((a, b) => a.name.localeCompare(b.name));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function readStack(id, { includeSecrets = true } = {}) {
  if (NAME_RE.test(String(id ?? ''))) {
    const dir = stackDir(id);
    if (await fileExists(dir)) {
      const meta = await readJson(path.join(dir, 'meta.json'), {});
      const file = await findComposeFile(dir, meta);
      const compose = file ? await fs.readFile(file, 'utf8').catch(() => '') : '';
      const rawEnv = await fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => '');
      const env = rawEnv ? (includeSecrets ? rawEnv : redactDotEnv(rawEnv)) : undefined;
      return {
        id,
        name: meta.name ?? id,
        source: meta.source ?? { type: 'local' },
        templateId: meta.templateId ?? null,
        composeFile: file ? path.relative(dir, file).replace(/\\/g, '/') : 'docker-compose.yml',
        compose,
        env,
        envRedacted: Boolean(rawEnv && !includeSecrets),
        readOnly: meta.source?.type === 'git',
      };
    }
  }

  const extId = safeExternalId(id);
  const ctrs = await fetchExternalProjectContainers(extId);
  if (ctrs.length === 0) throw new HttpError(404, 'No such stack');
  const labels = ctrs[0].Labels ?? {};
  const workingDir = String(labels['com.docker.compose.project.working_dir'] ?? '').trim() || null;
  const configFiles = String(labels['com.docker.compose.project.config_files'] ?? '').trim() || null;
  const ext = await readExternalComposeFiles(labels);
  return {
    id: extId,
    name: extId,
    source: { type: 'external', path: workingDir, configFiles },
    templateId: null,
    compose: ext.compose,
    env: ext.env ? (includeSecrets ? ext.env : redactDotEnv(ext.env)) : undefined,
    envRedacted: Boolean(ext.env && !includeSecrets),
    readOnly: true,
  };
}

/* ----------------------------------------------------------- Save / Create */
export async function saveStack(input = {}) {
  const id = safeId(input.name ?? input.id);
  const dir = stackDir(id);
  const meta = await readJson(path.join(dir, 'meta.json'), {});

  if (input.unraidConfig && typeof input.unraidConfig === 'object') {
    if (meta.source?.type === 'git') {
      throw new HttpError(409, 'This stack is synced from git — edit it in the repo instead');
    }
    const cfg = input.unraidConfig;
    const entries = Array.isArray(cfg.entries) ? cfg.entries : [];
    const customCompose = typeof input.compose === 'string' && input.compose.trim() ? input.compose : null;
    if (!customCompose) {
      if (!String(cfg.repository ?? '').trim()) {
        throw new HttpError(400, 'Repository (Docker image) is required');
      }
      for (const e of entries) {
        if (e?.required && !String(e.value ?? '').trim()) {
          throw new HttpError(400, `Missing required setting: ${e.name || e.target}`);
        }
      }
    }
    meta.compose = customCompose ?? buildUnraidCompose({ ...cfg, serviceName: id });
    const envLines = entries
      .filter((e) => e?.kind === 'env' && e.target && String(e.value ?? '') !== '')
      .map((e) => formatEnvLine(e.target, e.value))
      .filter(Boolean);
    meta.envFile = envLines.join('\n');
    if (input.templateId) meta.templateId = String(input.templateId);
    if (cfg.templateName) meta.templateName = String(cfg.templateName);
    if (cfg.icon) meta.templateIcon = String(cfg.icon);
  } else if (input.templateId) {
    const tpl = await resolveDeployTemplate(String(input.templateId));
    if (!tpl) throw new HttpError(404, 'Unknown Unraid template');
    if (meta.source?.type === 'git') {
      throw new HttpError(409, 'This stack is synced from git — edit it in the repo instead');
    }
    const shared = await getVariables();
    const vars = {};
    const customCompose = typeof input.compose === 'string' && input.compose.trim() ? input.compose : null;
    for (const v of tpl.variables) {
      const val =
        input.variables?.[v.name] ??
        input.variables?.[v.target] ??
        shared[v.target ?? v.name] ??
        shared[v.name] ??
        v.default ??
        '';
      if (!customCompose && v.required && !String(val).trim()) {
        throw new HttpError(400, `Missing required variable: ${v.label ?? v.name}`);
      }
      vars[v.name] = String(val);
    }
    meta.compose =
      customCompose ??
      renderAppStoreCompose(tpl, vars, {
        serviceName: id,
        image: typeof input.image === 'string' ? input.image.trim() : '',
      });
    meta.envFile = tpl.variables
      .filter((v) => v.kind === 'env' && String(vars[v.name] ?? '') !== '')
      .map((v) => formatEnvLine(v.target ?? v.name, vars[v.name]))
      .filter(Boolean)
      .join('\n');
    meta.templateId = tpl.id;
    meta.templateName = tpl.name;
    if (tpl.icon) meta.templateIcon = tpl.icon;
  } else if (typeof input.compose === 'string') {
    if (meta.source?.type === 'git') {
      throw new HttpError(409, 'This stack is synced from git — edit it in the repo instead');
    }
    meta.compose = input.compose;
    if (typeof input.env === 'string') meta.envFile = input.env;
  } else {
    throw new HttpError(400, 'Provide a template or a docker-compose.yml');
  }

  if (!/^\s*services\s*:/m.test(meta.compose)) {
    throw new HttpError(400, 'That doesn’t look like a compose file — it needs a top-level `services:` block');
  }

  await fs.mkdir(dir, { recursive: true });
  const existingCompose = await findComposeFile(dir, meta);
  const composeName =
    existingCompose
      ? path.basename(existingCompose)
      : input.composeFile === 'compose.yaml'
        ? 'compose.yaml'
        : 'docker-compose.yml';
  await fs.writeFile(path.join(dir, composeName), meta.compose, { encoding: 'utf8', mode: 0o600 });
  if (typeof meta.envFile === 'string') {
    await fs.writeFile(path.join(dir, '.env'), meta.envFile, { encoding: 'utf8', mode: 0o600 });
  }
  if (Array.isArray(input.files)) {
    if (input.files.length > 40) throw new HttpError(400, 'Too many workspace files (max 40)');
    for (const f of input.files) {
      if (!f || typeof f !== 'object') continue;
      const rel = sanitizeWorkspaceRelPath(f.path);
      if (rel === composeName || rel === 'meta.json') continue;
      const content = String(f.content ?? '');
      if (Buffer.byteLength(content, 'utf8') > MAX_EXTERNAL_FILE_BYTES) {
        throw new HttpError(413, `File ${rel} exceeds 512 KiB limit`);
      }
      const full = await resolveWorkspaceTarget(dir, rel, { createParents: true });
      await fs.writeFile(full, content, { encoding: 'utf8', mode: 0o600 });
    }
  }
  meta.name = id;
  meta.createdAt ??= new Date().toISOString();
  meta.updatedAt = new Date().toISOString();
  await writeJson(path.join(dir, 'meta.json'), meta);
  return { id };
}

/* --------------------------------------------------- Stack Workspace Files */
const WORKSPACE_SKIP = new Set(['meta.json', '.git']);

function sanitizeWorkspaceRelPath(raw) {
  const s = String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  if (!s || s.includes('\0') || s.length > 260) throw new HttpError(400, 'Invalid file path');
  const segs = s.split('/').filter(Boolean);
  if (segs.length === 0 || segs.length > 6) throw new HttpError(400, 'Invalid file path depth');
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || WORKSPACE_SKIP.has(seg) || /[\x00-\x1f<>:"|?*]/.test(seg)) {
      throw new HttpError(400, `Invalid path segment "${seg}"`);
    }
  }
  return segs.join('/');
}

async function resolveWorkspaceTarget(rootDir, relPath, { createParents = false } = {}) {
  const clean = sanitizeWorkspaceRelPath(relPath);
  const full = path.resolve(rootDir, ...clean.split('/'));
  const root = path.resolve(rootDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new HttpError(400, 'Path escapes stack directory');
  }
  const parentDir = path.dirname(full);
  if (createParents) {
    // Walk each ancestor from root down so symlinks cannot be traversed during mkdir.
    let cur = root;
    const parts = clean.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      await fs.mkdir(cur, { recursive: true });
      if (!(await withinReal(root, cur))) throw new HttpError(400, 'Path escapes stack directory');
    }
  } else if (await fileExists(parentDir)) {
    if (!(await withinReal(root, parentDir))) throw new HttpError(400, 'Path escapes stack directory');
  }
  // Always lstat unconditionally so dangling symlinks are caught even when their target does not exist.
  let st = null;
  try {
    st = await fs.lstat(full);
  } catch {
    // Target does not exist yet
  }
  if (st) {
    if (st.isSymbolicLink() || !(await withinReal(root, full))) {
      throw new HttpError(400, 'Symlinks and escaping paths are not allowed');
    }
  }
  return full;
}

async function walkWorkspaceFiles(rootDir, baseDir, relPrefix, composeRel, out, depth = 0) {
  if (depth > 4 || out.length >= 400) return;
  const entries = await fs.readdir(baseDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => {
    if (depth === 0) {
      const rank = (e) => {
        if (e.name === composeRel) return 0;
        if (e.name === '.env') return 1;
        return e.isDirectory() ? 2 : 3;
      };
      const d = rank(a) - rank(b);
      if (d !== 0) return d;
    } else if (a.isDirectory() !== b.isDirectory()) {
      return a.isDirectory() ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
  for (const e of entries) {
    if (out.length >= 400) break;
    if (WORKSPACE_SKIP.has(e.name) || e.isSymbolicLink()) continue;
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    const full = path.join(baseDir, e.name);
    if (e.isDirectory()) {
      out.push({ path: rel, name: e.name, type: 'dir', size: 0, locked: false });
      await walkWorkspaceFiles(rootDir, full, rel, composeRel, out, depth + 1);
    } else if (e.isFile()) {
      const st = await fs.stat(full).catch(() => null);
      out.push({
        path: rel,
        name: e.name,
        type: 'file',
        size: st?.size ?? 0,
        locked: rel === composeRel,
      });
    }
  }
}

async function requireManagedStack(id, { writable = false } = {}) {
  const cleanId = safeId(id);
  const dir = stackDir(cleanId);
  if (!(await fileExists(dir))) throw new HttpError(404, 'No such managed stack');
  const meta = await readJson(path.join(dir, 'meta.json'), {});
  const readOnly = meta.source?.type === 'git';
  if (writable && readOnly) {
    throw new HttpError(409, 'This stack is synced from git — edit it in the repository instead');
  }
  const composeAbs = await findComposeFile(dir, meta);
  const composeRel = composeAbs ? path.relative(dir, composeAbs).replace(/\\/g, '/') : null;
  return { id: cleanId, dir, meta, readOnly, composeRel };
}

export async function listStackFiles(id) {
  const { id: cleanId, dir, readOnly, composeRel } = await requireManagedStack(id);
  const files = [];
  await walkWorkspaceFiles(dir, dir, '', composeRel, files, 0);
  return { id: cleanId, readOnly, composeFile: composeRel ?? 'docker-compose.yml', files };
}

export async function readStackFile(id, relPath, { includeSecrets = true } = {}) {
  const { dir, readOnly, composeRel } = await requireManagedStack(id);
  const clean = sanitizeWorkspaceRelPath(relPath);
  const full = await resolveWorkspaceTarget(dir, clean);
  if (!(await fileExists(full))) throw new HttpError(404, 'File not found');
  const st = await fs.stat(full);
  if (st.isDirectory()) throw new HttpError(400, 'Cannot open a folder as a text file');
  if (st.size > MAX_EXTERNAL_FILE_BYTES) {
    throw new HttpError(413, 'File is too large to edit in the browser (max 512 KiB)');
  }
  const buf = await fs.readFile(full);
  if (buf.subarray(0, 8192).includes(0)) {
    throw new HttpError(415, 'Binary files cannot be edited in the text editor');
  }
  const raw = buf.toString('utf8');
  const redacted = !includeSecrets && isDotEnvName(clean);
  return {
    path: clean,
    content: redacted ? redactDotEnv(raw) : raw,
    redacted,
    size: st.size,
    locked: clean === composeRel,
    readOnly,
  };
}

export async function writeStackFile(id, relPath, content) {
  const { dir, meta, composeRel } = await requireManagedStack(id, { writable: true });
  const clean = sanitizeWorkspaceRelPath(relPath);
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_EXTERNAL_FILE_BYTES) {
    throw new HttpError(413, 'File exceeds 512 KiB limit');
  }
  if (clean === composeRel && !/^\s*services\s*:/m.test(text)) {
    throw new HttpError(400, 'Compose file must contain a top-level `services:` block');
  }
  const full = await resolveWorkspaceTarget(dir, clean, { createParents: true });
  const tmp = `${full}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, full);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  meta.updatedAt = new Date().toISOString();
  await writeJson(path.join(dir, 'meta.json'), meta);
  return { ok: true, path: clean, size: Buffer.byteLength(text, 'utf8') };
}

export async function mkdirStackDir(id, relPath) {
  const { dir } = await requireManagedStack(id, { writable: true });
  const clean = sanitizeWorkspaceRelPath(relPath);
  const full = await resolveWorkspaceTarget(dir, clean, { createParents: true });
  await fs.mkdir(full, { recursive: true });
  if (!(await withinReal(dir, full))) throw new HttpError(400, 'Path escapes stack directory');
  return { ok: true, path: clean };
}

export async function renameStackFile(id, oldPath, newPath) {
  const { dir, meta, composeRel } = await requireManagedStack(id, { writable: true });
  const from = sanitizeWorkspaceRelPath(oldPath);
  const to = sanitizeWorkspaceRelPath(newPath);
  if (from === composeRel) throw new HttpError(409, 'The primary compose file cannot be renamed');
  const fullFrom = await resolveWorkspaceTarget(dir, from);
  if (!(await fileExists(fullFrom))) throw new HttpError(404, 'Source file not found');
  const fullTo = await resolveWorkspaceTarget(dir, to, { createParents: true });
  if (await fileExists(fullTo)) throw new HttpError(409, 'A file with that name already exists');
  await fs.rename(fullFrom, fullTo);
  meta.updatedAt = new Date().toISOString();
  await writeJson(path.join(dir, 'meta.json'), meta);
  return { ok: true, path: to };
}

export async function deleteStackFile(id, relPath) {
  const { dir, meta, composeRel } = await requireManagedStack(id, { writable: true });
  const clean = sanitizeWorkspaceRelPath(relPath);
  if (clean === composeRel) throw new HttpError(409, 'The primary compose file cannot be deleted');
  const full = await resolveWorkspaceTarget(dir, clean);
  if (!(await fileExists(full))) throw new HttpError(404, 'File not found');
  await fs.rm(full, { recursive: true, force: true });
  meta.updatedAt = new Date().toISOString();
  await writeJson(path.join(dir, 'meta.json'), meta);
  return { ok: true };
}

/* -------------------------------------------------------------- Git Stacks */
export async function cloneGitStack(input) {
  const id = safeId(input?.name);
  const url = validateGitUrl(input?.git?.url);
  const branch = validateGitBranch(input?.git?.branch);
  const dir = stackDir(id);
  if (await fileExists(dir)) throw new HttpError(409, 'A stack with that name already exists');

  pruneJobs();
  const jid = `stack-${++jobSeq}`;
  jobs.set(jid, {
    state: 'running',
    action: 'clone',
    output: [`Cloning ${url}…`],
    error: null,
    at: Date.now(),
  });
  const job = jobs.get(jid);

  void (async () => {
    let createdDir = false;
    try {
      if (await fileExists(dir)) throw new HttpError(409, 'A stack with that name already exists');
      await initStacks();
      createdDir = true;
      const args = ['-c', 'protocol.file.allow=never', 'clone', '--depth', '1'];
      if (branch) args.push('--branch', branch);
      args.push('--', url, dir);
      await execCapture('git', args, path.dirname(dir), job);

      const sub = input.git.path ? String(input.git.path).replace(/^\/+|\/+$/g, '') : '';
      if (sub) {
        const resolved = path.resolve(dir, sub);
        if (resolved !== dir && !resolved.startsWith(dir + path.sep)) {
          throw new HttpError(400, 'Folder in repo cannot escape the repository root');
        }
        if (!(await fileExists(resolved))) throw new HttpError(400, `No such folder in the repo: ${sub}`);
        if (!(await withinReal(dir, resolved))) {
          throw new HttpError(400, 'Folder in repo cannot escape the repository root');
        }
      }

      await writeJson(path.join(dir, 'meta.json'), {
        name: id,
        source: { type: 'git', url, branch: branch || null, path: sub || null },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      job.state = 'done';
      job.finishedAt = Date.now();
      job.result = { id };
      log('stacks:', `cloned ${id}`);
    } catch (err) {
      job.state = 'failed';
      job.error = err.message;
      job.finishedAt = Date.now();
      if (createdDir) await fs.rm(stackDir(id), { recursive: true, force: true }).catch(() => {});
    }
  })();

  return { job: jid };
}

/* ----------------------------------------------------------- Stack Actions */
const STACK_ACTIONS = {
  up: ['up', '-d', '--remove-orphans'],
  down: ['down', '--remove-orphans'],
  restart: ['restart'],
  pull: ['pull', '--ignore-buildable'],
};
const EXTERNAL_ACTIONS = new Set(['start', 'stop', 'restart']);

async function suppressStackContainers(projectId) {
  if (!dockerSocketAvailable()) return;
  try {
    const containers = await engine('GET', '/containers/json?all=1');
    for (const c of Array.isArray(containers) ? containers : []) {
      if (c.Labels?.['com.docker.compose.project'] === projectId) {
        suppress(`ctr:${c.Id}`, 5 * 60_000);
        const cname = String((c.Names ?? [])[0] ?? '').replace(/^\//, '');
        if (cname) suppress(`ctr:${cname}`, 5 * 60_000);
      }
    }
  } catch {
    // Best-effort alert suppression
  }
}

export function stackAction(id, action) {
  if (!STACK_ACTIONS[action] && !EXTERNAL_ACTIONS.has(action) && action !== 'sync') {
    throw new HttpError(400, 'Unknown stack action');
  }
  const cleanId = safeExternalId(id);
  const managedDir = NAME_RE.test(cleanId) ? stackDir(cleanId) : null;
  pruneJobs();
  const jid = `stack-${++jobSeq}`;
  jobs.set(jid, { state: 'running', action, output: [], error: null, at: Date.now() });
  const job = jobs.get(jid);

  void (async () => {
    try {
      if (!dockerSocketAvailable()) {
        throw new HttpError(501, 'Stack actions need the Docker socket mounted (/var/run/docker.sock)');
      }

      const isManaged = Boolean(managedDir && (await fileExists(managedDir)));
      if (!isManaged) {
        const ctrs = await fetchExternalProjectContainers(cleanId);
        if (ctrs.length === 0) throw new HttpError(404, 'No such stack');
        if (!EXTERNAL_ACTIONS.has(action)) {
          throw new HttpError(
            400,
            'External stacks only support start, stop, and restart from Halo — edit or redeploy from their host folder.',
          );
        }
        await suppressStackContainers(cleanId);
        const failures = [];
        for (const c of ctrs) {
          const cname = String((c.Names ?? [])[0] ?? c.Id.slice(0, 12)).replace(/^\//, '');
          if (action === 'start' && c.State === 'running') {
            job.output.push(`${cname}: already running`);
            continue;
          }
          if (action === 'stop' && c.State !== 'running' && c.State !== 'paused') {
            job.output.push(`${cname}: already stopped`);
            continue;
          }
          job.output.push(`${action === 'start' ? 'Starting' : action === 'stop' ? 'Stopping' : 'Restarting'} ${cname}…`);
          try {
            const qs = action === 'stop' || action === 'restart' ? '?t=10' : '';
            await engine('POST', `/containers/${encodeURIComponent(c.Id)}/${action}${qs}`, undefined, {
              timeout: 60_000,
            });
            job.output.push(`${cname}: ok`);
          } catch (err) {
            const msg = `${cname}: ${err.message}`;
            job.output.push(msg);
            failures.push(msg);
          }
        }
        invalidateContainersCache();
        if (failures.length > 0) throw new Error(failures.join('; '));
        job.state = 'done';
        job.finishedAt = Date.now();
        return;
      }

      if (!STACK_ACTIONS[action] && action !== 'sync') {
        throw new HttpError(400, 'Unknown stack action');
      }

      if (action === 'down' || action === 'restart' || action === 'up' || action === 'sync') {
        await suppressStackContainers(cleanId);
      }

      const meta = await readJson(path.join(managedDir, 'meta.json'), {});
      if (action === 'sync') {
        if (meta.source?.type !== 'git' || !meta.source.url) {
          throw new HttpError(400, 'This stack is not synced from git');
        }
        if (!(await fileExists(path.join(managedDir, '.git')))) {
          throw new HttpError(400, 'The git checkout is missing — recreate the stack');
        }
        job.output.push(`git pull in ${meta.source.path || '.'}…`);
        await execCapture('git', ['-c', 'protocol.file.allow=never', 'pull', '--ff-only'], managedDir, job);
        job.action = 'up';
      }

      const file = await findComposeFile(managedDir, meta);
      if (!file) throw new HttpError(400, 'No docker-compose.yml in the stack');
      const args = ['compose', '-f', file, '-p', cleanId, ...STACK_ACTIONS[job.action]];
      const extraEnv = getAutoInjectEnv() ? await getVariables() : undefined;
      job.output.push(`docker ${args.join(' ')}`);
      await execCapture('docker', args, path.dirname(file), job, extraEnv);
      invalidateContainersCache();

      const meta2 = await readJson(path.join(managedDir, 'meta.json'), {});
      meta2.lastAction = { action: job.action, state: 'done', at: new Date().toISOString(), error: null };
      await writeJson(path.join(managedDir, 'meta.json'), meta2);
      job.state = 'done';
      job.finishedAt = Date.now();
    } catch (err) {
      job.state = 'failed';
      job.error = err.message;
      job.finishedAt = Date.now();
      if (managedDir && (await fileExists(managedDir))) {
        const meta2 = await readJson(path.join(managedDir, 'meta.json'), {}).catch(() => ({}));
        meta2.lastAction = { action, state: 'failed', at: new Date().toISOString(), error: err.message };
        await writeJson(path.join(managedDir, 'meta.json'), meta2).catch(() => {});
      }
    }
  })();

  return { job: jid };
}

export const getJob = (jid) => jobs.get(jid) ?? null;

export async function deleteStack(id) {
  const cleanId = safeExternalId(id);
  const managedDir = NAME_RE.test(cleanId) ? stackDir(cleanId) : null;
  if (!managedDir || !(await fileExists(managedDir))) {
    const ext = await fetchExternalProjectContainers(cleanId);
    if (ext.length > 0) {
      throw new HttpError(
        409,
        'This stack was created outside Halo — manage or remove its containers from the Docker page or its host directory.',
      );
    }
    throw new HttpError(404, 'No such stack');
  }
  if (dockerSocketAvailable()) {
    await suppressStackContainers(cleanId);
    try {
      const meta = await readJson(path.join(managedDir, 'meta.json'), {});
      const file = await findComposeFile(managedDir, meta);
      if (file) {
        await execCapture(
          'docker',
          ['compose', '-f', file, '-p', cleanId, 'down', '--remove-orphans'],
          path.dirname(file),
          { output: [] },
        );
      }
    } catch {
      // Best-effort teardown before deleting directory
    }
  }
  await fs.rm(managedDir, { recursive: true, force: true });
  invalidateContainersCache();
  return { ok: true };
}

const SECRET_ENV_KEYS = ['UNRAID_API_KEY', 'HALO_ADMIN_PASSWORD', 'HALO_ADMIN_USER'];

function execCapture(bin, args, cwd, job, extraEnv = undefined) {
  return new Promise((resolve, reject) => {
    const safeExtra = {};
    for (const [k, v] of Object.entries(extraEnv ?? {})) {
      if (FORBIDDEN_VAR_KEYS.has(k) || FORBIDDEN_VAR_KEYS.has(k.toUpperCase())) continue;
      safeExtra[k] = String(v ?? '');
    }
    const env = { ...safeExtra, ...process.env, GIT_TERMINAL_PROMPT: '0' };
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
    activeChildren.add(child);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      activeChildren.delete(child);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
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
        activeChildren.delete(child);
      }, 5000);
      killTimer.unref?.();
      reject(new HttpError(504, `${bin} timed out after 15 minutes`));
    }, SUBPROC_TIMEOUT_MS);
    timer.unref?.();

    const capture = (chunk) => {
      if (settled || !job.output) return;
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) job.output.push(line.length > 400 ? `${line.slice(0, 400)}…` : line);
      }
      if (job.output.length > 500) job.output.splice(0, job.output.length - 500);
    };

    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(new HttpError(502, err.code === 'ENOENT' ? `${bin} is not installed on the server` : err.message));
    });
    child.on('close', (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve();
      } else {
        const tail = job.output?.slice(-5).join(' | ');
        reject(new HttpError(502, `${bin} exited with code ${code}${tail ? `: ${tail}` : ''}`));
      }
    });
  });
}

export function killAllStackJobs() {
  for (const child of [...activeChildren]) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
  activeChildren.clear();
}

/* ----------------------------------------------------- Shared Env Variables */
export async function getVariables({ includeSecrets = true } = {}) {
  const raw = await readJson(VAR_FILE(), {});
  const out = Object.create(null);
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (FORBIDDEN_VAR_KEYS.has(k)) continue;
    out[k] = includeSecrets ? String(v ?? '') : '';
  }
  return out;
}

export function setVariable(name, value) {
  const key = String(name ?? '');
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
    throw new HttpError(
      400,
      'Variable names may only contain letters, numbers and underscores, and can’t start with a number',
    );
  }
  if (FORBIDDEN_VAR_KEYS.has(key) || FORBIDDEN_VAR_KEYS.has(key.toUpperCase())) {
    throw new HttpError(400, `Variable name "${key}" is reserved by the runtime and cannot be set`);
  }
  return varMutex(async () => {
    const vars = await getVariables({ includeSecrets: true });
    vars[key] = String(value ?? '');
    await writeJson(VAR_FILE(), vars);
    return { ok: true };
  });
}

export function deleteVariable(name) {
  return varMutex(async () => {
    const vars = await getVariables({ includeSecrets: true });
    if (!Object.hasOwn(vars, name)) throw new HttpError(404, 'No such variable');
    delete vars[name];
    await writeJson(VAR_FILE(), vars);
    return { ok: true };
  });
}

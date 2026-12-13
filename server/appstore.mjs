// Unraid Community Applications (CA) Appstore catalog: multi-mirror sync, disk caching,
// XML fallback enrichment, ExtraParams translation, and YAML-safe Compose synthesis.
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, p } from './config.mjs';
import { HttpError, classifyIpAddress, log, num, readText } from './util.mjs';

const DEFAULT_FEED_URLS = [
  'https://ca.unraid.net/assets/feed/applicationFeed.json',
  'https://ca.unraid.net/cdn/feed/applicationFeed.json',
  'https://raw.githubusercontent.com/Squidly271/AppFeed/master/applicationFeed.json',
];

const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 25_000;
const XML_TIMEOUT_MS = 8_000;
const CACHE_VERSION = 2;

const cacheFile = () => p.conf('appstore-cache.json');

const FALLBACK_CATEGORIES = {
  AI: 'AI',
  Backup: 'Backup',
  Cloud: 'Cloud',
  Crypto: 'Crypto Currency',
  Downloaders: 'Downloaders',
  Drivers: 'Drivers',
  GameServers: 'Game Servers',
  HomeAutomation: 'Home Automation',
  MediaApp: 'Media Applications',
  MediaServer: 'Media Servers',
  Network: 'Network Services',
  Productivity: 'Productivity',
  Security: 'Security',
  Tools: 'Tools / Utilities',
  Other: 'Other',
};

let mem = null;
let lastError = null;
let inFlight = null;

/* ----------------------------------------------------------- Text & Markup */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };

function decodeEntities(raw) {
  return String(raw ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, code) => {
    const low = code.toLowerCase();
    if (low in ENTITIES) return ENTITIES[low];
    if (low.startsWith('#x')) {
      const n = parseInt(low.slice(2), 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    if (low.startsWith('#')) {
      const n = parseInt(low.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    return match;
  });
}

export function cleanOverview(raw) {
  return decodeEntities(String(raw ?? ''))
    .replace(/\r\n?/g, '\n')
    .replace(/\[br\s*\/?\]|<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/\[url=([^\]]+)\]([^\[]*)\[\/url\]/gi, (_m, url, text) => text.trim() || url.trim())
    .replace(/\[\/?(?:b|i|u|s|center|left|right|quote|code|list|\*|size|font|color|img|url)[^\]]*\]/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const cleanUrl = (u) => {
  const s = String(u ?? '').trim();
  return /^https?:\/\/\S+$/i.test(s) ? s : '';
};

const cleanRepoName = (repo) =>
  String(repo ?? '')
    .replace(/(?:'s|’s|'|’)?\s+Repository$/i, '')
    .replace(/['’]$/, '')
    .trim();

const slugify = (s, max = 48) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max) || 'app';

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const boolish = (v) => v === true || /^(true|1|yes)$/i.test(String(v ?? '').trim());

/* ----------------------------------------------------- Unraid XML Fallback */
export function parseUnraidTemplateXml(xml) {
  const text = String(xml ?? '');
  const readTag = (name) => {
    const m = text.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
    return m ? decodeEntities(m[1]).trim() : '';
  };

  const configs = [];
  const cfgRe = /<Config\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Config>)/gi;
  let m;
  while ((m = cfgRe.exec(text))) {
    const attrs = {};
    const attrRe = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am;
    while ((am = attrRe.exec(m[1]))) {
      attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? '').trim();
    }
    const type = String(attrs.Type ?? '').trim();
    if (!type) continue;
    const val = m[2] != null ? decodeEntities(m[2]).trim() : '';
    const def = String(attrs.Default ?? '').trim();
    configs.push({
      type,
      name: String(attrs.Name ?? attrs.Target ?? type).trim(),
      target: String(attrs.Target ?? '').trim(),
      default: val !== '' ? val : def,
      mode: String(attrs.Mode ?? '').trim(),
      description: cleanOverview(attrs.Description ?? ''),
      display: String(attrs.Display ?? 'always').trim().toLowerCase(),
      required: boolish(attrs.Required),
      mask: boolish(attrs.Mask),
    });
  }

  const privTag = readTag('Privileged');
  return {
    configs,
    network: readTag('Network') || undefined,
    privileged: privTag ? boolish(privTag) : undefined,
    extraParams: readTag('ExtraParams') || undefined,
    postArgs: readTag('PostArgs') || undefined,
    webui: readTag('WebUI') || undefined,
    icon: cleanUrl(readTag('Icon')) || undefined,
  };
}

/* ------------------------------------------------------ Feed Normalization */
function extractConfigs(rawApp) {
  const out = [];
  for (const c of asArray(rawApp.Config)) {
    if (!c || typeof c !== 'object') continue;
    const a = c['@attributes'] && typeof c['@attributes'] === 'object' ? c['@attributes'] : c;
    const type = String(a.Type ?? '').trim();
    if (!type) continue;
    const target = String(a.Target ?? '').trim();
    const def = a.Default != null ? String(a.Default).trim() : '';
    const val =
      c.value != null ? String(c.value).trim() : c['#text'] != null ? String(c['#text']).trim() : '';
    out.push({
      type,
      name: String(a.Name ?? target ?? type).trim(),
      target,
      default: val !== '' ? val : def,
      mode: String(a.Mode ?? '').trim(),
      description: cleanOverview(a.Description ?? ''),
      display: String(a.Display ?? 'always').trim().toLowerCase(),
      required: boolish(a.Required),
      mask: boolish(a.Mask),
    });
  }
  if (out.length > 0) return out;

  for (const pt of asArray(rawApp.Networking?.Publish?.Port)) {
    if (!pt?.ContainerPort) continue;
    out.push({
      type: 'Port',
      name: `Port ${pt.ContainerPort}`,
      target: String(pt.ContainerPort).trim(),
      default: String(pt.HostPort ?? pt.ContainerPort).trim(),
      mode: String(pt.Protocol ?? 'tcp').trim().toLowerCase(),
      description: '',
      display: 'always',
      required: false,
      mask: false,
    });
  }
  for (const vol of asArray(rawApp.Data?.Volume)) {
    if (!vol?.ContainerDir) continue;
    out.push({
      type: 'Path',
      name: `Path ${vol.ContainerDir}`,
      target: String(vol.ContainerDir).trim(),
      default: String(vol.HostDir ?? '').trim(),
      mode: String(vol.Mode ?? 'rw').trim(),
      description: '',
      display: 'always',
      required: false,
      mask: false,
    });
  }
  for (const ev of asArray(rawApp.Environment?.Variable)) {
    if (!ev?.Name) continue;
    out.push({
      type: 'Variable',
      name: String(ev.Name).trim(),
      target: String(ev.Name).trim(),
      default: String(ev.Value ?? '').trim(),
      mode: '',
      description: '',
      display: 'always',
      required: false,
      mask: /pass|secret|token|key/i.test(String(ev.Name)),
    });
  }
  return out;
}

function extractBranches(rawApp) {
  const out = [];
  for (const b of asArray(rawApp.Branch)) {
    if (!b || typeof b !== 'object' || !b.Tag) continue;
    out.push({ tag: String(b.Tag).trim(), description: cleanOverview(b.TagDescription ?? '') });
  }
  return out;
}

export function normalizeCaFeed(feed) {
  const catMap = { ...FALLBACK_CATEGORIES };
  const categories = [];
  for (const c of asArray(feed?.categories)) {
    const id = String(c?.Cat ?? '').replace(/:+$/, '').trim();
    if (!id || id === 'Plugins') continue;
    const label = String(c?.Des ?? id).trim();
    catMap[id] = label;
    categories.push({ id, label });
  }
  if (categories.length === 0) {
    for (const [id, label] of Object.entries(FALLBACK_CATEGORIES)) categories.push({ id, label });
  }

  const usedIds = new Set();
  const apps = [];

  for (const raw of asArray(feed?.applist)) {
    if (!raw || typeof raw !== 'object') continue;
    const repository = String(raw.Repository ?? '').trim();
    if (!repository) continue;
    if (raw.Plugin || raw.PluginURL || raw.Language || boolish(raw.Blacklist) || boolish(raw.Private)) continue;
    const name = String(raw.Name ?? '').trim();
    if (!name) continue;

    const tplPath = String(raw.TemplatePath ?? '').trim();
    let baseSlug = '';
    if (tplPath) {
      const parts = tplPath.replace(/\.xml$/i, '').split(/[\\/]+/).filter(Boolean);
      baseSlug = slugify(parts.slice(-2).join('-'), 60);
    }
    if (!baseSlug) baseSlug = slugify(`${cleanRepoName(raw.Repo)}-${name}`, 60);
    let id = `ca:${baseSlug}`;
    for (let n = 2; usedIds.has(id); n++) id = `ca:${baseSlug}-${n}`;
    usedIds.add(id);

    const rawCats = asArray(raw.CategoryList)
      .map((c) => String(c ?? '').trim())
      .filter(Boolean);
    const topCats = [];
    const subCats = [];
    for (const entry of rawCats) {
      const [main, sub] = entry.split(/[-:]/);
      const top = main && catMap[main] ? main : 'Other';
      if (!topCats.includes(top)) topCats.push(top);
      if (sub) subCats.push(sub);
    }
    if (topCats.length === 0) topCats.push('Other');

    const author = cleanRepoName(raw.Repo) || String(raw.Maintainer ?? '').trim() || 'Community';
    const fullOverview = cleanOverview(raw.Overview ?? raw.Description ?? '');
    const shortOverview = fullOverview.split('\n')[0]?.slice(0, 260) ?? '';
    const explicitNet = String(raw.Network ?? raw.Networking?.Mode ?? '').trim();
    const network = explicitNet || 'bridge';

    apps.push({
      id,
      name,
      repository,
      author,
      icon: cleanUrl(raw.Icon),
      category: topCats[0],
      categoryLabel: catMap[topCats[0]] ?? topCats[0],
      categories: topCats,
      subcategories: subCats,
      description: shortOverview || `${name} container (${repository})`,
      overview: fullOverview || `${name} container (${repository})`,
      official: boolish(raw.Official),
      beta: boolish(raw.Beta),
      deprecated: boolish(raw.Deprecated),
      downloads: num(raw.downloads, 0),
      stars: num(raw.stars, 0),
      trending: num(raw.topTrending ?? raw.trending, 0),
      firstSeen: num(raw.FirstSeen, 0),
      lastUpdate: num(raw.LastUpdate, 0),
      webui: String(raw.WebUI ?? '').trim(),
      project: cleanUrl(raw.Project),
      support: cleanUrl(raw.Support),
      registry: cleanUrl(raw.Registry),
      readme: cleanUrl(raw.ReadMe),
      templateUrl: cleanUrl(raw.TemplateURL),
      requires: cleanOverview(raw.Requires ?? ''),
      caComment: cleanOverview(raw.CAComment ?? ''),
      network,
      _networkDefaulted: !explicitNet,
      privileged: boolish(raw.Privileged),
      extraParams: String(raw.ExtraParams ?? '').trim(),
      postArgs: String(raw.PostArgs ?? '').trim(),
      branches: extractBranches(raw),
      configs: extractConfigs(raw),
      extraSearch: String(raw.ExtraSearchTerms ?? '').trim(),
    });
  }

  return {
    version: CACHE_VERSION,
    syncedAt: new Date().toISOString(),
    lastUpdated: String(feed?.last_updated ?? '').trim() || null,
    categories,
    apps,
  };
}

/* --------------------------------------------------- ExtraParams & Compose */
function tokenizeArgs(str) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < str.length) cur += str[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function parseExtraParams(str) {
  const res = {
    restart: null,
    shmSize: null,
    user: null,
    hostname: null,
    stopGrace: null,
    privileged: false,
    runtime: null,
    capAdd: [],
    capDrop: [],
    securityOpt: [],
    tmpfs: [],
    devices: [],
    sysctls: [],
    unparsed: [],
  };
  const tokens = tokenizeArgs(String(str ?? '').trim());
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let flag = tok;
    let val = null;
    const eq = tok.indexOf('=');
    if (eq > 0 && tok.startsWith('-')) {
      flag = tok.slice(0, eq);
      val = tok.slice(eq + 1);
    }
    const take = () => (val !== null ? val : i + 1 < tokens.length ? tokens[++i] : '');

    if (flag === '--privileged') res.privileged = true;
    else if (flag === '--restart') res.restart = take();
    else if (flag === '--shm-size') res.shmSize = take();
    else if (flag === '--user' || flag === '-u') res.user = take();
    else if (flag === '--hostname' || flag === '-h') res.hostname = take();
    else if (flag === '--stop-timeout') {
      const v = take();
      res.stopGrace = /^\d+$/.test(v) ? `${v}s` : v;
    } else if (flag === '--cap-add') {
      const v = take();
      if (v) res.capAdd.push(v);
    } else if (flag === '--cap-drop') {
      const v = take();
      if (v) res.capDrop.push(v);
    } else if (flag === '--security-opt') {
      const v = take();
      if (v) res.securityOpt.push(v);
    } else if (flag === '--tmpfs') {
      const v = take();
      if (v) res.tmpfs.push(v);
    } else if (flag === '--device') {
      const v = take();
      if (v) res.devices.push(v);
    } else if (flag === '--sysctl') {
      const v = take();
      if (v) res.sysctls.push(v);
    } else if (flag === '--runtime') {
      const v = take();
      if (v) res.runtime = v;
    } else if (flag === '--gpus') {
      const v = take();
      if (v) res.runtime = 'nvidia';
    } else {
      res.unparsed.push(tok);
    }
  }
  return res;
}

const yamlQuote = (s) => JSON.stringify(String(s ?? ''));
const composeLiteral = (s) => String(s ?? '').replace(/\$/g, () => '$$');

function makeVarKey(prefix, raw, used) {
  const clean = String(raw ?? '')
    .toUpperCase()
    .replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, '')
    .replace(/[^A-Z0-9]+/g, '_')
    .slice(0, 36);
  let base = prefix ? (clean ? `${prefix}_${clean}` : prefix) : clean || 'VAR';
  if (/^[0-9]/.test(base)) base = `V_${base}`;
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
  used.add(key);
  return key;
}

export function caAppToTemplate(app) {
  const serviceName = slugify(app.name, 40).replace(/^[^a-z0-9]/, 'a') || 'app';
  const usedKeys = new Set();
  const entries = [];
  const variables = [];

  for (const cfg of app.configs ?? []) {
    const t = cfg.type.toLowerCase();
    const display = cfg.display || 'always';
    const advanced = display.includes('advanced') || display.includes('hide');

    if (t === 'port') {
      if (!cfg.target) continue;
      const key = makeVarKey('PORT', cfg.target, usedKeys);
      const mode = (cfg.mode || 'tcp').toLowerCase() === 'udp' ? 'udp' : 'tcp';
      const def = cfg.default || cfg.target;
      const entry = {
        id: key,
        kind: 'port',
        name: cfg.name || `Port ${cfg.target}/${mode}`,
        target: cfg.target,
        value: def,
        default: def,
        mode,
        description: cfg.description || `Maps host port to container port ${cfg.target}/${mode}`,
        display,
        advanced,
        required: cfg.required,
        secret: false,
        multiline: false,
      };
      entries.push(entry);
      variables.push({
        name: key,
        label: entry.name,
        default: def,
        required: cfg.required,
        hint: entry.description,
        kind: 'port',
        target: cfg.target,
        mode,
        advanced,
      });
    } else if (t === 'path') {
      if (!cfg.target) continue;
      const key = makeVarKey('PATH', cfg.target, usedKeys);
      const mode = cfg.mode || 'rw';
      let def = cfg.default;
      if (!def && (/^\/config$/i.test(cfg.target) || /appdata/i.test(cfg.name))) {
        def = `/mnt/user/appdata/${serviceName}`;
      }
      const entry = {
        id: key,
        kind: 'path',
        name: cfg.name || `Path ${cfg.target}`,
        target: cfg.target,
        value: def,
        default: def,
        mode,
        description: cfg.description || `Host path mounted at ${cfg.target}`,
        display,
        advanced,
        required: cfg.required,
        secret: false,
        multiline: false,
      };
      entries.push(entry);
      variables.push({
        name: key,
        label: entry.name,
        default: def,
        required: cfg.required,
        hint: entry.description,
        kind: 'path',
        target: cfg.target,
        mode,
        advanced,
      });
    } else if (t === 'variable' || t === 'textarea') {
      if (!cfg.target) continue;
      const key = makeVarKey('', cfg.target, usedKeys);
      let def = cfg.default;
      if (def === '' && cfg.target === 'PUID') def = '99';
      else if (def === '' && cfg.target === 'PGID') def = '100';
      const entry = {
        id: key,
        kind: 'env',
        name: cfg.name || cfg.target,
        target: cfg.target,
        value: def,
        default: def,
        mode: '',
        description: cfg.description || '',
        display,
        advanced,
        required: cfg.required,
        secret: cfg.mask,
        multiline: t === 'textarea',
      };
      entries.push(entry);
      variables.push({
        name: key,
        label: entry.name,
        default: def,
        required: cfg.required,
        secret: cfg.mask,
        hint: entry.description || undefined,
        kind: 'env',
        target: cfg.target,
        advanced,
      });
    } else if (t === 'device') {
      const target = cfg.target || cfg.default;
      if (!target) continue;
      const key = makeVarKey('DEVICE', target, usedKeys);
      const def = cfg.default || target;
      const entry = {
        id: key,
        kind: 'device',
        name: cfg.name || `Device ${target}`,
        target,
        value: def,
        default: def,
        mode: '',
        description: cfg.description || `Host device passed through to ${target}`,
        display,
        advanced,
        required: cfg.required,
        secret: false,
        multiline: false,
      };
      entries.push(entry);
      variables.push({
        name: key,
        label: entry.name,
        default: def,
        required: cfg.required,
        hint: entry.description,
        kind: 'device',
        target,
        advanced,
      });
    } else if (t === 'label') {
      if (!cfg.target) continue;
      const key = makeVarKey('LABEL', cfg.target, usedKeys);
      const entry = {
        id: key,
        kind: 'label',
        name: cfg.name || cfg.target,
        target: cfg.target,
        value: cfg.default,
        default: cfg.default,
        mode: '',
        description: cfg.description || `Docker label ${cfg.target}`,
        display,
        advanced: true,
        required: cfg.required,
        secret: false,
        multiline: false,
      };
      entries.push(entry);
      variables.push({
        name: key,
        label: entry.name,
        default: cfg.default,
        required: cfg.required,
        hint: entry.description,
        kind: 'label',
        target: cfg.target,
        advanced: true,
      });
    }
  }

  const restart = parseExtraParams(app.extraParams).restart || 'unless-stopped';
  const tpl = {
    ...app,
    serviceName,
    restart,
    entries,
    variables,
  };
  tpl.compose = buildUnraidCompose({
    serviceName,
    repository: app.repository,
    network: app.network,
    privileged: app.privileged,
    restart,
    webui: app.webui,
    icon: app.icon,
    extraParams: app.extraParams,
    postArgs: app.postArgs,
    entries,
  });
  return tpl;
}

const cleanYamlScalar = (s) => String(s ?? '').replace(/[\r\n\0]+/g, ' ').trim();
const VALID_RESTART = new Set(['no', 'always', 'unless-stopped', 'on-failure']);
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const SAFE_NET = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SAFE_CAP = /^[A-Za-z0-9_]+$/;
const SAFE_TOKEN = /^[A-Za-z0-9_.:/@-]+$/;

export function buildUnraidCompose(spec) {
  const rawExtra = String(spec.extraParams ?? '');
  // Reject multi-line injection attempts inside extraParams before tokenizing
  const extra = parseExtraParams(rawExtra.split(/[\r\n\0]/)[0]);
  const svc = slugify(spec.serviceName || spec.name || 'app', 48).replace(/^[^a-z0-9]/, 'a') || 'app';
  const rawRepo = cleanYamlScalar(spec.repository);
  const repository = SAFE_TOKEN.test(rawRepo) ? rawRepo : yamlQuote(rawRepo);

  const hasNewlineNet = /[\r\n\0]/.test(String(spec.network ?? ''));
  const rawNet = cleanYamlScalar(spec.network || 'bridge');
  const netRaw = !hasNewlineNet && SAFE_NET.test(rawNet) ? rawNet : 'bridge';
  const netLow = netRaw.toLowerCase();

  const isHostNet = netLow === 'host';
  const isNoneNet = netLow === 'none';
  const isContainerNet = netLow.startsWith('container:');
  const isBridgeNet = !netRaw || netLow === 'bridge';
  const isCustomNet = !isHostNet && !isNoneNet && !isContainerNet && !isBridgeNet;

  const hasNewlineRestart = /[\r\n\0]/.test(String(spec.restart ?? ''));
  const rawRestart = cleanYamlScalar(spec.restart || extra.restart || 'unless-stopped');
  const restart = !hasNewlineRestart && VALID_RESTART.has(rawRestart) ? rawRestart : 'unless-stopped';

  const lines = ['services:', `  ${svc}:`];
  lines.push(`    image: ${repository}`);
  lines.push(`    container_name: ${svc}`);
  if (restart && restart !== 'no') lines.push(`    restart: ${restart}`);

  if (isHostNet) lines.push('    network_mode: host');
  else if (isNoneNet) lines.push('    network_mode: none');
  else if (isContainerNet) lines.push(`    network_mode: ${netRaw}`);
  else if (isCustomNet) {
    lines.push('    networks:');
    lines.push(`      - ${netRaw}`);
  }

  if (spec.privileged === true || extra.privileged) lines.push('    privileged: true');
  if (extra.runtime) {
    const rt = cleanYamlScalar(extra.runtime);
    if (rt) lines.push(`    runtime: ${SAFE_TOKEN.test(rt) ? rt : yamlQuote(rt)}`);
  }
  if (extra.user) lines.push(`    user: ${yamlQuote(cleanYamlScalar(extra.user))}`);
  if (extra.hostname) lines.push(`    hostname: ${yamlQuote(cleanYamlScalar(extra.hostname))}`);
  if (extra.shmSize) lines.push(`    shm_size: ${yamlQuote(cleanYamlScalar(extra.shmSize))}`);
  if (extra.stopGrace) {
    const sg = cleanYamlScalar(extra.stopGrace);
    if (/^\d+(?:ms|s|m|h)?$/i.test(sg)) lines.push(`    stop_grace_period: ${sg}`);
  }
  if (spec.postArgs && cleanYamlScalar(spec.postArgs)) {
    lines.push(`    command: ${yamlQuote(cleanYamlScalar(spec.postArgs))}`);
  }

  const capAdd = extra.capAdd.map((c) => cleanYamlScalar(c)).filter((c) => SAFE_CAP.test(c));
  const capDrop = extra.capDrop.map((c) => cleanYamlScalar(c)).filter((c) => SAFE_CAP.test(c));
  if (capAdd.length > 0) {
    lines.push('    cap_add:');
    for (const c of capAdd) lines.push(`      - ${c}`);
  }
  if (capDrop.length > 0) {
    lines.push('    cap_drop:');
    for (const c of capDrop) lines.push(`      - ${c}`);
  }
  if (extra.securityOpt.length > 0) {
    lines.push('    security_opt:');
    for (const s of extra.securityOpt) lines.push(`      - ${yamlQuote(cleanYamlScalar(s))}`);
  }
  if (extra.tmpfs.length > 0) {
    lines.push('    tmpfs:');
    for (const t of extra.tmpfs) lines.push(`      - ${yamlQuote(cleanYamlScalar(t))}`);
  }
  if (extra.sysctls.length > 0) {
    lines.push('    sysctls:');
    for (const s of extra.sysctls) lines.push(`      - ${yamlQuote(cleanYamlScalar(s))}`);
  }

  const portMap = new Map();
  const ports = [];
  const volumes = [];
  const env = [];
  const devices = extra.devices.map((d) => cleanYamlScalar(d)).filter(Boolean);
  const labels = [];

  for (const e of spec.entries ?? []) {
    if (!e || typeof e !== 'object') continue;
    const kind = String(e.kind ?? '').toLowerCase();
    const rawTarget = String(e.target ?? '');
    if (/[\r\n\0]/.test(rawTarget)) continue;
    const target = cleanYamlScalar(rawTarget);
    const value = cleanYamlScalar(e.value);
    const mode = cleanYamlScalar(e.mode);

    if (kind === 'port') {
      if (!target || !value) continue;
      portMap.set(target, value);
      if (isHostNet || isNoneNet || isContainerNet) continue;
      const suffix = mode.toLowerCase() === 'udp' ? '/udp' : '';
      ports.push(`${value}:${target}${suffix}`);
    } else if (kind === 'path') {
      if (!target || !value) continue;
      const suffix = mode && mode !== 'rw' ? `:${mode}` : '';
      volumes.push(`${value}:${target}${suffix}`);
    } else if (kind === 'env') {
      if (!target || !SAFE_ENV_KEY.test(target)) continue;
      if (value === '' && !e.required && !e.default) continue;
      env.push([target, composeLiteral(value)]);
    } else if (kind === 'device') {
      const hostDev = value || target;
      if (!hostDev) continue;
      const devSpec = hostDev.includes(':')
        ? hostDev
        : target && target.startsWith('/') && target !== hostDev
          ? `${hostDev}:${target}`
          : `${hostDev}:${hostDev}`;
      devices.push(devSpec);
    } else if (kind === 'label') {
      if (!target || value === '') continue;
      labels.push([target, composeLiteral(value)]);
    }
  }

  if (extra.runtime === 'nvidia' && !env.some(([k]) => k === 'NVIDIA_VISIBLE_DEVICES')) {
    env.push(['NVIDIA_VISIBLE_DEVICES', 'all']);
  }

  if (ports.length > 0) {
    lines.push('    ports:');
    for (const pt of ports) lines.push(`      - ${yamlQuote(pt)}`);
  }
  if (volumes.length > 0) {
    lines.push('    volumes:');
    for (const v of volumes) lines.push(`      - ${yamlQuote(v)}`);
  }
  if (devices.length > 0) {
    lines.push('    devices:');
    for (const d of devices) lines.push(`      - ${yamlQuote(d)}`);
  }
  if (env.length > 0) {
    lines.push('    environment:');
    for (const [k, v] of env) lines.push(`      ${k}: ${yamlQuote(v)}`);
  }

  const webuiClean = cleanYamlScalar(spec.webui);
  if (webuiClean) {
    const resolvedWebUi = webuiClean.replace(/\[PORT:(\d+)\]/gi, (_m, pNum) => `[PORT:${portMap.get(pNum) ?? pNum}]`);
    if (!labels.some(([k]) => k === 'net.unraid.docker.webui')) {
      labels.push(['net.unraid.docker.webui', resolvedWebUi]);
    }
  }
  const iconClean = cleanYamlScalar(spec.icon);
  if (iconClean && !labels.some(([k]) => k === 'net.unraid.docker.icon')) {
    labels.push(['net.unraid.docker.icon', iconClean]);
  }

  if (labels.length > 0) {
    lines.push('    labels:');
    for (const [k, v] of labels) lines.push(`      ${yamlQuote(k)}: ${yamlQuote(v)}`);
  }
  if (extra.unparsed.length > 0) {
    lines.push(`    # Extra Unraid params not auto-mapped: ${cleanYamlScalar(extra.unparsed.join(' '))}`);
  }
  if (isCustomNet) {
    lines.push('');
    lines.push('networks:');
    lines.push(`  ${netRaw}:`);
    lines.push('    external: true');
  }
  lines.push('');
  return lines.join('\n');
}

export function renderAppStoreCompose(tpl, vars = {}, opts = {}) {
  const entries = (tpl.entries ?? []).map((e) => ({
    ...e,
    value: vars[e.id] ?? vars[e.target] ?? e.value ?? '',
  }));
  return buildUnraidCompose({
    serviceName: opts.serviceName || tpl.serviceName,
    repository: opts.image || tpl.repository,
    network: opts.network ?? tpl.network,
    privileged: opts.privileged ?? tpl.privileged,
    restart: opts.restart ?? tpl.restart,
    webui: opts.webui ?? tpl.webui,
    icon: opts.icon ?? tpl.icon,
    extraParams: opts.extraParams ?? tpl.extraParams,
    postArgs: opts.postArgs ?? tpl.postArgs,
    entries,
  });
}

/* ----------------------------------------------------- Sync & Disk Caching */
function getFeedUrls() {
  const custom = (config.appstoreFeedUrl ?? '').trim();
  if (custom === 'none' || custom === 'off') return [];
  return custom ? [custom] : DEFAULT_FEED_URLS;
}

const MEM_IDLE_EVICT_MS = 10 * 60_000;
const MAX_FEED_BYTES = 50 * 1024 * 1024;
const MAX_XML_BYTES = 512 * 1024;
let memEvictTimer = null;

function touchCatalogMem() {
  clearTimeout(memEvictTimer);
  memEvictTimer = setTimeout(() => {
    mem = null;
  }, MEM_IDLE_EVICT_MS);
  memEvictTimer.unref?.();
}

async function readResponseTextBounded(res, maxBytes) {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(len) && len > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Response exceeded ${maxBytes} byte limit`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function hydrateIndex(data) {
  const byId = new Map();
  for (const a of data.apps) {
    a._hay = `${a.name} ${a.author} ${a.repository} ${a.description} ${a.extraSearch ?? ''} ${a.categories.join(' ')} ${a.categoryLabel}`.toLowerCase();
    a._nameLow = a.name.toLowerCase();
    a._repoLow = a.repository.toLowerCase();
    a._authorLow = a.author.toLowerCase();
    byId.set(a.id, a);
  }
  return { ...data, byId };
}

async function readDiskCache() {
  const txt = await readText(cacheFile());
  if (!txt) return null;
  try {
    const parsed = JSON.parse(txt);
    if (parsed?.version !== CACHE_VERSION || !Array.isArray(parsed.apps)) return null;
    return hydrateIndex(parsed);
  } catch {
    return null;
  }
}

async function writeDiskCache(data) {
  const file = cacheFile();
  const payload = JSON.stringify({
    version: data.version,
    syncedAt: data.syncedAt,
    lastUpdated: data.lastUpdated,
    categories: data.categories,
    apps: data.apps,
  });
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, payload, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url).slice(0, 80);
  }
}

export async function syncAppStore() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const urls = getFeedUrls();
    if (urls.length === 0) {
      lastError = 'Unraid Appstore feed is disabled (APPSTORE_FEED_URL=none)';
      return mem;
    }
    const errs = [];
    for (const url of urls) {
      try {
        const res = await fetch(url, {
          headers: { accept: 'application/json', 'user-agent': 'Halo-unRAID/1.0' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status}`);
        }
        const text = await readResponseTextBounded(res, MAX_FEED_BYTES);
        let raw = JSON.parse(text);
        if (!Array.isArray(raw?.applist)) throw new Error('Invalid applicationFeed.json structure');
        const normalized = normalizeCaFeed(raw);
        raw = null; // Release ~20 MB raw feed before disk write and index hydration
        await writeDiskCache(normalized).catch((err) => log('appstore cache write:', err.message));
        mem = hydrateIndex(normalized);
        touchCatalogMem();
        lastError = null;
        log('appstore:', `synced ${mem.apps.length} Unraid templates from ${safeHost(url)}`);
        return mem;
      } catch (err) {
        errs.push(`${safeHost(url)}: ${err.message}`);
      }
    }
    lastError = `Could not reach Unraid Appstore (${errs.join('; ')})`;
    log('appstore:', lastError);
    return mem;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function ensureCatalog() {
  if (!mem) mem = await readDiskCache();
  if (mem) touchCatalogMem();
  const age = mem?.syncedAt ? Date.now() - Date.parse(mem.syncedAt) : Infinity;
  if (!mem) {
    await syncAppStore();
  } else if (age > CACHE_TTL_MS && !inFlight) {
    void syncAppStore().catch(() => {});
  }
  return mem;
}

function cardView(a) {
  return {
    id: a.id,
    name: a.name,
    repository: a.repository,
    author: a.author,
    icon: a.icon,
    category: a.category,
    categoryLabel: a.categoryLabel,
    categories: a.categories,
    description: a.description,
    official: a.official,
    beta: a.beta,
    deprecated: a.deprecated,
    downloads: a.downloads,
    stars: a.stars,
    trending: a.trending,
    firstSeen: a.firstSeen,
    lastUpdate: a.lastUpdate,
  };
}

export async function queryAppStore(qParams = {}) {
  const cat = await ensureCatalog();
  const category = String(qParams.category ?? 'All').trim() || 'All';
  const sort = ['popular', 'trending', 'newest', 'updated', 'name'].includes(qParams.sort)
    ? qParams.sort
    : 'popular';
  const officialOnly = qParams.official === '1' || qParams.official === 'true';
  const showDeprecated = qParams.deprecated === '1' || qParams.deprecated === 'true';
  const queryText = String(qParams.q ?? '').trim().toLowerCase();
  const tokens = queryText ? queryText.split(/\s+/).filter(Boolean) : [];
  const page = Math.max(1, Math.floor(num(qParams.page, 1)));
  const limit = Math.max(1, Math.min(100, Math.floor(num(qParams.limit, 36))));

  const caApps = cat?.apps ?? [];
  let pool = caApps;
  if (!showDeprecated) pool = pool.filter((a) => !a.deprecated);
  if (officialOnly) pool = pool.filter((a) => a.official);

  const matched = tokens.length > 0 ? pool.filter((a) => tokens.every((tok) => a._hay.includes(tok))) : pool;

  const catCounts = new Map();
  for (const a of matched) {
    for (const c of a.categories) catCounts.set(c, (catCounts.get(c) ?? 0) + 1);
  }
  const catList = (
    cat?.categories ?? Object.entries(FALLBACK_CATEGORIES).map(([id, label]) => ({ id, label }))
  )
    .map((c) => ({ id: c.id, label: c.label, count: catCounts.get(c.id) ?? 0 }))
    .filter((c) => c.count > 0 || c.id === category);

  let filtered = category === 'All' ? matched : matched.filter((a) => a.categories.includes(category));

  if (tokens.length > 0) {
    const score = (a) => {
      let s = 0;
      if (a._nameLow === queryText) s += 1000;
      else if (a._nameLow.startsWith(queryText)) s += 500;
      else if (a._nameLow.includes(queryText)) s += 260;
      if (a._repoLow.includes(queryText)) s += 120;
      if (a._authorLow.includes(queryText)) s += 80;
      if (a.official) s += 40;
      if (a.downloads > 0) s += Math.log10(a.downloads + 1) * 16;
      if (a.stars > 0) s += Math.log10(a.stars + 1) * 8;
      return s;
    };
    filtered = [...filtered].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
  } else {
    const cmp = {
      popular: (a, b) =>
        b.downloads - a.downloads ||
        b.stars - a.stars ||
        Number(b.official) - Number(a.official) ||
        a.name.localeCompare(b.name),
      trending: (a, b) => b.trending - a.trending || b.downloads - a.downloads || a.name.localeCompare(b.name),
      newest: (a, b) => b.firstSeen - a.firstSeen || b.downloads - a.downloads || a.name.localeCompare(b.name),
      updated: (a, b) => b.lastUpdate - a.lastUpdate || b.downloads - a.downloads || a.name.localeCompare(b.name),
      name: (a, b) => a.name.localeCompare(b.name),
    }[sort];
    filtered = [...filtered].sort(cmp);
  }

  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, pages);
  const start = (safePage - 1) * limit;
  const items = filtered.slice(start, start + limit).map(cardView);

  return {
    items,
    total,
    page: safePage,
    pages,
    limit,
    categories: catList,
    meta: {
      caCount: caApps.filter((a) => !a.deprecated).length,
      lastUpdated: cat?.lastUpdated ?? null,
      syncedAt: cat?.syncedAt ?? null,
      stale: Boolean(lastError && caApps.length > 0),
      error: lastError,
    },
  };
}

async function isSafeTemplateUrl(raw) {
  let u;
  try {
    u = new URL(String(raw ?? ''));
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
  const direct = classifyIpAddress(h);
  if (direct.valid) return !direct.private;
  try {
    const records = await dns.lookup(h, { all: true });
    if (!records.length) return false;
    for (const r of records) {
      const cls = classifyIpAddress(r.address);
      if (!cls.valid || cls.private) return false;
    }
  } catch {
    return false;
  }
  return true;
}

async function enrichAppXml(app) {
  if (
    (!app.configs || app.configs.length === 0) &&
    app.templateUrl &&
    !app._xmlChecked &&
    (await isSafeTemplateUrl(app.templateUrl))
  ) {
    try {
      const res = await fetch(app.templateUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(XML_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
      } else {
        const text = await readResponseTextBounded(res, MAX_XML_BYTES);
        const parsed = parseUnraidTemplateXml(text);
        app._xmlChecked = true;
        if (parsed.configs.length > 0) app.configs = parsed.configs;
        if (parsed.network && (!app.network || app._networkDefaulted)) {
          app.network = parsed.network;
          app._networkDefaulted = false;
        }
        if (parsed.privileged !== undefined) app.privileged = parsed.privileged;
        if (parsed.extraParams && !app.extraParams) app.extraParams = parsed.extraParams;
        if (parsed.postArgs && !app.postArgs) app.postArgs = parsed.postArgs;
        if (parsed.webui && !app.webui) app.webui = parsed.webui;
        if (parsed.icon && !app.icon) app.icon = parsed.icon;
      }
    } catch {
      // Best-effort enrichment
    }
  }
  return app;
}

export async function getAppStoreTemplate(id) {
  const cat = await ensureCatalog();
  const app = cat?.byId.get(String(id ?? ''));
  if (!app) throw new HttpError(404, 'Template not found in the Unraid Appstore');
  const enriched = await enrichAppXml(app);
  const full = caAppToTemplate(enriched);
  const {
    _hay,
    _nameLow,
    _repoLow,
    _authorLow,
    _xmlChecked,
    _networkDefaulted,
    configs,
    extraSearch,
    ...pub
  } = full;
  return pub;
}

export async function resolveDeployTemplate(id) {
  const cat = await ensureCatalog();
  const app = cat?.byId.get(String(id ?? ''));
  if (!app) return null;
  await enrichAppXml(app);
  return caAppToTemplate(app);
}

export function resetAppStoreCache() {
  mem = null;
  lastError = null;
  inFlight = null;
}

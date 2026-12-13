// Simulated Unraid host for API & E2E testing:
// - Strict GraphQL API (Apollo-style validation returning 400 on unknown fields to test schema pruning)
// - Sample Unraid Community Applications feed (/applicationFeed.json)
// - Docker Engine API over Unix socket / Windows named pipe (including Exec raw-stream upgrade)
// - emhttpd command socket (/update with CSRF check)
// - apcupsd NIS TCP server
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const hexId = (seed) => crypto.createHash('sha256').update(String(seed)).digest('hex');

export function createFakeUnraid(root, { apiKey = 'test-key' } = {}) {
  const calls = [];
  const record = (kind, detail) => calls.push({ kind, ...detail, at: Date.now() });
  const emhttp = (...parts) => path.join(root, 'emhttp', ...parts);

  /* ---------------------------------------------------------------- INI I/O */
  const readIni = (file) => {
    const out = {};
    let cur = out;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const sec = line.match(/^\["?([^"\]]+)"?\]$/);
      if (sec) {
        cur = out[sec[1]] = {};
        continue;
      }
      const kv = line.match(/^(\w+)="(.*)"$/);
      if (kv) cur[kv[1]] = kv[2];
    }
    return out;
  };

  const writeIni = (file, obj, sections = true) => {
    let text = '';
    for (const [k, v] of Object.entries(obj)) {
      if (sections && typeof v === 'object') {
        text += `["${k}"]\n`;
        for (const [a, b] of Object.entries(v)) text += `${a}="${b}"\n`;
      } else {
        text += `${k}="${v}"\n`;
      }
    }
    fs.writeFileSync(file, text);
  };

  const varIni = () => readIni(emhttp('var.ini'));
  const setVar = (patch) => writeIni(emhttp('var.ini'), { ...varIni(), ...patch }, false);

  /* ------------------------------------------------------------------ State */
  const PLEX_OLD_ID = `sha256:${hexId('old-plex')}`;
  const NC_IMG_ID = `sha256:${hexId('nc')}`;
  const SON_IMG_ID = `sha256:${hexId('son')}`;

  const containers = [
    {
      Id: 'c1'.padEnd(64, 'a'),
      Names: ['/plex'],
      Image: 'plexinc/pms-docker:latest',
      ImageID: PLEX_OLD_ID,
      State: 'running',
      Status: 'Up 3 days',
      Ports: [{ PrivatePort: 32400, PublicPort: 32400, Type: 'tcp' }],
      Labels: {
        'net.unraid.docker.webui': 'http://[IP]:[PORT:32400]/web',
        'net.unraid.docker.managed': 'dockerman',
      },
      HostConfig: { NetworkMode: 'host' },
      Created: 1700000000,
      autoStart: true,
      update: true,
    },
    {
      Id: 'c2'.padEnd(64, 'b'),
      Names: ['/nextcloud'],
      Image: 'lscr.io/linuxserver/nextcloud:latest',
      ImageID: NC_IMG_ID,
      State: 'running',
      Status: 'Up 5 hours (healthy)',
      Ports: [
        { PrivatePort: 443, PublicPort: 8443, Type: 'tcp' },
        { PrivatePort: 443, PublicPort: 8443, Type: 'tcp' },
      ],
      Labels: {},
      HostConfig: { NetworkMode: 'br0' },
      Mounts: [{ Type: 'volume', Name: 'nextcloud-config', Destination: '/config' }],
      Created: 1700001000,
      autoStart: true,
      update: false,
    },
    {
      Id: 'c3'.padEnd(64, 'c'),
      Names: ['/sonarr'],
      Image: 'lscr.io/linuxserver/sonarr',
      ImageID: SON_IMG_ID,
      State: 'exited',
      Status: 'Exited (0) 2 hours ago',
      Ports: [],
      Labels: {},
      HostConfig: { NetworkMode: 'bridge' },
      Created: 1700002000,
      autoStart: false,
      update: false,
    },
  ];

  const vms = [
    { id: 'vm:1111', uuid: '1111-aaaa', name: 'Windows 11', state: 'RUNNING' },
    { id: 'vm:2222', uuid: '2222-bbbb', name: 'Home Assistant OS', state: 'SHUTOFF' },
  ];

  const nowSec = Math.floor(Date.now() / 1000);
  const notes = [
    {
      id: 'n1',
      title: 'unRAID Status',
      subject: 'Parity check finished',
      description: '0 errors',
      importance: 'NORMAL',
      timestamp: String(nowSec - 3600),
      read: false,
    },
    {
      id: 'n2',
      title: 'unRAID Disk 2 SMART health',
      subject: 'Warning [TOWER] - reallocated sector count is 8',
      description: 'WDC_WD80 (sdd)',
      importance: 'WARNING',
      timestamp: String(nowSec - 7200),
      read: false,
    },
    {
      id: 'n3',
      title: 'Fix Common Problems',
      subject: 'Old notification',
      description: 'archived',
      importance: 'INFO',
      timestamp: String(nowSec - 86400),
      read: true,
    },
  ];

  /* --------------------------------------------------------- GraphQL Schema */
  // Deliberately omits Info.baseboard, Query.parityHistory, Vms.domain, and Notification.formattedTimestamp
  // so Halo's GraphQL schema field pruning is exercised end-to-end.
  const S = (t, list = false, args = []) => ({ t, list, args });
  const types = {
    Query: {
      online: S('Boolean'),
      info: S('Info'),
      metrics: S('Metrics'),
      array: S('UnraidArray'),
      docker: S('Docker'),
      vms: S('Vms'),
      notifications: S('Notifications'),
      me: S('Me'),
    },
    Me: { name: S('String'), roles: S('String', true) },
    Info: { os: S('InfoOs'), cpu: S('InfoCpu'), versions: S('InfoVersions') },
    InfoOs: {
      hostname: S('String'),
      kernel: S('String'),
      release: S('String'),
      uptime: S('String'),
      platform: S('String'),
    },
    InfoCpu: {
      manufacturer: S('String'),
      brand: S('String'),
      cores: S('Int'),
      threads: S('Int'),
    },
    InfoVersions: { core: S('CoreVersions') },
    CoreVersions: { unraid: S('String'), api: S('String') },
    Metrics: { cpu: S('CpuUtilization'), memory: S('MemoryUtilization') },
    CpuUtilization: { percentTotal: S('Float'), cpus: S('CpuLoad', true) },
    CpuLoad: { percentTotal: S('Float') },
    MemoryUtilization: {
      total: S('BigInt'),
      used: S('BigInt'),
      free: S('BigInt'),
      available: S('BigInt'),
      percentTotal: S('Float'),
    },
    UnraidArray: {
      state: S('String'),
      capacity: S('ArrayCapacity'),
      parities: S('ArrayDisk', true),
      disks: S('ArrayDisk', true),
      caches: S('ArrayDisk', true),
      boot: S('ArrayDisk'),
    },
    ArrayCapacity: { kilobytes: S('Capacity') },
    Capacity: { free: S('String'), used: S('String'), total: S('String') },
    ArrayDisk: Object.fromEntries(
      [
        'id',
        'name',
        'device',
        'size',
        'status',
        'type',
        'temp',
        'fsSize',
        'fsFree',
        'fsUsed',
        'fsType',
        'numReads',
        'numWrites',
        'numErrors',
        'isSpinning',
        'rotational',
        'transport',
      ].map((k) => [
        k,
        S(
          ['temp', 'numReads', 'numWrites', 'numErrors'].includes(k)
            ? 'Int'
            : ['isSpinning', 'rotational'].includes(k)
              ? 'Boolean'
              : 'String',
        ),
      ]),
    ),
    Docker: { containers: S('DockerContainer', true) },
    DockerContainer: {
      id: S('String'),
      names: S('String', true),
      image: S('String'),
      state: S('String'),
      status: S('String'),
      autoStart: S('Boolean'),
      isUpdateAvailable: S('Boolean'),
      isOrphaned: S('Boolean'),
      webUiUrl: S('String'),
      ports: S('ContainerPort', true),
    },
    ContainerPort: { privatePort: S('Int'), publicPort: S('Int'), type: S('String') },
    Vms: { domains: S('VmDomain', true) },
    VmDomain: { id: S('String'), uuid: S('String'), name: S('String'), state: S('String') },
    Notifications: { list: S('Notification', true, ['filter']) },
    Notification: {
      id: S('String'),
      title: S('String'),
      subject: S('String'),
      description: S('String'),
      importance: S('String'),
      timestamp: S('String'),
      link: S('String'),
    },
    Mutation: {
      array: S('ArrayMutations'),
      parityCheck: S('ParityCheckMutations'),
      docker: S('DockerMutations'),
      vm: S('VmMutations'),
      archiveNotification: S('Notification', false, ['id']),
      archiveAll: S('NotificationOverview'),
    },
    ArrayMutations: { setState: S('UnraidArray', false, ['input']) },
    ParityCheckMutations: {
      start: S('JSON', false, ['correct']),
      pause: S('JSON'),
      resume: S('JSON'),
      cancel: S('JSON'),
    },
    DockerMutations: {
      start: S('DockerContainer', false, ['id']),
      stop: S('DockerContainer', false, ['id']),
    },
    VmMutations: Object.fromEntries(
      ['start', 'stop', 'pause', 'resume', 'forceStop', 'reboot', 'reset'].map((k) => [
        k,
        S('Boolean', false, ['id']),
      ]),
    ),
    NotificationOverview: { unread: S('NotificationCounts') },
    NotificationCounts: { total: S('Int') },
  };
  const scalars = new Set([
    'String',
    'Int',
    'Float',
    'Boolean',
    'ID',
    'JSON',
    'BigInt',
    'PrefixedID',
  ]);

  /* --------------------------------------------------- GraphQL Mini-Engine */
  function tokenize(src) {
    const toks = [];
    let i = 0;
    while (i < src.length) {
      const c = src[i];
      if (/[\s,]/.test(c)) {
        i++;
        continue;
      }
      if (c === '#') {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }
      if ('{}()[]:!$=@'.includes(c)) {
        toks.push({ k: c, pos: i });
        i++;
        continue;
      }
      if (c === '"') {
        let j = i + 1;
        let s = '';
        while (j < src.length && src[j] !== '"') {
          s += src[j] === '\\' ? src[++j] : src[j];
          j++;
        }
        toks.push({ k: 'str', v: s, pos: i });
        i = j + 1;
        continue;
      }
      const numMatch = src.slice(i).match(/^-?\d+(\.\d+)?/);
      if (numMatch) {
        toks.push({ k: 'num', v: Number(numMatch[0]), pos: i });
        i += numMatch[0].length;
        continue;
      }
      const nameMatch = src.slice(i).match(/^[_A-Za-z][_0-9A-Za-z]*/);
      if (nameMatch) {
        toks.push({ k: 'name', v: nameMatch[0], pos: i });
        i += nameMatch[0].length;
        continue;
      }
      throw new Error(`Syntax Error: Unexpected character "${c}"`);
    }
    return toks;
  }

  function parse(src) {
    const t = tokenize(src);
    let i = 0;
    const peek = () => t[i];
    const next = () => t[i++];
    const expect = (k) => {
      const x = next();
      if (!x || x.k !== k) throw new Error(`Syntax Error: Expected ${k}`);
      return x;
    };
    const parseValue = () => {
      const x = next();
      if (x.k === '$') return { var: expect('name').v };
      if (x.k === 'num' || x.k === 'str') return x.v;
      if (x.k === 'name') {
        return x.v === 'true' ? true : x.v === 'false' ? false : x.v === 'null' ? null : x.v;
      }
      if (x.k === '[') {
        const arr = [];
        while (peek().k !== ']') arr.push(parseValue());
        next();
        return arr;
      }
      if (x.k === '{') {
        const obj = {};
        while (peek().k !== '}') {
          const key = expect('name').v;
          expect(':');
          obj[key] = parseValue();
        }
        next();
        return obj;
      }
      throw new Error('Syntax Error: bad value');
    };
    const parseTypeRef = () => {
      let name;
      if (peek().k === '[') {
        next();
        name = parseTypeRef();
        expect(']');
      } else {
        name = expect('name').v;
      }
      if (peek()?.k === '!') next();
      return name;
    };
    const parseSelectionSet = () => {
      expect('{');
      const out = [];
      while (peek().k !== '}') {
        const first = expect('name');
        let alias = null;
        let name = first.v;
        const pos = first.pos;
        if (peek().k === ':') {
          next();
          alias = first.v;
          name = expect('name').v;
        }
        const args = {};
        const argPos = {};
        if (peek()?.k === '(') {
          next();
          while (peek().k !== ')') {
            const a = expect('name');
            expect(':');
            args[a.v] = parseValue();
            argPos[a.v] = a.pos;
          }
          next();
        }
        const sel = peek()?.k === '{' ? parseSelectionSet() : null;
        out.push({ alias, name, args, argPos, sel, pos });
      }
      next();
      return out;
    };

    let op = 'query';
    const vars = [];
    if (peek().k === 'name') {
      op = next().v;
      if (peek().k === 'name') next();
      if (peek().k === '(') {
        next();
        while (peek().k !== ')') {
          expect('$');
          const n = expect('name').v;
          expect(':');
          vars.push({ name: n, type: parseTypeRef() });
          if (peek().k === '=') {
            next();
            parseValue();
          }
        }
        next();
      }
    }
    return { op, vars, sel: parseSelectionSet() };
  }

  const loc = (src, pos) => {
    const before = src.slice(0, pos).split('\n');
    return { line: before.length, column: before.at(-1).length + 1 };
  };

  function validate(src, doc) {
    const errors = [];
    for (const v of doc.vars) {
      if (!types[v.type] && !scalars.has(v.type)) {
        errors.push({ message: `Unknown type "${v.type}".` });
      }
    }
    const walk = (sel, typeName) => {
      for (const f of sel) {
        if (f.name === '__typename') continue;
        const def = types[typeName]?.[f.name];
        if (!def) {
          errors.push({
            message: `Cannot query field "${f.name}" on type "${typeName}".`,
            locations: [loc(src, f.pos)],
            extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
          });
          continue;
        }
        for (const a of Object.keys(f.args)) {
          if (!def.args.includes(a)) {
            errors.push({
              message: `Unknown argument "${a}" on field "${typeName}.${f.name}".`,
              locations: [loc(src, f.argPos[a])],
              extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
            });
          }
        }
        const isScalar = scalars.has(def.t);
        if (!isScalar && !f.sel) {
          errors.push({
            message: `Field "${f.name}" of type "${def.list ? `[${def.t}]` : def.t}" must have a selection of subfields. Did you mean "${f.name} { ... }"?`,
            locations: [loc(src, f.pos)],
            extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
          });
        }
        if (isScalar && f.sel) {
          errors.push({
            message: `Field "${f.name}" must not have a selection since type "${def.t}" has no subfields.`,
            locations: [loc(src, f.pos)],
            extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
          });
        }
        if (!isScalar && f.sel) walk(f.sel, def.t);
      }
    };
    walk(doc.sel, doc.op === 'mutation' ? 'Mutation' : 'Query');
    return errors;
  }

  const resolveArgs = (args, vars) =>
    JSON.parse(
      JSON.stringify(args, (_k, v) =>
        v && typeof v === 'object' && 'var' in v ? vars[v.var] : v,
      ),
    );

  function execute(sel, obj, typeName, vars) {
    if (obj === null || obj === undefined) return null;
    const out = {};
    for (const f of sel) {
      const key = f.alias ?? f.name;
      if (f.name === '__typename') {
        out[key] = typeName;
        continue;
      }
      let val = obj[f.name];
      if (typeof val === 'function') val = val(resolveArgs(f.args, vars));
      const def = types[typeName][f.name];
      if (f.sel && val !== null && val !== undefined) {
        val = Array.isArray(val)
          ? val.map((x) => execute(f.sel, x, def.t, vars))
          : execute(f.sel, val, def.t, vars);
      }
      out[key] = val ?? null;
    }
    return out;
  }

  /* -------------------------------------------------------------- Resolvers */
  const disksIni = () => readIni(emhttp('disks.ini'));
  const arrayDisk = ([key, d]) => ({
    id: key,
    name: key,
    device: d.device,
    size: d.size,
    status: d.status,
    type: d.type.toUpperCase(),
    temp: d.temp === '*' ? null : Number(d.temp),
    fsSize: d.fsSize,
    fsFree: d.fsFree,
    fsUsed: String(Number(d.fsSize || 0) - Number(d.fsFree || 0)),
    fsType: d.fsType,
    numReads: Number(d.numReads),
    numWrites: Number(d.numWrites),
    numErrors: Number(d.numErrors),
    isSpinning: d.spundown !== '1',
    rotational: d.rotational === '1',
    transport: d.transport,
  });

  const arrayView = () => {
    const all = Object.entries(disksIni());
    const data = all.filter(([, d]) => d.type === 'Data');
    const total = data.reduce((a, [, d]) => a + Number(d.fsSize || 0), 0);
    const free = data.reduce((a, [, d]) => a + Number(d.fsFree || 0), 0);
    return {
      state: varIni().mdState,
      capacity: {
        kilobytes: { total: String(total), free: String(free), used: String(total - free) },
      },
      parities: all.filter(([, d]) => d.type === 'Parity').map(arrayDisk),
      disks: data.map(arrayDisk),
      caches: all.filter(([, d]) => d.type === 'Cache').map(arrayDisk),
      boot: all.filter(([, d]) => d.type === 'Flash').map(arrayDisk)[0] ?? null,
    };
  };

  const ctrView = (c) => ({
    id: c.Id,
    names: c.Names,
    image: c.Image,
    state: c.State.toUpperCase(),
    status: c.Status,
    autoStart: c.autoStart,
    isUpdateAvailable: c.update,
    isOrphaned: Boolean(c.orphaned),
    webUiUrl: c.Labels['net.unraid.docker.webui'] ?? null,
    ports: c.Ports.map((p) => ({
      privatePort: p.PrivatePort,
      publicPort: p.PublicPort,
      type: p.Type.toUpperCase(),
    })),
  });

  const findCtr = (id) => {
    const c = containers.find((x) => x.Id === id || x.Id.startsWith(id));
    if (!c) throw new Error(`Container ${id} not found`);
    return c;
  };
  const findVm = (id) => {
    const v = vms.find((x) => x.id === id);
    if (!v) throw new Error(`VM ${id} not found`);
    return v;
  };
  const vmSet = (state, action) => ({ id }) => {
    const v = findVm(id);
    record('vm', { id, action });
    v.state = state;
    return true;
  };

  const rootQuery = {
    online: true,
    me: { name: 'api-key', roles: ['ADMIN'] },
    info: {
      os: {
        hostname: 'Tower',
        kernel: '6.12.24-Unraid',
        release: '7.2.0',
        uptime: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        platform: 'linux',
      },
      cpu: { manufacturer: 'AMD', brand: 'Ryzen 9 7950X', cores: 16, threads: 32 },
      versions: { core: { unraid: '7.2.0', api: '4.20.0' } },
    },
    metrics: {
      cpu: {
        percentTotal: 12.5,
        cpus: Array.from({ length: 8 }, (_, i) => ({ percentTotal: i * 5 })),
      },
      memory: {
        total: 64 * 2 ** 30,
        used: 20 * 2 ** 30,
        free: 44 * 2 ** 30,
        available: 44 * 2 ** 30,
        percentTotal: 31.25,
      },
    },
    get array() {
      return arrayView();
    },
    get docker() {
      return { containers: containers.map(ctrView) };
    },
    get vms() {
      return { domains: vms.map((v) => ({ ...v })) };
    },
    notifications: {
      list: ({ filter }) =>
        notes
          .filter((n) => (filter?.type === 'ARCHIVE' ? n.read : !n.read))
          .slice(filter?.offset ?? 0, (filter?.offset ?? 0) + (filter?.limit ?? 50)),
    },
  };

  /* ---------------------------------------------------------- Docker Engine */
  let imageCounter = 0;
  const norm = (ref) => (/:[^/]+$/.test(ref) ? ref : `${ref}:latest`);
  const repoOf = (ref) => norm(ref).replace(/:[^/:]+$/, '');
  const images = new Map();
  const registry = new Map();

  const normalizeImgId = (id) =>
    id.startsWith('sha256:') && id.length === 71 ? id : `sha256:${hexId(id)}`;

  const addImage = (rawId, ref, digest, Config) => {
    const fullId = normalizeImgId(rawId);
    images.set(fullId, {
      Id: fullId,
      LegacyId: rawId,
      RepoTags: [norm(ref)],
      RepoDigests: [`${repoOf(ref)}@${digest}`],
      Config,
      Created: 1700000000 + imageCounter * 3600,
      Size: 80000000 + imageCounter * 12000000,
      Labels: Config?.Labels ?? {},
    });
    return fullId;
  };

  const imgByRef = (ref) => {
    const clean = String(ref ?? '').replace(/^sha256:/, '');
    return [...images.values()].find(
      (i) =>
        i.RepoTags.includes(norm(ref)) ||
        i.Id === ref ||
        i.LegacyId === ref ||
        (clean.length >= 6 && i.Id.replace(/^sha256:/, '').startsWith(clean)),
    );
  };

  const plexOld = {
    Env: ['PATH=/usr/bin', 'PLEX_VERSION=1'],
    Cmd: ['/init'],
    Labels: { 'org.opencontainers.image.version': '1.0' },
  };
  addImage(PLEX_OLD_ID, 'plexinc/pms-docker:latest', 'sha256:d-plex-1', plexOld);
  registry.set('plexinc/pms-docker:latest', {
    digest: 'sha256:d-plex-2',
    Config: {
      Env: ['PATH=/usr/bin', 'PLEX_VERSION=2'],
      Cmd: ['/init-v2'],
      Labels: { 'org.opencontainers.image.version': '2.0' },
    },
  });

  const lsio = { Env: ['PATH=/usr/bin', 'HOME=/root'], Cmd: ['/init'], Labels: { build_version: 'v1' } };
  addImage(NC_IMG_ID, 'lscr.io/linuxserver/nextcloud:latest', 'sha256:d-nc', lsio);
  registry.set('lscr.io/linuxserver/nextcloud:latest', { digest: 'sha256:d-nc', Config: lsio });
  addImage(SON_IMG_ID, 'lscr.io/linuxserver/sonarr:latest', 'sha256:d-son', lsio);
  registry.set('lscr.io/linuxserver/sonarr:latest', { digest: 'sha256:d-son', Config: lsio });

  const engineState = { failPull: null };

  const mergeEnv = (base, over) => {
    const m = new Map((base ?? []).map((e) => [e.split('=')[0], e]));
    for (const e of over ?? []) m.set(e.split('=')[0], e);
    return [...m.values()];
  };

  for (const c of containers) {
    const im = images.get(c.ImageID);
    c.Config = {
      Image: c.Image,
      Hostname: c.Id.slice(0, 12),
      Tty: false,
      Env: mergeEnv(im?.Config.Env, ['TZ=Europe/Zagreb']),
      Cmd: im?.Config.Cmd,
      Labels: { ...(im?.Config.Labels ?? {}), ...c.Labels },
    };
  }

  const rootMutation = {
    array: {
      setState: ({ input }) => {
        record('array', { desired: input.desiredState });
        setVar({
          mdState: input.desiredState === 'START' ? 'STARTED' : 'STOPPED',
          fsState: input.desiredState === 'START' ? 'Started' : 'Stopped',
        });
        for (const c of containers) {
          if (input.desiredState === 'STOP') {
            c.State = 'exited';
            c.Status = 'Exited (0) seconds ago';
          }
        }
        return arrayView();
      },
    },
    parityCheck: {
      start: ({ correct }) => {
        record('parity', { action: correct ? 'start-correct' : 'start' });
        setVar({
          mdResync: '22000000000',
          mdResyncPos: '1100000000',
          mdResyncSize: '22000000000',
          mdResyncDt: '10',
          mdResyncDb: '2400000',
          mdResyncCorr: correct ? '1' : '0',
          mdResyncAction: 'check P',
          sbSyncErrs: '0',
        });
        return true;
      },
      pause: () => {
        record('parity', { action: 'pause' });
        setVar({ mdResync: '0' });
        return true;
      },
      resume: () => {
        record('parity', { action: 'resume' });
        setVar({ mdResync: '22000000000' });
        return true;
      },
      cancel: () => {
        record('parity', { action: 'cancel' });
        setVar({ mdResync: '0', mdResyncPos: '0' });
        return true;
      },
    },
    refreshDockerDigests: () => {
      record('gql-docker', { action: 'refreshDockerDigests' });
      for (const c of containers) {
        const im = images.get(c.ImageID);
        const r = registry.get(norm(c.Image));
        c.update = Boolean(im && r && !im.RepoDigests.some((d) => d.endsWith(`@${r.digest}`)));
      }
      return true;
    },
    docker: {
      updateContainer: ({ id }) => {
        const c = findCtr(id);
        record('gql-docker', { id, action: 'updateContainer' });
        const ref = norm(c.Image);
        const r = registry.get(ref);
        if (!r) throw new Error(`Pull failed: manifest for ${ref} not found`);
        let im = imgByRef(ref);
        if (!im || !im.RepoDigests.some((d) => d.endsWith(`@${r.digest}`))) {
          if (im) im.RepoTags = im.RepoTags.filter((t) => t !== ref);
          addImage(`pulled-${++imageCounter}`, ref, r.digest, r.Config);
          im = imgByRef(ref);
        }
        c.Id = `tpl${Date.now()}`.padEnd(64, 'e');
        c.ImageID = im.Id;
        c.update = false;
        c.Config = {
          ...c.Config,
          Env: mergeEnv(im.Config.Env, ['TZ=Europe/Zagreb']),
          Cmd: im.Config.Cmd,
          Labels: { ...im.Config.Labels, ...c.Labels },
        };
        return ctrView(c);
      },
      start: ({ id }) => {
        const c = findCtr(id);
        record('gql-docker', { id, action: 'start' });
        c.State = 'running';
        c.Status = 'Up 1 second';
        return ctrView(c);
      },
      stop: ({ id }) => {
        const c = findCtr(id);
        record('gql-docker', { id, action: 'stop' });
        c.State = 'exited';
        c.Status = 'Exited (0) 1 second ago';
        return ctrView(c);
      },
    },
    vm: {
      start: vmSet('RUNNING', 'start'),
      stop: vmSet('SHUTOFF', 'stop'),
      pause: vmSet('PAUSED', 'pause'),
      resume: vmSet('RUNNING', 'resume'),
      forceStop: vmSet('SHUTOFF', 'forceStop'),
      reboot: vmSet('RUNNING', 'reboot'),
      reset: vmSet('RUNNING', 'reset'),
    },
    archiveNotification: ({ id }) => {
      const n = notes.find((x) => x.id === id);
      record('notification', { id });
      if (n) n.read = true;
      return n;
    },
    archiveAll: () => {
      record('notification', { id: 'all' });
      notes.forEach((n) => (n.read = true));
      return { unread: { total: 0 } };
    },
  };

  /* -------------------------------------------- Sample Unraid CA AppFeed */
  const sampleFeed = {
    last_updated: '2026-12-07 12:00',
    categories: [
      { Cat: 'AI:', Des: 'AI' },
      { Cat: 'Downloaders:', Des: 'Downloaders' },
      { Cat: 'HomeAutomation:', Des: 'Home Automation' },
      { Cat: 'MediaApp:', Des: 'Media Applications' },
      { Cat: 'MediaServer:', Des: 'Media Servers' },
      { Cat: 'Network:', Des: 'Network Services' },
      { Cat: 'Plugins:', Des: 'Plugins' },
      { Cat: 'Tools:', Des: 'Tools / Utilities' },
    ],
    applist: [
      {
        Name: 'Plex-Media-Server',
        Repository: 'plexinc/pms-docker:latest',
        Repo: "Official Plex's Repository",
        TemplatePath: '/tmp/GitHub/AppFeed/plex/plex-media-server.xml',
        CategoryList: ['MediaServer-Video'],
        Overview:
          '[b]Plex[/b] organizes all of your video, music and photo collections.[br]Streams everywhere.',
        Icon: '',
        Official: true,
        Network: 'host',
        Privileged: 'false',
        WebUI: 'http://[IP]:[PORT:32400]/web',
        Project: 'https://www.plex.tv/',
        Support: 'https://forums.unraid.net/topic/plex/',
        downloads: 520000000,
        stars: 3400,
        topTrending: 2.4,
        FirstSeen: 1500000000,
        LastUpdate: 1796000000,
        Config: [
          {
            '@attributes': {
              Name: 'Config Path',
              Target: '/config',
              Default: '/mnt/user/appdata/plex',
              Mode: 'rw',
              Type: 'Path',
              Display: 'always',
              Required: 'true',
            },
            value: '',
          },
          {
            '@attributes': {
              Name: 'Transcode',
              Target: '/transcode',
              Default: '',
              Mode: 'rw',
              Type: 'Path',
              Display: 'always',
              Required: 'false',
            },
            value: '',
          },
          {
            '@attributes': {
              Name: 'Claim Token',
              Target: 'PLEX_CLAIM',
              Default: '',
              Type: 'Variable',
              Display: 'always',
              Required: 'false',
              Mask: 'true',
            },
            value: '',
          },
        ],
      },
      {
        Name: 'Immich',
        Repository: 'ghcr.io/imagegenius/immich:latest',
        Repo: "ImageGenius's Repository",
        TemplatePath: '/tmp/GitHub/AppFeed/imagegenius/immich.xml',
        CategoryList: ['MediaApp-Photos', 'AI'],
        Overview:
          'High performance self-hosted photo and video backup solution with ML face recognition.',
        Icon: '',
        Official: false,
        Network: 'bridge',
        Privileged: 'false',
        ExtraParams: '--shm-size=2g --gpus=all --cap-add=SYS_NICE',
        WebUI: 'http://[IP]:[PORT:8080]/',
        Project: 'https://immich.app/',
        Requires: 'Requires PostgreSQL with pgvecto.rs and Redis.',
        downloads: 42000000,
        stars: 980,
        topTrending: 9.8,
        FirstSeen: 1700000000,
        LastUpdate: 1796500000,
        Branch: [
          { Tag: 'latest', TagDescription: 'Stable release' },
          { Tag: 'cuda', TagDescription: 'NVIDIA CUDA acceleration' },
        ],
        Config: [
          {
            '@attributes': {
              Name: 'WebUI Port',
              Target: '8080',
              Default: '8080',
              Mode: 'tcp',
              Type: 'Port',
              Display: 'always',
              Required: 'true',
            },
            value: '8080',
          },
          {
            '@attributes': {
              Name: 'Appdata',
              Target: '/config',
              Default: '/mnt/user/appdata/immich',
              Mode: 'rw',
              Type: 'Path',
              Display: 'always',
              Required: 'true',
            },
            value: '/mnt/user/appdata/immich',
          },
          {
            '@attributes': {
              Name: 'Photos Library',
              Target: '/photos',
              Default: '',
              Mode: 'rw',
              Type: 'Path',
              Display: 'always',
              Required: 'false',
            },
            value: '',
          },
          {
            '@attributes': {
              Name: 'DB Password',
              Target: 'DB_PASSWORD',
              Default: '',
              Type: 'Variable',
              Display: 'always',
              Required: 'true',
              Mask: 'true',
            },
            value: '',
          },
          {
            '@attributes': {
              Name: 'PUID',
              Target: 'PUID',
              Default: '99',
              Type: 'Variable',
              Display: 'advanced',
              Required: 'false',
            },
            value: '99',
          },
        ],
      },
      {
        Name: 'Ollama',
        Repository: 'ollama/ollama:latest',
        Repo: "Ollama's Repository",
        TemplatePath: '/tmp/GitHub/AppFeed/ollama/ollama.xml',
        CategoryList: ['AI'],
        Overview:
          'Get up and running with large language models locally on your Unraid server.',
        Icon: '',
        Official: true,
        Network: 'bridge',
        Privileged: 'false',
        ExtraParams: '--gpus all',
        downloads: 95000000,
        stars: 2100,
        topTrending: 14.2,
        FirstSeen: 1710000000,
        LastUpdate: 1796600000,
        Config: [
          {
            '@attributes': {
              Name: 'API Port',
              Target: '11434',
              Default: '11434',
              Mode: 'tcp',
              Type: 'Port',
              Display: 'always',
              Required: 'true',
            },
            value: '11434',
          },
          {
            '@attributes': {
              Name: 'Models',
              Target: '/root/.ollama',
              Default: '/mnt/user/appdata/ollama',
              Mode: 'rw',
              Type: 'Path',
              Display: 'always',
              Required: 'true',
            },
            value: '',
          },
        ],
      },
      {
        Name: 'OldDeprecatedApp',
        Repository: 'legacy/old:latest',
        Repo: "Old's Repository",
        TemplatePath: '/tmp/GitHub/AppFeed/old/deprecated.xml',
        CategoryList: ['Tools-Utilities'],
        Overview: 'Deprecated legacy container.',
        Deprecated: true,
        downloads: 100,
      },
      { Name: 'BlockedApp', Repository: 'bad/app:latest', Blacklist: true, Overview: 'Blacklisted' },
      {
        Name: 'SomePlugin',
        Plugin: true,
        PluginURL: 'https://example.com/x.plg',
        Overview: 'Unraid plugin, not Docker',
      },
    ],
  };

  /* ----------------------------------------------------------- GraphQL HTTP */
  const gql = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const reply = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url === '/applicationFeed.json' && req.method === 'GET') {
        return reply(200, sampleFeed);
      }
      if (req.url !== '/graphql' || req.method !== 'POST') {
        return reply(404, { errors: [{ message: 'Not found' }] });
      }
      if (req.headers['x-api-key'] !== apiKey) {
        return reply(401, { errors: [{ message: 'Invalid API key' }] });
      }
      if (req.headers.origin) {
        return reply(400, { errors: [{ message: 'CORS: origin not allowed' }] });
      }
      let q;
      try {
        q = JSON.parse(body);
      } catch {
        return reply(400, { errors: [{ message: 'Bad JSON' }] });
      }
      let doc;
      try {
        doc = parse(q.query);
      } catch (e) {
        return reply(400, { errors: [{ message: e.message }] });
      }
      const errors = validate(q.query, doc);
      record('gql', { op: doc.op, ok: !errors.length, query: q.query.slice(0, 200) });
      if (errors.length) return reply(400, { errors });
      try {
        reply(200, {
          data: execute(
            doc.sel,
            doc.op === 'mutation' ? rootMutation : rootQuery,
            doc.op === 'mutation' ? 'Mutation' : 'Query',
            q.variables ?? {},
          ),
        });
      } catch (e) {
        reply(200, { data: null, errors: [{ message: e.message }] });
      }
    });
  });

  /* ------------------------------------------------------- Docker Endpoints */
  const builtinNetId = { bridge: 'netbridge', host: 'nethost', none: 'netnone', br0: 'netbr0' };
  const customNetworks = [];
  const netByIdOrName = (ref) => {
    const built = [
      { Id: 'netbridge', Name: 'bridge' },
      { Id: 'nethost', Name: 'host' },
      { Id: 'netnone', Name: 'none' },
      { Id: 'netbr0', Name: 'br0' },
    ];
    return [...built, ...customNetworks].find((n) => n.Id === ref || n.Name === ref) ?? null;
  };

  const networksOf = (c) => {
    const mode = String(c.HostConfig?.NetworkMode ?? 'bridge');
    if (mode.startsWith('container:')) return {};
    const names = [...new Set([mode, ...(c.extraNetworks ?? [])])];
    return Object.fromEntries(
      names.map((name, i) => [
        name,
        {
          NetworkID: builtinNetId[name] ?? customNetworks.find((n) => n.Name === name)?.Id ?? '',
          IPAddress:
            c.State === 'running' && name !== 'host' && name !== 'none' ? `172.18.0.${10 + i}` : '',
          Aliases: null,
          IPAMConfig: null,
          Links: null,
        },
      ]),
    );
  };

  const inspectPortsOf = (c) =>
    Object.fromEntries(
      (c.Ports ?? []).map((pt) => [
        `${pt.PrivatePort}/${pt.Type}`,
        pt.PublicPort ? [{ HostIp: '0.0.0.0', HostPort: String(pt.PublicPort) }] : null,
      ]),
    );

  const customVolumes = [
    {
      Name: 'nextcloud-config',
      Driver: 'local',
      Scope: 'local',
      Mountpoint: '/var/lib/docker/volumes/nextcloud-config/_data',
      Labels: {},
      CreatedAt: '2024-01-01T00:00:00Z',
    },
    {
      Name: 'sonarr-config',
      Driver: 'local',
      Scope: 'local',
      Mountpoint: '/var/lib/docker/volumes/sonarr-config/_data',
      Labels: {},
      CreatedAt: '2024-02-01T00:00:00Z',
    },
  ];
  const execs = new Map();
  const findSafe = (id) => containers.find((x) => x.Id === id || x.Id.startsWith(id));

  const dockerSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://d');
      const p = u.pathname.replace(/^\/v[\d.]+/, '');
      const json = (s, o) => {
        res.writeHead(s, { 'content-type': 'application/json' });
        res.end(o === undefined ? '' : JSON.stringify(o));
      };
      const stream = (...lines) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(`${lines.map((l) => JSON.stringify(l)).join('\r\n')}\r\n`);
      };
      let m;
      const parseFilters = () => {
        const raw = u.searchParams.get('filters');
        if (!raw) return null;
        try {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === 'object' ? parsed : null;
        } catch {
          return null;
        }
      };
      const filterValues = (f, key) => {
        const v = f?.[key];
        if (!v) return [];
        if (Array.isArray(v)) return v.map(String);
        if (typeof v === 'object') return Object.keys(v).filter((k) => v[k]);
        return [];
      };
      const matchesFilters = (f, { names = [], id = '', state = '', labels = {} } = {}) => {
        if (!f) return true;
        for (const lbl of filterValues(f, 'label')) {
          const eq = lbl.indexOf('=');
          if (eq >= 0) {
            const k = lbl.slice(0, eq);
            const val = lbl.slice(eq + 1);
            if (String(labels?.[k] ?? '') !== val) return false;
          } else if (!(lbl in (labels ?? {}))) {
            return false;
          }
        }
        const wantNames = filterValues(f, 'name');
        if (wantNames.length > 0 && !wantNames.some((w) => names.some((n) => n.includes(w)))) {
          return false;
        }
        const wantIds = filterValues(f, 'id');
        if (wantIds.length > 0 && !wantIds.some((w) => id.startsWith(w))) {
          return false;
        }
        const wantStatus = filterValues(f, 'status');
        if (wantStatus.length > 0 && !wantStatus.includes(state)) {
          return false;
        }
        return true;
      };

      if (p === '/containers/json') {
        const filters = parseFilters();
        const showAll = ['1', 'true'].includes(u.searchParams.get('all'));
        return json(
          200,
          containers
            .filter(
              (c) =>
                (showAll || c.State === 'running') &&
                matchesFilters(filters, {
                  names: (c.Names ?? []).map((n) => String(n).replace(/^\//, '')),
                  id: c.Id ?? '',
                  state: c.State ?? '',
                  labels: c.Labels ?? {},
                }),
            )
            .map((orig) => {
              const { autoStart, update, Config, extraNetworks, ...c } = orig;
              return {
                ...c,
                HostConfig: { NetworkMode: orig.HostConfig?.NetworkMode },
                NetworkSettings: { Networks: networksOf(orig) },
              };
            }),
        );
      }

      if ((m = p.match(/^\/containers\/([^/]+)\/stats$/))) {
        const c = findSafe(m[1]);
        if (!c) return json(404, { message: 'no such container' });
        const n = Date.now();
        return json(200, {
          cpu_stats: {
            cpu_usage: { total_usage: n * 1000 * (c.State === 'running' ? 0.05 : 0) },
            system_cpu_usage: n * 1e6,
            online_cpus: 8,
          },
          precpu_stats: {},
          memory_stats: {
            usage: 512 * 2 ** 20,
            limit: 8 * 2 ** 30,
            stats: { inactive_file: 12 * 2 ** 20 },
          },
        });
      }

      if ((m = p.match(/^\/containers\/([^/]+)\/json$/))) {
        const c = findSafe(decodeURIComponent(m[1]));
        if (!c) return json(404, { message: 'No such container' });
        return json(200, {
          Id: c.Id,
          Name: c.Names[0],
          Image: c.ImageID,
          State: { Running: c.State === 'running', Status: c.State },
          Config: c.Config,
          HostConfig: c.HostConfig,
          Mounts: c.Mounts ?? [],
          NetworkSettings: { Networks: networksOf(c), Ports: inspectPortsOf(c) },
        });
      }

      if ((m = p.match(/^\/containers\/([^/]+)\/exec$/)) && req.method === 'POST') {
        const c = findSafe(decodeURIComponent(m[1]));
        if (!c) return json(404, { message: 'No such container' });
        const id = `exec-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        execs.set(id, { containerId: c.Id });
        return json(201, { Id: id });
      }

      if ((m = p.match(/^\/exec\/([^/]+)\/resize$/)) && req.method === 'POST') return json(200);

      if ((m = p.match(/^\/containers\/([^/]+)\/logs$/))) {
        const c = findSafe(m[1]);
        if (!c) return json(404, { message: 'No such container' });
        const frames = [
          `2026-09-28T10:00:00.000000000Z ${c.Names[0].slice(1)} starting\n`,
          '2026-09-28T10:00:01.000000000Z listening on port 8080\n',
        ].map((line, i) => {
          const b = Buffer.from(line);
          const h = Buffer.alloc(8);
          h[0] = i === 1 ? 2 : 1;
          h.writeUInt32BE(b.length, 4);
          return Buffer.concat([h, b]);
        });
        res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
        return res.end(Buffer.concat(frames));
      }

      if (
        (m = p.match(/^\/containers\/([^/]+)\/(start|stop|restart|pause|unpause)$/)) &&
        req.method === 'POST'
      ) {
        const c = findSafe(m[1]);
        if (!c) return json(404, { message: 'No such container' });
        if (m[2] === 'start' || m[2] === 'restart') {
          const mode = String(c.HostConfig?.NetworkMode ?? '');
          if (mode.startsWith('container:')) {
            const target = findSafe(mode.slice(10));
            if (!target || target.State !== 'running') {
              return json(500, {
                message: `joining network namespace of container: No such container: ${mode.slice(10)}`,
              });
            }
          }
        }
        record('docker', { id: c.Id, name: c.Names[0], action: m[2] });
        c.State = {
          start: 'running',
          restart: 'running',
          unpause: 'running',
          stop: 'exited',
          pause: 'paused',
        }[m[2]];
        c.Status = {
          running: 'Up 1 second',
          exited: 'Exited (0) 1 second ago',
          paused: 'Up 1 second (Paused)',
        }[c.State];
        return json(204);
      }

      if ((m = p.match(/^\/containers\/([^/]+)\/rename$/)) && req.method === 'POST') {
        const c = findSafe(m[1]);
        c.Names = [`/${u.searchParams.get('name')}`];
        record('docker', { id: c.Id, action: 'rename', to: u.searchParams.get('name') });
        return json(204);
      }

      if (p === '/images/create' && req.method === 'POST') {
        const ref = norm(`${u.searchParams.get('fromImage')}:${u.searchParams.get('tag')}`);
        record('docker', { action: 'pull', image: ref });
        if (engineState.failPull) {
          return stream(
            { status: `Pulling from ${repoOf(ref)}` },
            { errorDetail: { message: engineState.failPull }, error: engineState.failPull },
          );
        }
        const r = registry.get(ref);
        if (!r) {
          return stream({
            errorDetail: { message: `manifest for ${ref} not found: manifest unknown` },
            error: `manifest for ${ref} not found: manifest unknown`,
          });
        }
        const cur = imgByRef(ref);
        if (cur && cur.RepoDigests.some((d) => d.endsWith(`@${r.digest}`))) {
          return stream({ status: `Status: Image is up to date for ${ref}` });
        }
        if (cur) cur.RepoTags = cur.RepoTags.filter((t) => t !== ref);
        addImage(`pulled-${++imageCounter}`, ref, r.digest, r.Config);
        return stream(
          { status: 'Pulling fs layer' },
          { status: `Status: Downloaded newer image for ${ref}` },
        );
      }

      if (p === '/images/json' && req.method === 'GET') {
        return json(200, [...images.values()]);
      }

      if ((m = p.match(/^\/images\/(.+)\/history$/)) && req.method === 'GET') {
        const im = imgByRef(decodeURIComponent(m[1]));
        if (!im) return json(404, { message: `No such image: ${m[1]}` });
        return json(200, [
          {
            Id: im.Id,
            Created: im.Created,
            Author: 'Halo Test Builder',
            Size: im.Size,
            Comment: 'base layer',
            Tags: im.RepoTags,
          },
        ]);
      }

      if (p === '/images/prune' && req.method === 'POST') {
        const used = new Set(containers.map((c) => c.ImageID));
        let allUnused = false;
        try {
          const rawFilters = u.searchParams.get('filters');
          if (rawFilters) {
            const f = JSON.parse(rawFilters);
            if (Array.isArray(f?.dangling) && f.dangling.includes('false')) allUnused = true;
          }
        } catch {
          // Ignore malformed filter
        }
        const targets = [...images.values()].filter(
          (im) => !used.has(im.Id) && (allUnused || im.RepoTags.length === 0),
        );
        const deleted = [];
        for (const im of targets) {
          for (const tag of im.RepoTags) deleted.push({ Untagged: tag });
          deleted.push({ Deleted: im.Id });
          images.delete(im.Id);
        }
        return json(200, {
          ImagesDeleted: deleted,
          SpaceReclaimed: targets.length * 50000000,
        });
      }

      if ((m = p.match(/^\/images\/(.+)\/json$/))) {
        const im = imgByRef(decodeURIComponent(m[1]));
        return im ? json(200, im) : json(404, { message: `No such image: ${decodeURIComponent(m[1])}` });
      }

      if ((m = p.match(/^\/distribution\/(.+)\/json$/))) {
        const r = registry.get(norm(decodeURIComponent(m[1])));
        return r
          ? json(200, {
              Descriptor: {
                mediaType: 'application/vnd.oci.image.index.v1+json',
                digest: r.digest,
                size: 1234,
              },
            })
          : json(401, { message: 'unauthorized: authentication required' });
      }

      if ((m = p.match(/^\/images\/(.+)$/)) && req.method === 'DELETE') {
        const raw = decodeURIComponent(m[1]);
        const im = imgByRef(raw);
        if (!im) return json(404, { message: `No such image: ${raw}` });
        const force = u.searchParams.get('force') === '1';
        if (!force && containers.some((c) => c.ImageID === im.Id)) {
          return json(409, {
            message: `conflict: unable to delete ${im.Id} (must be forced) - image is being used by a container`,
          });
        }
        record('docker', { action: 'rmi', id: im.Id, legacyId: im.LegacyId });
        images.delete(im.Id);
        return json(200, [{ Deleted: im.Id }]);
      }

      if (p === '/containers/create' && req.method === 'POST') {
        const cfg = JSON.parse(body);
        const name = u.searchParams.get('name');
        if (containers.some((c) => c.Names[0] === `/${name}`)) {
          return json(409, {
            message: `Conflict. The container name "/${name}" is already in use`,
          });
        }
        const im = imgByRef(cfg.Image);
        if (!im) return json(404, { message: `No such image: ${cfg.Image}` });
        const hc = { ...(cfg.HostConfig ?? {}) };
        let mode = String(hc.NetworkMode ?? 'bridge');
        if (mode.startsWith('container:')) {
          if (cfg.Hostname) {
            return json(400, { message: 'conflicting options: hostname and the network mode' });
          }
          if (cfg.ExposedPorts && Object.keys(cfg.ExposedPorts).length) {
            return json(400, {
              message: 'conflicting options: port exposing and the container type network mode',
            });
          }
          const target = mode.slice(10);
          const t = findSafe(target) ?? containers.find((c) => c.Names[0] === `/${target}`);
          if (!t) return json(404, { message: `No such container: ${target}` });
          mode = `container:${t.Id}`;
        }
        const old = containers.find((c) => c.Names[0].startsWith(`/${name}-halo-old`));
        const Id = `new${Date.now()}${Math.random().toString(16).slice(2, 8)}`.padEnd(64, 'f');
        const Config = {
          ...cfg,
          HostConfig: undefined,
          NetworkingConfig: undefined,
          Image: cfg.Image,
          Hostname: cfg.Hostname ?? (mode.startsWith('container:') ? undefined : Id.slice(0, 12)),
          Env: mergeEnv(im.Config.Env, cfg.Env),
          Cmd: cfg.Cmd ?? im.Config.Cmd,
          Labels: { ...(im.Config.Labels ?? {}), ...(cfg.Labels ?? {}) },
        };
        const nc = {
          Id,
          Names: [`/${name}`],
          Image: cfg.Image,
          ImageID: im.Id,
          State: 'created',
          Status: 'Created',
          Ports: old?.Ports ?? [],
          Labels: Config.Labels,
          HostConfig: { ...hc, NetworkMode: mode },
          Mounts: old?.Mounts ?? [],
          Created: Math.floor(Date.now() / 1000),
          autoStart: old?.autoStart ?? false,
          update: old?.update ?? false,
          Config,
        };
        containers.push(nc);
        record('docker', { action: 'create', name, config: Config, hostConfig: nc.HostConfig });
        return json(201, { Id });
      }

      if ((m = p.match(/^\/containers\/([^/]+)$/)) && req.method === 'DELETE') {
        const idx = containers.findIndex((c) => c.Id === m[1] || c.Id.startsWith(m[1]));
        if (idx >= 0) {
          if (containers[idx].State === 'running' && u.searchParams.get('force') !== '1') {
            return json(409, { message: 'You cannot remove a running container without force' });
          }
          record('docker', { action: 'remove', name: containers[idx].Names[0] });
          containers.splice(idx, 1);
        }
        return json(204);
      }

      if ((m = p.match(/^\/networks\/([^/]+)\/connect$/)) && req.method === 'POST') {
        const netObj = netByIdOrName(decodeURIComponent(m[1]));
        if (!netObj) return json(404, { message: `network ${m[1]} not found` });
        const { Container: ref } = JSON.parse(body || '{}');
        const c = findSafe(ref) ?? containers.find((x) => x.Names[0] === `/${ref}`);
        if (!c) return json(404, { message: `No such container: ${ref}` });
        const mode = String(c.HostConfig?.NetworkMode ?? 'bridge');
        if (mode === 'host' || mode === 'none' || mode.startsWith('container:')) {
          return json(403, {
            message:
              'container cannot be connected to multiple networks with one of the networks in private (none) or host mode',
          });
        }
        c.extraNetworks = [...new Set([...(c.extraNetworks ?? []), netObj.Name])];
        return json(200);
      }

      if ((m = p.match(/^\/networks\/([^/]+)\/disconnect$/)) && req.method === 'POST') {
        const netObj = netByIdOrName(decodeURIComponent(m[1]));
        if (!netObj) return json(404, { message: `network ${m[1]} not found` });
        const { Container: ref } = JSON.parse(body || '{}');
        const c = findSafe(ref) ?? containers.find((x) => x.Names[0] === `/${ref}`);
        if (!c) return json(404, { message: `No such container: ${ref}` });
        c.extraNetworks = (c.extraNetworks ?? []).filter((n) => n !== netObj.Name);
        return json(200);
      }

      if (p === '/networks' && req.method === 'GET') {
        const mk = (Id, Name, Driver, extra = {}) => ({
          Id,
          Name,
          Driver,
          Scope: 'local',
          Internal: false,
          Created: '2023-11-15T00:00:00.000000000Z',
          IPAM: {},
          Containers: {},
          Labels: {},
          ...extra,
        });
        const filters = parseFilters();
        const allNets = [
          mk('netbridge', 'bridge', 'bridge', {
            IPAM: { Config: [{ Subnet: '172.17.0.0/16', Gateway: '172.17.0.1' }] },
          }),
          mk('nethost', 'host', 'host'),
          mk('netnone', 'none', 'null'),
          mk('netbr0', 'br0', 'macvlan', {
            IPAM: { Config: [{ Subnet: '192.168.1.0/24', Gateway: '192.168.1.1' }] },
          }),
          ...customNetworks.map((n) => ({ ...n, Containers: {} })),
        ];
        return json(
          200,
          allNets.filter((n) =>
            matchesFilters(filters, {
              names: [n.Name ?? ''],
              id: n.Id ?? '',
              labels: n.Labels ?? {},
            }),
          ),
        );
      }

      if (p === '/networks/create' && req.method === 'POST') {
        const cfg = JSON.parse(body || '{}');
        if (netByIdOrName(cfg.Name)) {
          return json(409, { message: `network with name ${cfg.Name} already exists` });
        }
        const id = `net-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
        customNetworks.push({
          Id: id,
          Name: cfg.Name,
          Driver: cfg.Driver ?? 'bridge',
          Scope: 'local',
          Internal: Boolean(cfg.Internal),
          Created: new Date().toISOString(),
          IPAM: cfg.IPAM ?? {},
          Options: cfg.Options ?? {},
          Labels: cfg.Labels ?? {},
        });
        return json(201, { Id: id, Warning: '' });
      }

      if ((m = p.match(/^\/networks\/([^/]+)$/)) && req.method === 'DELETE') {
        const target = decodeURIComponent(m[1]);
        const idx = customNetworks.findIndex((n) => n.Id === target || n.Name === target);
        if (idx < 0) return json(404, { message: 'No such network' });
        customNetworks.splice(idx, 1);
        return json(204);
      }

      if (p === '/volumes' && req.method === 'GET') {
        const filters = parseFilters();
        return json(200, {
          Volumes: customVolumes.filter((v) =>
            matchesFilters(filters, {
              names: [v.Name ?? ''],
              labels: v.Labels ?? {},
            }),
          ),
          Warnings: null,
        });
      }

      if (p === '/volumes/create' && req.method === 'POST') {
        const cfg = JSON.parse(body || '{}');
        const v = {
          Name: cfg.Name,
          Driver: cfg.Driver ?? 'local',
          Scope: 'local',
          Mountpoint: `/var/lib/docker/volumes/${cfg.Name}/_data`,
          Labels: cfg.Labels ?? {},
          CreatedAt: new Date().toISOString(),
        };
        customVolumes.push(v);
        return json(201, v);
      }

      if (p === '/volumes/prune' && req.method === 'POST') {
        return json(200, { VolumesDeleted: [], SpaceReclaimed: 0 });
      }

      if (p === '/containers/prune' && req.method === 'POST') {
        record('docker', { action: 'containers-prune' });
        return json(200, { ContainersDeleted: ['c3-pruned'], SpaceReclaimed: 1048576 });
      }

      if (p === '/networks/prune' && req.method === 'POST') {
        record('docker', { action: 'networks-prune' });
        return json(200, { NetworksDeleted: [] });
      }

      if (p === '/build/prune' && req.method === 'POST') {
        record('docker', { action: 'build-prune' });
        return json(200, { CachesDeleted: ['cache-1'], SpaceReclaimed: 2097152 });
      }

      if (p === '/info' && req.method === 'GET') {
        return json(200, {
          ServerVersion: '27.4.1',
          ApiVersion: '1.47',
          OperatingSystem: 'Unraid OS 7.0',
          Architecture: 'x86_64',
          Driver: 'overlay2',
          CgroupDriver: 'cgroupfs',
          CgroupVersion: '2',
          Containers: containers.length,
          ContainersRunning: containers.filter((c) => c.State === 'running').length,
          ContainersPaused: containers.filter((c) => c.State === 'paused').length,
          ContainersStopped: containers.filter((c) => c.State !== 'running' && c.State !== 'paused').length,
          Images: 3,
          NCPU: 8,
          MemTotal: 32 * 1024 * 1024 * 1024,
        });
      }

      if (p === '/system/df' && req.method === 'GET') {
        return json(200, {
          Images: [
            { Id: PLEX_OLD_ID, Size: 500_000_000, Containers: 1 },
            { Id: NC_IMG_ID, Size: 900_000_000, Containers: 1 },
            { Id: SON_IMG_ID, Size: 250_000_000, Containers: 0 },
          ],
          Containers: containers.map((c) => ({ Id: c.Id, State: c.State, SizeRw: 4_000_000 })),
          Volumes: customVolumes.map((v, i) => ({
            Name: v.Name,
            UsageData: { Size: 120_000_000, RefCount: i === 0 ? 1 : 0 },
          })),
          BuildCache: [
            { ID: 'bc1', Size: 64_000_000, InUse: false },
            { ID: 'bc2', Size: 32_000_000, InUse: true },
          ],
        });
      }

      if ((m = p.match(/^\/volumes\/([^/]+)$/)) && req.method === 'DELETE') {
        const name = decodeURIComponent(m[1]);
        const idx = customVolumes.findIndex((v) => v.Name === name);
        if (idx < 0) return json(404, { message: 'No such volume' });
        if (
          u.searchParams.get('force') !== '1' &&
          containers.some((c) => (c.Mounts ?? []).some((mt) => mt.Name === name))
        ) {
          return json(409, { message: `volume is in use - [${name}]` });
        }
        customVolumes.splice(idx, 1);
        return json(204);
      }

      if (p === '/events' && req.method === 'GET') {
        const ts = Math.floor(Date.now() / 1000);
        const evs = [
          {
            Type: 'container',
            Action: 'start',
            time: ts - 10,
            Actor: {
              ID: 'c1',
              Attributes: { name: '/plex', image: 'plexinc/pms-docker:latest' },
            },
          },
          {
            Type: 'network',
            Action: 'connect',
            time: ts - 5,
            Actor: { ID: 'netbr0', Attributes: { name: 'br0', container: 'nextcloud' } },
          },
        ];
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(`${evs.map((e) => JSON.stringify(e)).join('\r\n')}\r\n`);
      }

      json(404, { message: `fake docker: unsupported ${req.method} ${p}` });
    });
  });

  const openSockets = new Set();
  const track = (sock) => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  };
  dockerSrv.on('connection', track);
  dockerSrv.on('upgrade', (req, sock, head) => {
    track(sock);
    const u = new URL(req.url, 'http://d');
    const m = u.pathname.replace(/^\/v[\d.]+/, '').match(/^\/exec\/([^/]+)\/start$/);
    if (!m || !execs.has(decodeURIComponent(m[1]))) {
      sock.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    sock.write(
      'HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    );
    sock.write('halo-shell$ ');
    const stripExecStartJson = (chunk) => {
      const s = chunk.toString('utf8');
      if (s.startsWith('{"Detach":')) {
        const end = s.indexOf('}');
        if (end >= 0) return Buffer.from(s.slice(end + 1), 'utf8');
      }
      return chunk;
    };
    let firstChunk = true;
    const onStdin = (chunk) => {
      const buf = firstChunk ? stripExecStartJson(chunk) : chunk;
      firstChunk = false;
      if (!buf.length) return;
      try {
        sock.write(buf);
      } catch {
        // Socket closed
      }
    };
    if (head?.length) onStdin(head);
    sock.on('data', onStdin);
  });

  /* --------------------------------------------------------- emhttpd Socket */
  const emhttpd = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      if (req.url !== '/update' || form.get('csrf_token') !== varIni().csrf_token) {
        res.writeHead(403);
        return res.end('bad csrf');
      }
      const d = disksIni();
      for (const [k, v] of form) {
        if (k === 'cmdSpindown' || k === 'cmdSpinup') {
          record('emcmd', { cmd: k, disk: v });
          if (d[v]) {
            d[v].spundown = k === 'cmdSpindown' ? '1' : '0';
            d[v].color = k === 'cmdSpindown' ? 'green-blink' : 'green-on';
            d[v].temp = k === 'cmdSpindown' ? '*' : '33';
          }
        } else if (
          [
            'cmdStartMover',
            'cmdSpinupAll',
            'cmdSpindownAll',
            'cmdReboot',
            'cmdShutdown',
            'changeDisk',
          ].includes(k)
        ) {
          record('emcmd', { cmd: k, value: v, params: Object.fromEntries(form) });
        }
      }
      writeIni(emhttp('disks.ini'), d);
      res.writeHead(200);
      res.end('ok');
    });
  });

  /* ------------------------------------------------------------ apcupsd NIS */
  const ups = net.createServer((sock) => {
    sock.once('data', () => {
      const lines = [
        'APC      : 001,036,0875',
        'MODEL    : Back-UPS XS 1500G',
        'STATUS   : ONLINE',
        'LOADPCT  : 21.0 Percent',
        'BCHARGE  : 100.0 Percent',
        'TIMELEFT : 38.5 Minutes',
        'NOMPOWER : 865 Watts',
      ];
      const bufs = lines.map((l) => {
        const b = Buffer.from(`${l}\n`);
        const h = Buffer.alloc(2);
        h.writeUInt16BE(b.length);
        return Buffer.concat([h, b]);
      });
      sock.end(Buffer.concat([...bufs, Buffer.from([0, 0])]));
    });
  });

  const features = {
    set nativeUpdate(on) {
      if (on) types.DockerMutations.updateContainer = S('DockerContainer', false, ['id']);
      else delete types.DockerMutations.updateContainer;
    },
    set refreshDigests(on) {
      if (on) types.Mutation.refreshDockerDigests = S('Boolean');
      else delete types.Mutation.refreshDockerDigests;
    },
  };

  return {
    calls,
    containers,
    vms,
    notes,
    images,
    registry,
    engineState,
    features,
    addImage,
    PLEX_OLD_ID,
    async start({ gqlPort, dockerSocket, emhttpdSocket, upsPort }) {
      const listen = (srv, arg) => new Promise((r) => srv.listen(arg, r));
      for (const s of [dockerSocket, emhttpdSocket]) {
        try {
          if (s && !s.startsWith('\\\\') && fs.existsSync(s)) fs.unlinkSync(s);
        } catch {
          // Named pipes cannot be unlinked
        }
      }
      await listen(gql, gqlPort);
      if (dockerSocket) await listen(dockerSrv, dockerSocket);
      if (emhttpdSocket) await listen(emhttpd, emhttpdSocket);
      if (upsPort) await listen(ups, upsPort);
    },
    async stop() {
      for (const sock of openSockets) {
        try {
          sock.destroy();
        } catch {
          // Already closed
        }
      }
      for (const srv of [gql, dockerSrv, emhttpd, ups]) {
        await new Promise((r) => {
          if (!srv.listening) return r();
          srv.closeAllConnections?.();
          srv.close(() => r());
        });
      }
    },
  };
}

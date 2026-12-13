// Docker Engine resources: Images, Networks (bridge/macvlan/ipvlan/overlay), and Volumes
// with a shared 5-second container usage index invalidated immediately on mutations.
import { dockerSocketAvailable, engine, imagePath } from './docker.mjs';
import { HttpError } from './util.mjs';

function requireDockerSocket() {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'These pages need the Docker socket mounted (/var/run/docker.sock)');
  }
}

function toIso(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number') {
    const d = new Date(val * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const str = String(val);
  const d = /^-?\d+(\.\d+)?$/.test(str) ? new Date(Number(str) * 1000) : new Date(str);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function computeUsageIndex() {
  const byImage = new Map();
  const byVolume = new Map();
  const byNetId = new Map();
  const byNetName = new Map();

  let containers = [];
  try {
    containers = await engine('GET', '/containers/json?all=1');
  } catch {
    // Best-effort container reverse index
  }

  for (const c of Array.isArray(containers) ? containers : []) {
    const cname = String((c.Names ?? [])[0] ?? '').replace(/^\//, '') || String(c.Id ?? '').slice(0, 12);
    const iid = String(c.ImageID ?? '').replace(/^sha256:/, '');
    if (iid) {
      if (!byImage.has(iid)) byImage.set(iid, []);
      byImage.get(iid).push(cname);
    }

    for (const m of c.Mounts ?? []) {
      if (m.Type === 'volume' && m.Name) {
        if (!byVolume.has(m.Name)) byVolume.set(m.Name, []);
        byVolume.get(m.Name).push(cname);
      }
    }

    const nets = c.NetworkSettings?.Networks ?? {};
    const entries = Object.entries(nets);
    if (entries.length > 0) {
      for (const [rawNet, ep] of entries) {
        const netName = rawNet === 'default' ? 'bridge' : rawNet;
        const row = {
          id: c.Id,
          name: cname,
          ipv4: ep?.IPAddress || ep?.IPAMConfig?.IPv4Address || '',
          state: c.State ?? '',
        };
        if (ep?.NetworkID) {
          if (!byNetId.has(ep.NetworkID)) byNetId.set(ep.NetworkID, []);
          byNetId.get(ep.NetworkID).push(row);
        }
        if (netName) {
          if (!byNetName.has(netName)) byNetName.set(netName, []);
          byNetName.get(netName).push(row);
        }
      }
    } else {
      const mode = String(c.HostConfig?.NetworkMode ?? '');
      if (mode && !mode.startsWith('container:')) {
        const netName = mode === 'default' ? 'bridge' : mode;
        const row = { id: c.Id, name: cname, ipv4: '', state: c.State ?? '' };
        if (!byNetName.has(netName)) byNetName.set(netName, []);
        byNetName.get(netName).push(row);
      }
    }
  }

  return { byImage, byVolume, byNetId, byNetName };
}

let usageCache = { at: 0, p: null };
export function invalidateUsageIndex() {
  usageCache = { at: 0, p: null };
}

function getUsageIndex() {
  if (!usageCache.p || Date.now() - usageCache.at > 5000) {
    const p = computeUsageIndex();
    p.catch(() => {
      if (usageCache.p === p) usageCache = { at: 0, p: null };
    });
    usageCache = { at: Date.now(), p };
  }
  return usageCache.p;
}

/* ------------------------------------------------------------------ Images */
export async function listImages() {
  requireDockerSocket();
  const [{ byImage }, list] = await Promise.all([getUsageIndex(), engine('GET', '/images/json')]);
  return (Array.isArray(list) ? list : [])
    .map((im) => {
      const fullId = String(im.Id ?? '').replace(/^sha256:/, '');
      return {
        id: fullId.slice(0, 12),
        tags: im.RepoTags ?? [],
        size: im.Size ?? 0,
        created: toIso(im.Created),
        usedBy: byImage.get(fullId) ?? [],
      };
    })
    .sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')));
}

export async function deleteImage(id, force = false) {
  requireDockerSocket();
  try {
    await engine('DELETE', `/images/${imagePath(id)}${force ? '?force=1' : ''}`);
  } catch (err) {
    if (err.status === 409 || /conflict|using|in use/i.test(err.message ?? '')) {
      throw new HttpError(409, 'The image is used by a container — remove it first, or force the delete.');
    }
    throw err;
  }
  invalidateUsageIndex();
  return { ok: true };
}

export async function imageHistory(id) {
  requireDockerSocket();
  const hist = await engine('GET', `/images/${imagePath(id)}/history`);
  return (Array.isArray(hist) ? hist : []).map((layer) => ({
    id: String(layer.Id ?? '').replace(/^sha256:/, '').slice(0, 12),
    created: layer.Created,
    author: layer.Author ?? '',
    size: layer.Size ?? 0,
    comment: layer.Comment ?? '',
    tags: layer.Tags ?? [],
  }));
}

export async function pruneImages() {
  requireDockerSocket();
  const before = await engine('GET', '/images/json').catch(() => []);
  // Docker's /images/prune defaults to dangling=true only; pass dangling=false to prune all unused images.
  const filters = encodeURIComponent(JSON.stringify({ dangling: ['false'] }));
  const res = await engine('POST', `/images/prune?filters=${filters}`, undefined, { timeout: 120_000 });
  invalidateUsageIndex();
  const entries = Array.isArray(res?.ImagesDeleted) ? res.ImagesDeleted : [];
  let deleted = 0;
  if (Array.isArray(before) && before.length > 0 && entries.length > 0) {
    const after = await engine('GET', '/images/json').catch(() => null);
    if (Array.isArray(after)) {
      const afterIds = new Set(after.map((im) => im.Id));
      deleted = before.filter((im) => !afterIds.has(im.Id)).length;
    }
  }
  if (deleted === 0 && entries.length > 0) {
    deleted = entries.filter((e) => e?.Untagged).length || entries.length;
  }
  return {
    deleted,
    reclaimed: res?.SpaceReclaimed ?? 0,
  };
}

/* ---------------------------------------------------------------- Networks */
const ALLOWED_NET_DRIVERS = new Set(['bridge', 'macvlan', 'ipvlan', 'overlay']);

export async function listNetworks() {
  requireDockerSocket();
  const [list, { byNetId, byNetName }] = await Promise.all([engine('GET', '/networks'), getUsageIndex()]);
  return (Array.isArray(list) ? list : [])
    .map((net) => {
      const merged = new Map();
      const upsert = (row) => {
        if (!row?.name) return;
        const prev = merged.get(row.name);
        merged.set(row.name, {
          id: row.id || prev?.id,
          name: row.name,
          ipv4: row.ipv4 || prev?.ipv4 || '',
          state: row.state || prev?.state || '',
        });
      };

      for (const [cid, c] of Object.entries(net.Containers ?? {})) {
        upsert({
          id: cid,
          name: String(c?.Name ?? '').replace(/^\//, ''),
          ipv4: String(c?.IPv4Address ?? '').replace(/\/\d+$/, ''),
        });
      }
      for (const c of byNetId.get(net.Id) ?? []) upsert(c);
      for (const c of byNetName.get(net.Name) ?? []) upsert(c);

      return {
        id: net.Id,
        name: net.Name,
        driver: net.Driver,
        scope: net.Scope ?? 'local',
        internal: Boolean(net.Internal),
        created: toIso(net.Created),
        subnet: net.IPAM?.Config?.[0]?.Subnet,
        gateway: net.IPAM?.Config?.[0]?.Gateway,
        labels: net.Labels ?? {},
        containers: [...merged.values()].sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function createNetwork(input = {}) {
  requireDockerSocket();
  const name = String(input.name ?? '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name)) {
    throw new HttpError(
      400,
      'Network name must start with a letter or number and use only letters, numbers, dots, dashes or underscores',
    );
  }
  const driver = ALLOWED_NET_DRIVERS.has(input.driver) ? input.driver : 'bridge';
  const body = { Name: name, Driver: driver };
  if (input.internal) body.Internal = true;
  if (input.parent && (driver === 'macvlan' || driver === 'ipvlan')) {
    const parent = String(input.parent).trim();
    if (/^[a-zA-Z0-9_.:-]{1,32}$/.test(parent)) body.Options = { parent };
  }
  if (input.subnet) {
    const subnet = String(input.subnet).trim();
    if (!/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(subnet)) {
      throw new HttpError(400, 'Subnet must be CIDR, e.g. 172.28.0.0/16');
    }
    const gateway = input.gateway ? String(input.gateway).trim() : '';
    if (gateway && !/^(\d{1,3}\.){3}\d{1,3}$/.test(gateway)) {
      throw new HttpError(400, 'Gateway must be an IPv4 address, e.g. 172.28.0.1');
    }
    body.IPAM = { Config: [{ Subnet: subnet, ...(gateway ? { Gateway: gateway } : {}) }] };
  }
  const created = await engine('POST', '/networks/create', body);
  invalidateUsageIndex();
  return { id: created?.Id ?? null };
}

function safeResourceId(raw, label = 'Resource ID') {
  const s = String(raw ?? '').trim();
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0') || s.length > 200) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return s;
}

export async function removeNetwork(id) {
  requireDockerSocket();
  const nid = safeResourceId(id, 'network ID');
  try {
    await engine('DELETE', `/networks/${encodeURIComponent(nid)}`);
  } catch (err) {
    if (err.status === 400 || err.status === 409) {
      throw new HttpError(409, 'That network is still in use by a container — disconnect it first.');
    }
    throw err;
  }
  invalidateUsageIndex();
  return { ok: true };
}

export async function connectNetwork(id, containerId) {
  requireDockerSocket();
  const nid = safeResourceId(id, 'network ID');
  const cid = String(containerId ?? '').trim();
  if (!cid) throw new HttpError(400, 'A container is required');
  await engine('POST', `/networks/${encodeURIComponent(nid)}/connect`, { Container: cid });
  invalidateUsageIndex();
  return { ok: true };
}

export async function disconnectNetwork(id, containerId) {
  requireDockerSocket();
  const nid = safeResourceId(id, 'network ID');
  const cid = String(containerId ?? '').trim();
  if (!cid) throw new HttpError(400, 'A container is required');
  await engine('POST', `/networks/${encodeURIComponent(nid)}/disconnect`, { Container: cid, Force: true });
  invalidateUsageIndex();
  return { ok: true };
}

/* ----------------------------------------------------------------- Volumes */
export async function listVolumes() {
  requireDockerSocket();
  const [{ byVolume }, list] = await Promise.all([getUsageIndex(), engine('GET', '/volumes')]);
  return (list?.Volumes ?? [])
    .map((v) => ({
      name: v.Name,
      driver: v.Driver ?? 'local',
      scope: v.Scope ?? 'local',
      mountpoint: v.Mountpoint ?? '',
      labels: v.Labels ?? {},
      created: toIso(v.CreatedAt),
      usedBy: byVolume.get(v.Name) ?? [],
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function createVolume(input = {}) {
  requireDockerSocket();
  const name = String(input.name ?? '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
    throw new HttpError(
      400,
      'Volume name must start with a letter or number and use only letters, numbers, dots, dashes or underscores',
    );
  }
  const created = await engine('POST', '/volumes/create', {
    Name: name,
    Driver: String(input.driver ?? 'local'),
  });
  invalidateUsageIndex();
  return { name: created?.Name ?? name };
}

export async function removeVolume(name, force = false) {
  requireDockerSocket();
  const vname = safeResourceId(name, 'volume name');
  try {
    await engine('DELETE', `/volumes/${encodeURIComponent(vname)}${force ? '?force=1' : ''}`);
  } catch (err) {
    if (err.status === 409) {
      throw new HttpError(
        409,
        'That volume is still in use — stop the container using it first, or force the delete.',
      );
    }
    throw err;
  }
  invalidateUsageIndex();
  return { ok: true };
}

export async function pruneVolumes() {
  requireDockerSocket();
  // Docker API >= 1.42 only prunes anonymous volumes unless filters={"all":["true"]} is supplied.
  const filters = encodeURIComponent(JSON.stringify({ all: ['true'] }));
  let res;
  try {
    res = await engine('POST', `/volumes/prune?filters=${filters}`, undefined, { timeout: 120_000 });
  } catch (err) {
    if (err.status === 400 || /invalid filter/i.test(err.message ?? '')) {
      res = await engine('POST', '/volumes/prune', undefined, { timeout: 120_000 });
    } else {
      throw err;
    }
  }
  invalidateUsageIndex();
  return {
    deleted: res?.VolumesDeleted?.length ?? 0,
    reclaimed: res?.SpaceReclaimed ?? 0,
  };
}

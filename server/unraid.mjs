// Self-healing GraphQL client for Unraid 7.2+ and Unraid Connect API.
// Automatically prunes unsupported fields/arguments across Unraid versions and caches healed shapes.
import http from 'node:http';
import https from 'node:https';
import { config } from './config.mjs';
import { HttpError } from './util.mjs';

export const gqlStatus = {
  configured: Boolean(config.unraidUrl && config.unraidApiKey),
  ok: null,
  lastError: null,
  lastOkAt: null,
  pruned: {},
};

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30_000 });
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 4,
  keepAliveMsecs: 30_000,
  rejectUnauthorized: config.unraidTlsVerify,
});

function postGraphql(url, body, redirects = 3, timeout = 15_000, sendKey = true) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      'content-length': Buffer.byteLength(body),
    };
    if (sendKey && config.unraidApiKey) {
      headers['x-api-key'] = config.unraidApiKey;
    }

    const req = transport.request(
      target,
      {
        method: 'POST',
        agent: isHttps ? httpsAgent : httpAgent,
        headers,
        rejectUnauthorized: config.unraidTlsVerify,
        timeout,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 32 * 1024 * 1024) {
            req.destroy(new Error('Unraid API response exceeded 32 MiB'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
            let next;
            try {
              next = new URL(res.headers.location, url);
            } catch {
              return reject(new Error('Invalid redirect URL from Unraid API'));
            }
            if (next.protocol !== 'http:' && next.protocol !== 'https:') {
              return reject(new Error('Unsupported redirect protocol from Unraid API'));
            }
            if (isHttps && next.protocol === 'http:') {
              return reject(new Error('Refusing HTTPS-to-HTTP downgrade redirect from Unraid API'));
            }
            // Never forward the API key across origins (prevents credential leak on external or port-changing redirect).
            const keepKey = sendKey && next.origin === target.origin;
            return resolve(postGraphql(next.toString(), body, redirects - 1, timeout, keepKey));
          }
          resolve({ status: res.statusCode ?? 502, text });
        });
      },
    );

    req.on('timeout', () => req.destroy(new Error('Unraid API timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

async function rawRequest(queryStr, variables, { timeout = 15_000 } = {}) {
  gqlStatus.configured = Boolean(config.unraidUrl && config.unraidApiKey);
  if (!gqlStatus.configured) {
    throw new HttpError(503, 'unRAID API not configured (set UNRAID_URL and UNRAID_API_KEY)');
  }
  let res;
  try {
    res = await postGraphql(`${config.unraidUrl}/graphql`, JSON.stringify({ query: queryStr, variables }), 3, timeout);
  } catch (err) {
    gqlStatus.ok = false;
    gqlStatus.lastError = `Cannot reach ${config.unraidUrl}: ${err.message}`;
    throw new HttpError(502, gqlStatus.lastError);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    // Handled below
  }

  if (res.status === 401 || res.status === 403) {
    gqlStatus.ok = false;
    gqlStatus.lastError = `API key rejected (${res.status}). Check UNRAID_API_KEY and its roles.`;
    throw new HttpError(502, gqlStatus.lastError);
  }
  if (!parsed || typeof parsed !== 'object') {
    gqlStatus.ok = false;
    gqlStatus.lastError = `unRAID API responded ${res.status} with non-JSON body: ${res.text.slice(0, 160)}`;
    throw new HttpError(502, gqlStatus.lastError);
  }
  return {
    status: res.status,
    data: parsed.data ?? null,
    errors: Array.isArray(parsed.errors) ? parsed.errors : [],
  };
}

function fieldNameOf(key) {
  const head = key.split('(')[0];
  return (head.includes(':') ? head.split(':')[1] : head).trim();
}

function renderWithSpans(tree, offset, path = [], spans = []) {
  let out = '';
  for (const [key, val] of Object.entries(tree)) {
    if (out) out += ' ';
    const head = key.split('(')[0];
    const colonOffset = head.includes(':')
      ? head.indexOf(':') + 1 + (head.split(':')[1].length - head.split(':')[1].trimStart().length)
      : 0;
    const pos = offset + out.length;
    spans.push({ pos, namePos: pos + colonOffset, path: [...path, key] });
    if (val === 1) {
      out += key;
    } else {
      out += `${key} { `;
      const inner = renderWithSpans(val, offset + out.length, [...path, key], spans).text;
      out += `${inner} }`;
    }
  }
  return { text: out, spans };
}

function nodeAtParent(tree, path) {
  let cur = tree;
  for (const segment of path.slice(0, -1)) {
    cur = cur?.[segment];
    if (!cur || cur === 1) return null;
  }
  return cur;
}

function deleteAtPath(tree, path) {
  const parent = nodeAtParent(tree, path);
  const leaf = path.at(-1);
  if (!parent || leaf === undefined || !(leaf in parent)) return false;
  delete parent[leaf];
  for (let i = path.length - 1; i > 0; i--) {
    const ancestor = nodeAtParent(tree, path.slice(0, i));
    const key = path[i - 1];
    if (ancestor && ancestor[key] !== 1 && Object.keys(ancestor[key]).length === 0) {
      delete ancestor[key];
    }
  }
  return true;
}

function pruneByName(tree, field) {
  let changed = false;
  for (const key of Object.keys(tree)) {
    if (fieldNameOf(key) === field) {
      delete tree[key];
      changed = true;
      continue;
    }
    if (tree[key] !== 1) {
      changed = pruneByName(tree[key], field) || changed;
      if (Object.keys(tree[key]).length === 0) {
        delete tree[key];
        changed = true;
      }
    }
  }
  return changed;
}

function stripArgsByName(tree, field) {
  let changed = false;
  for (const key of Object.keys(tree)) {
    if (fieldNameOf(key) === field && key.includes('(')) {
      tree[key.split('(')[0].trim()] = tree[key];
      delete tree[key];
      changed = true;
    } else if (tree[key] !== 1) {
      changed = stripArgsByName(tree[key], field) || changed;
    }
  }
  return changed;
}

function leafifyByName(tree, field) {
  let changed = false;
  for (const key of Object.keys(tree)) {
    if (fieldNameOf(key) === field && tree[key] !== 1) {
      tree[key] = 1;
      changed = true;
    } else if (tree[key] !== 1) {
      changed = leafifyByName(tree[key], field) || changed;
    }
  }
  return changed;
}

const cloneTree = (t) => structuredClone(t);
const healedShapes = new Map();
const isValidationErr = (e) =>
  /Cannot query field|must have a selection|must not have a selection|Unknown argument/i.test(String(e?.message ?? ''));

export async function query(name, tree, variables) {
  const cacheKey = `${name}:${JSON.stringify(tree)}`;
  const shape = cloneTree(healedShapes.get(cacheKey) ?? tree);

  for (let attempt = 0; attempt < 12; attempt++) {
    if (Object.keys(shape).length === 0) {
      throw new HttpError(502, `The unRAID API on this server has none of the fields Halo needs for "${name}"`);
    }
    const prefix = `query Halo_${name} { `;
    const { text, spans } = renderWithSpans(shape, prefix.length);
    const res = await rawRequest(`${prefix}${text} }`, variables);
    const validationErrors = res.errors.filter(isValidationErr);

    if (validationErrors.length > 0 && !res.data) {
      let mutated = false;
      for (const err of validationErrors) {
        const msg = String(err.message ?? '');
        const col = err.locations?.[0]?.line === 1 ? err.locations[0].column - 1 : null;
        const exactSpan = col === null ? null : spans.find((sp) => sp.pos === col || sp.namePos === col);
        const enclosingSpan = col === null ? null : [...spans].reverse().find((sp) => sp.pos <= col);
        let match;

        if (
          (match = msg.match(/Cannot query field "(\w+)"/)) ||
          (match = msg.match(/Field "(\w+)" of type "[^"]+" must have a selection/))
        ) {
          mutated = (exactSpan ? deleteAtPath(shape, exactSpan.path) : pruneByName(shape, match[1])) || mutated;
        } else if ((match = msg.match(/Field "(\w+)" must not have a selection/))) {
          if (exactSpan) {
            const parent = nodeAtParent(shape, exactSpan.path);
            const key = exactSpan.path.at(-1);
            if (parent && key && key in parent) {
              parent[key] = 1;
              mutated = true;
            }
          } else {
            mutated = leafifyByName(shape, match[1]) || mutated;
          }
        } else if ((match = msg.match(/Unknown argument "\w+" on field "(?:\w+\.)?(\w+)"/))) {
          const argSpan = enclosingSpan && enclosingSpan.path.at(-1)?.includes('(') ? enclosingSpan : null;
          if (argSpan) {
            const parent = nodeAtParent(shape, argSpan.path);
            const key = argSpan.path.at(-1);
            if (parent && key && key in parent) {
              parent[key.split('(')[0].trim()] = parent[key];
              delete parent[key];
              mutated = true;
            }
          } else {
            mutated = stripArgsByName(shape, match[1]) || mutated;
          }
        }

        if (match) {
          (gqlStatus.pruned[name] ??= new Set()).add(match[1]);
        }
      }
      if (!mutated) break;
      continue;
    }

    if (res.status >= 400 && !res.data) {
      gqlStatus.ok = false;
      gqlStatus.lastError = `unRAID API ${res.status}: ${res.errors.map((e) => e.message).join('; ') || 'unknown error'}`;
      throw new HttpError(502, gqlStatus.lastError);
    }

    gqlStatus.ok = true;
    gqlStatus.lastOkAt = new Date().toISOString();
    if (res.errors.length > 0) {
      gqlStatus.lastError = `Partial data for ${name}: ${res.errors.map((e) => e.message).join('; ').slice(0, 300)}`;
    }
    healedShapes.set(cacheKey, cloneTree(shape));
    return res.data ?? {};
  }

  gqlStatus.ok = false;
  gqlStatus.lastError = `Could not build a valid "${name}" query for this unRAID version`;
  throw new HttpError(502, gqlStatus.lastError);
}

export async function mutate(mutation, variables, opts) {
  const res = await rawRequest(mutation, variables, opts);
  if (res.errors.length > 0) {
    throw new HttpError(502, res.errors.map((e) => e.message).join('; '));
  }
  if (res.status >= 400 && !res.data) {
    throw new HttpError(502, `unRAID API ${res.status}: mutation failed`);
  }
  gqlStatus.ok = true;
  gqlStatus.lastOkAt = new Date().toISOString();
  return res.data;
}

export const isSchemaError = (err) =>
  /Cannot query field|Unknown argument|Unknown type|is not defined|must have a selection|must not have a selection|Expected type/i.test(
    String(err?.message ?? err),
  );

export async function mutateFirst(variants, variables, opts) {
  let lastErr;
  for (const variant of variants) {
    try {
      return await mutate(variant, variables, opts);
    } catch (err) {
      lastErr = err;
      if (!isSchemaError(err)) throw err;
    }
  }
  throw lastErr;
}

export function gqlDiagnostics() {
  return {
    ...gqlStatus,
    pruned: Object.fromEntries(Object.entries(gqlStatus.pruned).map(([k, v]) => [k, [...v]])),
  };
}

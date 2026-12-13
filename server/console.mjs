// Interactive container TTY console (`docker exec`) bridged over WebSocket via server/ws.mjs.
import http from 'node:http';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { dockerSocketAvailable, engine, imagePath, safeContainerId } from './docker.mjs';
import { HttpError, log } from './util.mjs';
import * as auth from './auth.mjs';
import { bridgeWsStream, verifyWsOrigin, writeWsAccept } from './ws.mjs';

const tickets = new Map(); // ticket -> { execId, at }
const TICKET_TTL_MS = 2 * 60_000;

// POSIX-safe shell picker: checks for bash before calling exec so Alpine/BusyBox images never exit 127.
const SHELL_FALLBACK = 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi';

async function resolveDefaultShell(containerId) {
  try {
    const info = await engine('GET', `/containers/${encodeURIComponent(containerId)}/json`);
    const img = await engine('GET', `/images/${imagePath(info.Config?.Image ?? '')}/json`);
    const shell = img.Config?.Shell;
    if (Array.isArray(shell) && shell.length > 0) {
      if (shell[shell.length - 1] === '-c') return [shell[0], '-c', SHELL_FALLBACK];
      return shell;
    }
  } catch {
    // Fall back to POSIX sh
  }
  return ['sh', '-c', SHELL_FALLBACK];
}

export async function createExec(containerId, cmd, sessionKey = null) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'The console needs the Docker socket mounted (/var/run/docker.sock)');
  }
  const cid = safeContainerId(containerId);
  const command = Array.isArray(cmd) && cmd.length > 0 ? cmd.map(String) : await resolveDefaultShell(cid);
  const exec = await engine('POST', `/containers/${encodeURIComponent(cid)}/exec`, {
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    Cmd: command,
  });

  const ticket = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  for (const [k, v] of tickets) {
    if (now - v.at > TICKET_TTL_MS) tickets.delete(k);
  }
  if (tickets.size >= 100) {
    const oldest = tickets.keys().next().value;
    if (oldest) tickets.delete(oldest);
  }
  tickets.set(ticket, { execId: exec.Id, at: now, sessionKey });
  return { execId: exec.Id, ticket };
}

export async function resizeExec(execId, cols, rows) {
  const safeId = safeContainerId(execId);
  const w = Math.min(500, Math.max(1, cols | 0));
  const h = Math.min(300, Math.max(1, rows | 0));
  await engine('POST', `/exec/${encodeURIComponent(safeId)}/resize?w=${w}&h=${h}`, {});
}

export function handleUpgrade(req, socket, head) {
  socket.on('error', () => {});
  let url;
  try {
    url = new URL(req.url, 'http://halo');
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/api/docker/exec') {
    socket.destroy();
    return;
  }

  const wsKey = req.headers['sec-websocket-key'];
  if (!wsKey || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  if (!verifyWsOrigin(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  const ticket = url.searchParams.get('ticket') ?? '';
  const entry = tickets.get(ticket);
  tickets.delete(ticket);
  if (!entry || Date.now() - entry.at > TICKET_TTL_MS) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  const session = auth.sessionFrom(req);
  if (!session || session.mustEnrol) {
    socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  if (auth.rank(session.role) < auth.rank('admin')) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  if (entry.sessionKey && entry.sessionKey !== session.key) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
    return;
  }

  const payload = JSON.stringify({ Detach: false, Tty: true });
  const preq = http.request(
    {
      socketPath: config.dockerSocket,
      path: `/exec/${encodeURIComponent(entry.execId)}/start`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        connection: 'Upgrade',
        upgrade: 'tcp',
      },
    },
    (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        if (total < 4096) {
          chunks.push(c);
          total += c.length;
        }
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').slice(0, 200);
        try {
          socket.end(
            `HTTP/1.1 ${res.statusCode ?? 502} Console refused\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
        } catch {
          socket.destroy();
        }
      });
    },
  );

  const onEarlyClose = () => {
    try {
      preq.destroy();
    } catch {
      // Ignore
    }
  };
  socket.once('close', onEarlyClose);

  preq.on('upgrade', (_res, dockerSock, dockerHead) => {
    socket.off('close', onEarlyClose);
    if (socket.destroyed) {
      try {
        dockerSock.destroy();
      } catch {
        // Ignore
      }
      return;
    }
    writeWsAccept(socket, wsKey);
    if (dockerHead?.length) dockerSock.unshift(dockerHead);
    bridgeWsStream(socket, dockerSock, { initial: head });
  });
  preq.on('error', (err) => {
    log('console:', err.message);
    try {
      socket.destroy();
    } catch {
      // Socket already closed
    }
  });
  preq.end(payload);
}

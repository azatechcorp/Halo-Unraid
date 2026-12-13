// Hardened RFC 6455 WebSocket upgrade & stream bridge:
// - Strict Origin validation against CSWSH
// - Enforces client MASK bit, RSV=0, 16 MiB payload limit, 125-byte control frame limit
// - Bidirectional backpressure (pause/resume on drain) so high-throughput terminal streams never OOM Node
import crypto from 'node:crypto';
import { effectiveHost } from './util.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export function verifyWsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser CLI/test clients do not send Origin
  let parsed;
  try {
    parsed = new URL(String(origin));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = effectiveHost(req);
  if (!host) return false;
  return parsed.host.toLowerCase() === host;
}

export function writeWsAccept(socket, wsKey) {
  const accept = crypto
    .createHash('sha1')
    .update(String(wsKey).trim() + WS_GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
}

export function encodeWsFrame(payload, opcode = 2) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

export function parseWsFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const rsv = (b0 >> 4) & 0x07;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  if (rsv !== 0 || !masked) {
    return { protocolError: true };
  }
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    if (big > BigInt(MAX_FRAME_BYTES)) return { protocolError: true, tooBig: true };
    len = Number(big);
    offset = 10;
  }
  // Control frames (Close=8, Ping=9, Pong=10) cannot exceed 125 bytes or be fragmented
  if (opcode >= 8 && (len > 125 || (b0 & 0x80) === 0)) {
    return { protocolError: true };
  }
  if (len > MAX_FRAME_BYTES) return { protocolError: true, tooBig: true };
  if (buf.length < offset + 4 + len) return null;

  const mask = buf.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    payload[i] = buf[offset + i] ^ mask[i & 3];
  }
  return { opcode, payload, consumed: offset + len };
}

export function bridgeWsStream(
  wsSocket,
  targetStream,
  { initial = null, preBuffer = null, onClose = null, pingIntervalMs = 30_000 } = {},
) {
  let rxChunks = [];
  let rxBytes = 0;
  let closed = false;
  let alive = true;
  let pingTimer = null;

  const teardown = () => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    pingTimer = null;
    rxChunks = [];
    rxBytes = 0;
    try {
      wsSocket.destroy();
    } catch {
      /* ignore */
    }
    try {
      targetStream.end?.();
      targetStream.destroy?.();
    } catch {
      /* ignore */
    }
    onClose?.();
  };

  if (wsSocket.destroyed || targetStream.destroyed) {
    teardown();
    return;
  }

  wsSocket.setNoDelay?.(true);
  wsSocket.setKeepAlive?.(true, 30_000);
  wsSocket.on('error', teardown);
  wsSocket.on('close', teardown);
  wsSocket.on('end', teardown);

  targetStream.on('error', teardown);
  targetStream.on('close', teardown);
  targetStream.on('end', teardown);

  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      if (closed) return;
      if (!alive) {
        teardown();
        return;
      }
      alive = false;
      try {
        wsSocket.write(encodeWsFrame(Buffer.alloc(0), 9));
      } catch {
        teardown();
      }
    }, pingIntervalMs);
    pingTimer.unref?.();
  }

  // Flush any chunks buffered before WebSocket upgrade completed
  if (Array.isArray(preBuffer)) {
    for (const buffered of preBuffer) {
      if (buffered?.length && !closed) {
        wsSocket.write(encodeWsFrame(buffered, 2));
      }
    }
  }

  // Backpressure: targetStream -> wsSocket
  targetStream.on('data', (chunk) => {
    if (closed) return;
    const ok = wsSocket.write(encodeWsFrame(chunk, 2));
    if (!ok) targetStream.pause?.();
  });
  wsSocket.on('drain', () => {
    if (!closed) targetStream.resume?.();
  });

  // Backpressure: wsSocket -> targetStream
  targetStream.on('drain', () => {
    if (!closed) wsSocket.resume?.();
  });

  const processIncoming = (chunk) => {
    if (closed || !chunk?.length) return;
    alive = true;
    rxChunks.push(chunk);
    rxBytes += chunk.length;
    if (rxBytes > MAX_FRAME_BYTES + 16) {
      try {
        wsSocket.end(encodeWsFrame(Buffer.from([0x03, 0xf1]), 8)); // 1009 Message Too Big
      } catch {
        /* ignore */
      }
      teardown();
      return;
    }
    let buf = rxChunks.length === 1 ? rxChunks[0] : Buffer.concat(rxChunks, rxBytes);
    let pauseSocket = false;

    while (buf.length >= 2) {
      const frame = parseWsFrame(buf);
      if (!frame) break;
      if (frame.protocolError) {
        const code = frame.tooBig ? [0x03, 0xf1] : [0x03, 0xea]; // 1009 or 1002
        try {
          wsSocket.end(encodeWsFrame(Buffer.from(code), 8));
        } catch {
          /* ignore */
        }
        teardown();
        return;
      }
      buf = buf.subarray(frame.consumed);
      if (frame.opcode === 8) {
        try {
          wsSocket.end(encodeWsFrame(Buffer.alloc(0), 8));
        } catch {
          /* ignore */
        }
        teardown();
        return;
      }
      if (frame.opcode === 9) {
        wsSocket.write(encodeWsFrame(frame.payload, 10));
      } else if (frame.opcode === 10) {
        alive = true;
      } else if (frame.opcode === 0 || frame.opcode === 1 || frame.opcode === 2) {
        if (frame.payload.length > 0) {
          const ok = targetStream.write(frame.payload);
          if (!ok) pauseSocket = true;
        }
      }
    }

    rxChunks = buf.length ? [buf] : [];
    rxBytes = buf.length;
    if (pauseSocket) wsSocket.pause?.();
  };

  wsSocket.on('data', processIncoming);
  if (initial?.length) processIncoming(initial);
}

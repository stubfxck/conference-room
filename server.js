import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { createServer as createTcp } from 'node:net';
import { createSocket } from 'node:dgram';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, gzipSync, constants as zc } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { createRelay } from './relay.js';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
};

const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' https://huggingface.co https://*.huggingface.co https://*.hf.co",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

const HEADERS = {
  'Content-Security-Policy': CSP,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self)',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

function loadStatic(root) {
  const files = new Map();
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      const ext = extname(name);
      const raw = readFileSync(path);
      const compressible = ['.html', '.js', '.mjs', '.css', '.svg'].includes(ext);
      files.set('/' + relative(root, path).split(sep).join('/'), {
        type: TYPES[ext] || 'application/octet-stream',
        etag: `"${createHash('sha1').update(raw).digest('base64url')}"`,
        raw,
        br: compressible ? brotliCompressSync(raw, { params: { [zc.BROTLI_PARAM_QUALITY]: 9 } }) : null,
        gzip: compressible ? gzipSync(raw) : null,
      });
    }
  };
  walk(root);
  return files;
}

const sha256 = (s) => createHash('sha256').update(s).digest();
const same = (hashA, value) => timingSafeEqual(hashA, sha256(value));
const isToken = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(s);

export const DEFAULT_SETTINGS = Object.freeze({
  chat: true, screen: true, record: false, transcribe: false,
  engine: 'local', model: 'base', lang: 'ru', share: false, locked: false, max: 8,
});

export function cleanSettings(input, base = DEFAULT_SETTINGS) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  for (const k of ['chat', 'screen', 'record', 'transcribe', 'share', 'locked']) {
    if (typeof input[k] === 'boolean') out[k] = input[k];
  }
  if (['local', 'browser'].includes(input.engine)) out.engine = input.engine;
  if (['base', 'small'].includes(input.model)) out.model = input.model;
  if (['ru', 'en'].includes(input.lang)) out.lang = input.lang;
  if (Number.isInteger(input.max)) out.max = Math.min(12, Math.max(2, input.max));
  return out;
}

function connectivity(env, relay) {
  const external = env.TURN_URL && env.TURN_SECRET;
  const hide = env.HIDE_IP !== '0' && Boolean(external || relay);
  const ice = [];
  const stun = env.STUN_URL ?? 'stun:stun.l.google.com:19302';
  if (!hide && stun) ice.push({ urls: stun.split(',') });
  if (external) {
    const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:room`;
    const credential = createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
    ice.push({ urls: env.TURN_URL.split(','), username, credential });
    return { ice, hide };
  }
  return { ice, hide, relay: relay ? { host: env.RELAY_HOST || null, ...relay.credentials() } : null };
}

export function createApp({ env = process.env, emptyTtlMs = 10 * 60_000, maxRooms = 500, maxPerIp = 24 } = {}) {
  const files = loadStatic(PUBLIC);
  const rooms = new Map();
  const perIp = new Map();
  const relay = env.RELAY === 'off' || (env.TURN_URL && env.TURN_SECRET) ? null : createRelay();

  function handle(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, HEADERS); return res.end(); }
    let path = req.url.split('?')[0];
    if (path === '/') path = '/index.html';
    const file = files.get(path);
    if (!file) { res.writeHead(404, HEADERS); return res.end('Не найдено'); }
    const headers = {
      ...HEADERS, 'Content-Type': file.type, ETag: file.etag, Vary: 'Accept-Encoding',
      'Cache-Control': /\.(woff2|wasm)$/.test(path) ? 'public, max-age=604800' : 'no-cache',
    };
    if (req.headers['if-none-match'] === file.etag) { res.writeHead(304, headers); return res.end(); }
    const accept = req.headers['accept-encoding'] || '';
    let body = file.raw;
    if (file.br && /\bbr\b/.test(accept)) { body = file.br; headers['Content-Encoding'] = 'br'; }
    else if (file.gzip && /\bgzip\b/.test(accept)) { body = file.gzip; headers['Content-Encoding'] = 'gzip'; }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const tls = env.TLS_CERT && env.TLS_KEY;
  const web = tls
    ? createHttps({ cert: readFileSync(env.TLS_CERT), key: readFileSync(env.TLS_KEY) }, handle)
    : createHttp(handle);

  const sockets = new Set();
  const server = createTcp((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const idle = setTimeout(() => socket.destroy(), 10_000);
    socket.once('data', (first) => {
      clearTimeout(idle);
      socket.pause();
      socket.unshift(first);
      if (first[0] === 0 && relay) relay.accept(socket);
      else web.emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
    socket.on('close', () => clearTimeout(idle));
  });

  let udp = null;
  server.on('listening', () => {
    web.emit('listening');
    if (!relay) return;
    const { address, port, family } = server.address();
    udp = createSocket(family === 'IPv6' ? 'udp6' : 'udp4');
    udp.on('message', (data, remote) => relay.datagram(data, remote, udp));
    udp.on('error', (err) => console.warn(`UDP-ретрансляция недоступна: ${err.code}`));
    udp.bind(port, address);
  });

  const wss = new WebSocketServer({
    server: web, path: '/ws', maxPayload: 128 * 1024, perMessageDeflate: false,
    verifyClient: ({ origin, req }) => {
      if (!origin) return true;
      try { return new URL(origin).host === req.headers.host; } catch { return false; }
    },
  });

  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const broadcast = (room, msg, except) => {
    for (const [id, ws] of room.peers) if (id !== except) send(ws, msg);
  };
  const fail = (ws, code) => { send(ws, { t: 'error', code }); ws.close(1008, code); };

  function join_(ws, msg) {
    const { room: roomId, auth, hostToken } = msg;
    if (!isToken(roomId) || !isToken(auth)) return fail(ws, 'bad-request');
    let room = rooms.get(roomId);
    if (!room) {
      if (!msg.create || !isToken(hostToken)) return fail(ws, 'no-room');
      if (rooms.size >= maxRooms) return fail(ws, 'server-full');
      room = {
        auth: sha256(auth), host: sha256(hostToken),
        settings: cleanSettings(msg.create), peers: new Map(), timer: null,
      };
      rooms.set(roomId, room);
    }
    if (!same(room.auth, auth)) return fail(ws, 'bad-key');
    const host = isToken(hostToken) && same(room.host, hostToken);
    if (!host && room.settings.locked) return fail(ws, 'locked');
    if (!host && room.peers.size >= room.settings.max) return fail(ws, 'full');

    clearTimeout(room.timer);
    const id = randomBytes(9).toString('base64url');
    const peers = [...room.peers].map(([pid, p]) => ({ id: pid, host: p.isHost }));
    Object.assign(ws, { peerId: id, roomId, isHost: host });
    room.peers.set(id, ws);
    send(ws, { t: 'joined', id, host, peers, settings: room.settings, ...connectivity(env, relay) });
    broadcast(room, { t: 'peer-join', id, host }, id);
  }

  function onMessage(ws, msg) {
    if (!ws.roomId) return msg.t === 'join' ? join_(ws, msg) : fail(ws, 'bad-request');
    const room = rooms.get(ws.roomId);
    if (!room) return;
    if (msg.t === 'relay' && typeof msg.data === 'string') {
      const out = { t: 'relay', from: ws.peerId, to: msg.to ?? null, data: msg.data };
      if (msg.to == null) return broadcast(room, out, ws.peerId);
      const target = room.peers.get(msg.to);
      if (target) send(target, out);
      return;
    }
    if (!ws.isHost) return;
    if (msg.t === 'settings') {
      room.settings = cleanSettings(msg.settings, room.settings);
      broadcast(room, { t: 'settings', settings: room.settings });
    } else if (msg.t === 'kick') {
      const target = room.peers.get(msg.id);
      if (target && !target.isHost) { send(target, { t: 'kicked' }); target.close(1000, 'kicked'); }
    }
  }

  function leave(ws) {
    const room = rooms.get(ws.roomId);
    if (!room || !room.peers.delete(ws.peerId)) return;
    broadcast(room, { t: 'peer-left', id: ws.peerId });
    if (room.peers.size === 0) {
      room.timer = setTimeout(() => rooms.delete(ws.roomId), emptyTtlMs);
      room.timer.unref?.();
    }
  }

  wss.on('connection', (ws, req) => {
    const ip = (env.TRUST_PROXY && req.headers['x-forwarded-for']?.split(',').pop().trim()) || req.socket.remoteAddress;
    const count = (perIp.get(ip) || 0) + 1;
    perIp.set(ip, count);
    let budget = 600;
    ws.alive = true;
    ws.refill = () => { budget = 600; };
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => {
      const left = perIp.get(ip) - 1;
      if (left > 0) perIp.set(ip, left); else perIp.delete(ip);
      leave(ws);
    });
    ws.on('message', (raw) => {
      if (--budget < 0) return ws.close(1008, 'rate');
      let msg;
      try { msg = JSON.parse(raw); } catch { return fail(ws, 'bad-request'); }
      if (msg && typeof msg === 'object') onMessage(ws, msg);
    });
    if (count > maxPerIp) fail(ws, 'too-many');
  });

  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.refill?.();
      ws.ping();
    }
  }, 20_000);
  beat.unref();

  const close = () => new Promise((resolve) => {
    clearInterval(beat);
    for (const room of rooms.values()) clearTimeout(room.timer);
    for (const ws of wss.clients) ws.terminate();
    relay?.close();
    udp?.close();
    wss.close(() => server.close(resolve));
    for (const socket of sockets) socket.destroy();
  });

  return { server, close, rooms, tls };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, tls } = createApp();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  server.listen(port, host, () => console.log(`Conference Room: ${tls ? 'https' : 'http'}://localhost:${port}`));
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const COOKIE = 0x2112a442;
const REALM = 'conference-room';
const VIRTUAL_IP = [198, 18, 0, 1];

const BINDING = 0x0001;
const ALLOCATE = 0x0003;
const REFRESH = 0x0004;
const PERMISSION = 0x0008;
const CHANNEL = 0x0009;
const SEND = 0x0016;
const DATA_IND = 0x0017;

const USERNAME = 0x0006;
const INTEGRITY = 0x0008;
const ERROR = 0x0009;
const CHANNEL_NUMBER = 0x000c;
const LIFETIME = 0x000d;
const PEER = 0x0012;
const DATA = 0x0013;
const REALM_ATTR = 0x0014;
const NONCE = 0x0015;
const RELAYED = 0x0016;
const MAPPED = 0x0020;

const padded = (n) => (n + 3) & ~3;

function attribute(type, value) {
  const out = Buffer.alloc(4 + padded(value.length));
  out.writeUInt16BE(type, 0);
  out.writeUInt16BE(value.length, 2);
  value.copy(out, 4);
  return out;
}

function address(ip, port) {
  const out = Buffer.alloc(8);
  out[1] = 1;
  out.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  out.writeUInt32BE((Buffer.from(ip).readUInt32BE(0) ^ COOKIE) >>> 0, 4);
  return out;
}

const uint32 = (n) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};

function build(type, id, attrs, key) {
  const body = Buffer.concat(attrs);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(body.length + (key ? 24 : 0), 2);
  head.writeUInt32BE(COOKIE, 4);
  id.copy(head, 8);
  if (!key) return Buffer.concat([head, body]);
  const mac = createHmac('sha1', key).update(head).update(body).digest();
  return Buffer.concat([head, body, attribute(INTEGRITY, mac)]);
}

function parse(msg) {
  if (msg.length < 20 || msg.readUInt32BE(4) !== COOKIE || msg.readUInt16BE(2) + 20 !== msg.length) return null;
  const attrs = new Map();
  let integrityAt = 0;
  for (let at = 20; at + 4 <= msg.length;) {
    const type = msg.readUInt16BE(at);
    const length = msg.readUInt16BE(at + 2);
    if (at + 4 + length > msg.length) return null;
    if (!attrs.has(type)) attrs.set(type, msg.subarray(at + 4, at + 4 + length));
    if (type === INTEGRITY) { integrityAt = at; break; }
    at += 4 + padded(length);
  }
  return { type: msg.readUInt16BE(0), id: msg.subarray(8, 20), attrs, integrityAt };
}

export function createRelay({ maxAllocations = 1000 } = {}) {
  const secret = randomBytes(32);
  const clients = new Map();
  const ports = new Map();
  let nextPort = 49152;

  const sign = (text) => createHmac('sha256', secret).update(text).digest('base64url');

  function credentials(ttlSeconds = 12 * 3600) {
    const username = `${Math.floor(Date.now() / 1000) + ttlSeconds}-${randomBytes(6).toString('hex')}`;
    return { username, credential: sign(username) };
  }

  function keyFor(username) {
    if (!(parseInt(username, 10) > Date.now() / 1000)) return null;
    return createHash('md5').update(`${username}:${REALM}:${sign(username)}`).digest();
  }

  function authenticate(msg, raw) {
    const username = msg.attrs.get(USERNAME)?.toString();
    const mac = msg.attrs.get(INTEGRITY);
    if (!username || !mac || mac.length !== 20) return null;
    const key = keyFor(username);
    if (!key) return null;
    const signed = Buffer.from(raw.subarray(0, msg.integrityAt));
    signed.writeUInt16BE(msg.integrityAt + 4, 2);
    return timingSafeEqual(createHmac('sha1', key).update(signed).digest(), mac) ? key : null;
  }

  function release(client) {
    const entry = clients.get(client.id);
    if (!entry) return;
    clients.delete(client.id);
    ports.delete(entry.port);
  }

  function allocate(client) {
    let entry = clients.get(client.id);
    if (entry) return entry;
    if (clients.size >= maxAllocations) return null;
    while (ports.has(nextPort)) nextPort = nextPort >= 65535 ? 49152 : nextPort + 1;
    entry = { client, port: nextPort, channels: new Map(), byPort: new Map(), permitted: false, expires: 0 };
    nextPort = nextPort >= 65535 ? 49152 : nextPort + 1;
    clients.set(client.id, entry);
    ports.set(entry.port, entry);
    return entry;
  }

  function forward(from, port, data) {
    const to = ports.get(port);
    if (!to || !to.permitted) return;
    const channel = to.byPort.get(from.port);
    if (channel) {
      const frame = Buffer.alloc(4 + (to.client.stream ? padded(data.length) : data.length));
      frame.writeUInt16BE(channel, 0);
      frame.writeUInt16BE(data.length, 2);
      data.copy(frame, 4);
      return to.client.send(frame);
    }
    to.client.send(build(DATA_IND, randomBytes(12), [
      attribute(PEER, address(VIRTUAL_IP, from.port)), attribute(DATA, data),
    ]));
  }

  const peerPort = (value) => (value?.length === 8 ? value.readUInt16BE(2) ^ (COOKIE >>> 16) : null);

  function receive(raw, client) {
    if (raw.length < 4) return;
    if (raw[0] >= 0x40 && raw[0] <= 0x7f) {
      const entry = clients.get(client.id);
      const port = entry?.channels.get(raw.readUInt16BE(0));
      if (port) forward(entry, port, raw.subarray(4, 4 + raw.readUInt16BE(2)));
      return;
    }
    const msg = parse(raw);
    if (!msg) return;

    if (msg.type === SEND) {
      const entry = clients.get(client.id);
      const port = peerPort(msg.attrs.get(PEER));
      const data = msg.attrs.get(DATA);
      if (entry && port && data) forward(entry, port, data);
      return;
    }

    const reply = (attrs, key) => client.send(build(msg.type | 0x0100, msg.id, attrs, key));
    if (msg.type === BINDING) return reply([attribute(MAPPED, address([0, 0, 0, 0], 0))]);

    const fail = (code, key) => {
      const attrs = [attribute(ERROR, Buffer.from([0, 0, Math.floor(code / 100), code % 100]))];
      if (code === 401) {
        attrs.push(attribute(REALM_ATTR, Buffer.from(REALM)), attribute(NONCE, Buffer.from(randomBytes(12).toString('hex'))));
      }
      client.send(build(msg.type | 0x0110, msg.id, attrs, key));
    };
    const key = authenticate(msg, raw);
    if (!key) return fail(401);

    const lifetime = Math.min(msg.attrs.get(LIFETIME)?.readUInt32BE(0) ?? 600, 600);
    if (msg.type === ALLOCATE) {
      const entry = allocate(client);
      if (!entry) return fail(508, key);
      entry.expires = Date.now() + 600_000;
      return reply([
        attribute(RELAYED, address(VIRTUAL_IP, entry.port)),
        attribute(MAPPED, address([0, 0, 0, 0], 0)),
        attribute(LIFETIME, uint32(600)),
      ], key);
    }

    const entry = clients.get(client.id);
    if (!entry) return fail(437, key);

    if (msg.type === REFRESH) {
      if (lifetime === 0) release(client);
      else entry.expires = Date.now() + lifetime * 1000;
      return reply([attribute(LIFETIME, uint32(lifetime))], key);
    }
    if (msg.type === PERMISSION) {
      entry.permitted = true;
      return reply([], key);
    }
    if (msg.type === CHANNEL) {
      const channel = msg.attrs.get(CHANNEL_NUMBER)?.readUInt16BE(0);
      const port = peerPort(msg.attrs.get(PEER));
      if (!port || !(channel >= 0x4000 && channel <= 0x7fff)) return fail(400, key);
      entry.permitted = true;
      entry.channels.set(channel, port);
      entry.byPort.set(port, channel);
      return reply([], key);
    }
    return fail(400, key);
  }

  function accept(socket) {
    let buffer = Buffer.alloc(0);
    const client = {
      id: `tcp:${randomBytes(9).toString('hex')}`,
      stream: true,
      send: (data) => { if (!socket.destroyed && socket.writableLength < 1_000_000) socket.write(data); },
    };
    socket.setNoDelay(true);
    socket.setTimeout(120_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => release(client));
    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 4) {
        const channelData = buffer[0] >= 0x40 && buffer[0] <= 0x7f;
        if (!channelData && buffer[0] > 0x01) return socket.destroy();
        const length = buffer.readUInt16BE(2);
        const total = channelData ? 4 + padded(length) : 20 + length;
        if (total > 16_384) return socket.destroy();
        if (buffer.length < total) break;
        receive(buffer.subarray(0, total), client);
        buffer = buffer.subarray(total);
      }
    });
  }

  function datagram(data, remote, udp) {
    receive(data, {
      id: `udp:${remote.address}:${remote.port}`,
      stream: false,
      send: (out) => udp.send(out, remote.port, remote.address, () => {}),
    });
  }

  const sweep = setInterval(() => {
    for (const entry of [...clients.values()]) if (entry.expires < Date.now()) release(entry.client);
  }, 30_000);
  sweep.unref();

  return { credentials, accept, datagram, close: () => clearInterval(sweep), size: () => clients.size };
}

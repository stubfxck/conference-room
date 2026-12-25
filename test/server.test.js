import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import WebSocket from 'ws';
import { createApp, cleanSettings } from '../server.js';
import { deriveRoomKeys, randomToken, seal, open } from '../public/js/crypto.js';

const ROOM = 'room-0123456789abcdef';
const AUTH = 'auth-0123456789abcdef';
const HOST = 'host-0123456789abcdef';

async function start(t, options) {
  const app = createApp({ env: {}, ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(app.close);
  const port = app.server.address().port;
  const client = async (hello) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const queue = [];
    const waiting = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      (waiting.shift() || ((m) => queue.push(m)))(msg);
    });
    await once(ws, 'open');
    const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r));
    const send = (m) => ws.send(JSON.stringify(m));
    send({ t: 'join', room: ROOM, auth: AUTH, ...hello });
    return { ws, next, send, first: await next() };
  };
  return { app, port, client };
}

test('гость не может открыть кабинет, создатель может', async (t) => {
  const { client } = await start(t);
  assert.equal((await client({})).first.code, 'no-room');
  const host = await client({ hostToken: HOST, create: { record: true } });
  assert.equal(host.first.host, true);
  assert.equal(host.first.settings.record, true);
  assert.equal((await client({ auth: 'wrong-0123456789abcdef' })).first.code, 'bad-key');
  assert.equal((await client({})).first.host, false);
});

test('конверты пересылаются с подписью отправителя, регламент меняет только создатель', async (t) => {
  const { client, app } = await start(t);
  const host = await client({ hostToken: HOST, create: {} });
  const guest = await client({});
  assert.equal((await host.next()).t, 'peer-join');

  guest.send({ t: 'relay', from: 'подделка', data: 'abc' });
  assert.deepEqual(await host.next(), { t: 'relay', from: guest.first.id, to: null, data: 'abc' });

  guest.send({ t: 'settings', settings: { chat: false } });
  host.send({ t: 'settings', settings: { locked: true } });
  const changed = await guest.next();
  assert.equal(changed.settings.locked, true);
  assert.equal(changed.settings.chat, true);
  assert.equal((await client({})).first.code, 'locked');

  host.send({ t: 'kick', id: guest.first.id });
  assert.equal((await guest.next()).t, 'kicked');
  await once(guest.ws, 'close');
  assert.equal(app.rooms.get(ROOM).peers.size, 1);
});

test('мест не больше, чем задано; пустой кабинет удаляется', async (t) => {
  const { client, app } = await start(t, { emptyTtlMs: 20 });
  const host = await client({ hostToken: HOST, create: { max: 2 } });
  const guest = await client({});
  assert.equal((await client({})).first.code, 'full');
  guest.ws.close();
  host.ws.close();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(app.rooms.size, 0);
});

test('чужой Origin отклоняется, статика отдаётся с защитными заголовками', async (t) => {
  const { port } = await start(t);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: 'https://evil.example' });
  await once(ws, 'error');
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/..%2fserver.js`)).status, 404);
});

test('ретранслятор на порту сайта не выдаёт адрес без пропуска', async (t) => {
  const { port, client, app } = await start(t);
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  const allocate = Buffer.alloc(20);
  allocate.writeUInt16BE(0x0003, 0);
  allocate.writeUInt32BE(0x2112a442, 4);
  socket.write(allocate);
  const [reply] = await once(socket, 'data');
  assert.equal(reply.readUInt16BE(0), 0x0113);
  socket.destroy();

  const host = await client({ hostToken: HOST, create: {} });
  assert.equal(host.first.hide, true);
  assert.deepEqual(host.first.ice, []);
  assert.ok(host.first.relay.username && host.first.relay.credential);
  assert.ok(app.server.listening);
});

test('настройки очищаются', () => {
  const s = cleanSettings({ max: 999, engine: 'evil', chat: 'no', extra: 1 });
  assert.equal(s.max, 12);
  assert.equal(s.engine, 'local');
  assert.equal(s.chat, true);
  assert.equal('extra' in s, false);
});

test('конверт открывается только своим ключом и для своего адресата', async () => {
  const secret = randomToken(32);
  const a = await deriveRoomKeys(ROOM, secret);
  const b = await deriveRoomKeys(ROOM, randomToken(32));
  const data = await seal(a.key, ROOM, 'x', 'y', { text: 'тайна' });
  assert.deepEqual(await open(a.key, ROOM, 'x', 'y', data), { text: 'тайна' });
  await assert.rejects(open(b.key, ROOM, 'x', 'y', data));
  await assert.rejects(open(a.key, ROOM, 'x', 'z', data));
  assert.notEqual(a.auth, b.auth);
});

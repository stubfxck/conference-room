import { seal, open } from './crypto.js';

export class Channel {
  constructor({ roomId, keys, hello, onEvent, onMessage, onClose }) {
    Object.assign(this, { roomId, keys, onEvent, onMessage });
    this.id = null;
    this.seq = 0;
    this.seen = new Map();
    this.inbox = Promise.resolve();
    this.outbox = Promise.resolve();
    this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.ws.onopen = () => this.raw({ t: 'join', room: roomId, auth: keys.auth, ...hello });
    this.ws.onmessage = (e) => {
      this.inbox = this.inbox.then(() => this.receive(JSON.parse(e.data))).catch((err) => console.error(err));
    };
    this.ws.onclose = (e) => { this.inbox = this.inbox.then(() => onClose(e)); };
  }

  raw(msg) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  send(payload, to = null) {
    this.outbox = this.outbox.then(async () => {
      const data = await seal(this.keys.key, this.roomId, this.id, to, { s: ++this.seq, m: payload });
      this.raw({ t: 'relay', to, data });
    }).catch((err) => console.error(err));
  }

  async receive(msg) {
    if (msg.t === 'joined') this.id = msg.id;
    if (msg.t !== 'relay') return this.onEvent(msg);
    let body;
    try {
      body = await open(this.keys.key, this.roomId, msg.from, msg.to, msg.data);
    } catch {
      return;
    }
    if (!(body.s > (this.seen.get(msg.from) || 0))) return;
    this.seen.set(msg.from, body.s);
    return this.onMessage(msg.from, body.m);
  }

  close() {
    this.ws.onclose = null;
    this.ws.onmessage = null;
    this.ws.close();
  }
}

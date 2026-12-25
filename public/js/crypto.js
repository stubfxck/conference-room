const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64(text) {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const randomToken = (n = 32) => toB64(crypto.getRandomValues(new Uint8Array(n)));

export async function deriveRoomKeys(roomId, secret) {
  const base = await crypto.subtle.importKey('raw', fromB64(secret), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const params = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(roomId), info: enc.encode(info) });
  const key = await crypto.subtle.deriveKey(params('envelope'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const auth = toB64(new Uint8Array(await crypto.subtle.deriveBits(params('auth'), base, 256)));
  return { key, auth };
}

const aad = (roomId, from, to) => enc.encode(`${roomId}|${from}|${to ?? '*'}`);

export async function seal(key, roomId, from, to, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(roomId, from, to) }, key, enc.encode(JSON.stringify(payload))));
  const out = new Uint8Array(12 + cipher.length);
  out.set(iv);
  out.set(cipher, 12);
  return toB64(out);
}

export async function open(key, roomId, from, to, data) {
  const bytes = fromB64(data);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: aad(roomId, from, to) }, key, bytes.subarray(12));
  return JSON.parse(dec.decode(plain));
}

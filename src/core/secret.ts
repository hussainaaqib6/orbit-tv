// At-rest protection for saved login details (server address, username, password, playlist links
// and MAC portals). The sensitive fields of each saved playlist are encrypted before they ever
// touch localStorage, the native Preferences mirror or a device backup, so they can't be read
// straight out of storage, a backup, or the on-screen edit form.
//
// Honest limits: the key is random for each install, but it has to live on the device for the app
// to use it. So this stops casual extraction — reading the app's storage, pulling a backup, lifting
// the URL off the screen — not someone with full control of the device and this source code. And it
// does nothing to hide which server the box talks to on the network; only a proxy does that.
//
// The cipher is ChaCha20 (RFC 8439), implemented here so it stays synchronous (the storage layer is
// synchronous) and needs no secure-context crypto.subtle, which isn't available in every build.
import { store } from './storage';
import type { Source } from '../sources/types';

const KEY_ID = '__secretKey';
const PREFIX = 'v1:';

const te = new TextEncoder();
const td = new TextDecoder();

const toHex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
function fromHex(h: string): Uint8Array {
  const b = new Uint8Array(h.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return b;
}

let cachedKey: Uint8Array | null = null;

/** The per-install 256-bit key, made once and kept in app-private storage. */
function keyBytes(): Uint8Array {
  if (cachedKey) return cachedKey;
  const saved = store.get<string>(KEY_ID, '');
  if (/^[0-9a-f]{64}$/.test(saved)) { cachedKey = fromHex(saved); return cachedKey; }
  cachedKey = crypto.getRandomValues(new Uint8Array(32));
  store.set(KEY_ID, toHex(cachedKey));
  return cachedKey;
}

const rotl = (a: number, b: number) => ((a << b) | (a >>> (32 - b))) >>> 0;
const rd32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** One 64-byte ChaCha20 keystream block. */
function block(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
  const x = new Uint32Array(16);
  x[0] = 0x61707865; x[1] = 0x3320646e; x[2] = 0x79622d32; x[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) x[4 + i] = rd32(key, i * 4);
  x[12] = counter >>> 0;
  x[13] = rd32(nonce, 0); x[14] = rd32(nonce, 4); x[15] = rd32(nonce, 8);
  const s = x.slice();
  const qr = (a: number, b: number, c: number, d: number) => {
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 16);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 8);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) {
    const v = (x[i] + s[i]) >>> 0;
    out[i * 4] = v & 0xff; out[i * 4 + 1] = (v >>> 8) & 0xff; out[i * 4 + 2] = (v >>> 16) & 0xff; out[i * 4 + 3] = (v >>> 24) & 0xff;
  }
  return out;
}

/** XOR `data` with the ChaCha20 keystream. Exported for the test vector only. */
export function chacha20(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, counter = 1): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 64) {
    const ks = block(key, counter + (i >>> 6), nonce);
    const n = Math.min(64, data.length - i);
    for (let j = 0; j < n; j++) out[i + j] = data[i + j] ^ ks[j];
  }
  return out;
}

function toB64(b: Uint8Array): string { let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
function fromB64(s: string): Uint8Array { const bin = atob(s); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; }

/** Encrypt a short string for storage. Empty stays empty. */
export function seal(plain: string): string {
  if (!plain) return plain;
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = chacha20(keyBytes(), nonce, te.encode(plain));
  const blob = new Uint8Array(12 + ct.length);
  blob.set(nonce); blob.set(ct, 12);
  return PREFIX + toB64(blob);
}

/** Decrypt a sealed string. Anything not sealed (older plaintext) is returned unchanged. */
export function open(blob: string): string {
  if (typeof blob !== 'string' || !blob.startsWith(PREFIX)) return blob;
  try {
    const raw = fromB64(blob.slice(PREFIX.length));
    return td.decode(chacha20(keyBytes(), raw.subarray(0, 12), raw.subarray(12)));
  } catch {
    return '';
  }
}

type SecretField = 'server' | 'user' | 'pass' | 'url' | 'portal' | 'mac' | 'epgUrl';
const SECRET_FIELDS: SecretField[] = ['server', 'user', 'pass', 'url', 'portal', 'mac', 'epgUrl'];

function mapSecrets(s: Source, fn: (v: string) => string): Source {
  const out = { ...s };
  for (const k of SECRET_FIELDS) {
    const v = out[k];
    if (typeof v === 'string' && v) out[k] = fn(v);
  }
  return out;
}

export const sealSources = (list: Source[]): Source[] => list.map(s => mapSecrets(s, seal));
export const openSources = (list: Source[]): Source[] => list.map(s => mapSecrets(s, open));

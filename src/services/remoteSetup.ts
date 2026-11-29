// Remote set-up: the provider sends a customer's login to their TV from anywhere.
//
// Every TV has its own TV code (shown on the sign-in screen and in Settings → Account). The provider
// types that code and the login into the admin page (admin/index.html, published on GitHub Pages),
// which encrypts the login with a key made from the code and posts it to a mailbox on ntfy.sh (a free
// public message relay) whose name is also made from the code. The app checks that mailbox, decrypts
// what arrives, adds the login, loads it, and answers on a second mailbox whether it worked, so the
// admin page can say "Loaded on the TV" or what went wrong.
//
// Only someone with the TV code can read or send these messages: the relay only ever sees scrambled
// text. ntfy.sh keeps messages for 12 hours, so the TV picks a login up the next time the app is open
// within that time.
import { signal } from '@preact/signals';
import { store } from '../core/storage';
import { request } from '../core/http';
import { addSource, updateSource, removeSource, reload, sources } from '../sources/library';
import { withStartup } from '../sources/loadState';
import { sourceFromPhone } from '../screens/PairingPanel';
import { toast } from '../ui/overlays';

const RELAY: string = import.meta.env.VITE_RELAY || 'https://ntfy.sh/';
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L

function newCode(): string {
  const r = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(r, b => ALPHABET[b % ALPHABET.length]).join('');
}

/** This TV's code, made once and kept. */
export const tvCode = signal<string>(store.get<string>('tvCode', '') || (() => { const c = newCode(); store.set('tvCode', c); return c; })());
export const showCode = (c: string) => `${c.slice(0, 5)}-${c.slice(5)}`;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function mailboxes(code: string) {
  const h = hex(await crypto.subtle.digest('SHA-256', enc.encode(`matrix8k:topic:${code}`)));
  return { inbox: `m8k-${h.slice(0, 28)}`, replies: `m8k-${h.slice(28, 56)}` };
}
async function keyFor(code: string) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(`matrix8k:key:${code}`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(code: string, data: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(code), enc.encode(JSON.stringify(data))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return 'm8k1:' + b64(out);
}
export async function open<T>(code: string, text: string): Promise<T | null> {
  if (!text.startsWith('m8k1:')) return null;
  try {
    const all = unb64(text.slice(5));
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await keyFor(code), all.slice(12));
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch { return null; }
}

interface Login { type?: string; name?: string; server?: string; user?: string; pass?: string; url?: string; portal?: string; mac?: string; epgUrl?: string; replace?: boolean; id?: string }

let busy = false;
/** Looks in this TV's mailbox for a login from the provider and sets it up. */
export async function checkRemoteSetup(): Promise<void> {
  if (busy || typeof crypto === 'undefined' || !crypto.subtle) return;
  busy = true;
  try {
    const code = tvCode.value;
    const { inbox, replies } = await mailboxes(code);
    const since = store.get<string>('remoteSince', '12h');
    const text = await request<string>(`${RELAY}${inbox}/json?poll=1&since=${encodeURIComponent(since)}`, { timeoutMs: 15000 }, 'text');
    const lines = text.split('\n').filter(Boolean);
    for (const line of lines) {
      let m: { id?: string; event?: string; message?: string };
      try { m = JSON.parse(line); } catch { continue; }
      if (m.event !== 'message' || !m.id || !m.message) continue;
      store.set('remoteSince', m.id);
      const login = await open<Login>(code, m.message);
      if (!login) continue;
      await apply(login, replies, code);
    }
  } catch (e) {
    console.info('[orbit] remote set-up check failed', e instanceof Error ? e.message : e);
  } finally {
    busy = false;
  }
}

async function apply(login: Login, replies: string, code: string) {
  const f: Record<string, string> = {};
  for (const [k, v] of Object.entries(login)) if (typeof v === 'string') f[k] = v;
  const src = sourceFromPhone(f);
  if (typeof src === 'string') { await reply(replies, code, { id: login.id, ok: false, error: src }); return; }
  if (src.type === 'xtream' && login.epgUrl) src.epgUrl = login.epgUrl;
  toast(`Your provider sent ${src.name}. Loading…`);
  // Same login already here (same server and user, or same link): update it instead of adding twice.
  const same = sources.value.find(s => s.type === src.type && (
    (s.type === 'xtream' && s.server === src.server && s.user === src.user) || (s.type === 'm3u' && s.url === src.url) || (s.type === 'stalker' && s.portal === src.portal && s.mac === src.mac)));
  let id: string;
  if (same) { updateSource(same.id, { ...src, enabled: true }); id = same.id; }
  else id = addSource(src).id;
  if (login.replace !== false) {
    for (const s of sources.value) if (s.id !== id) await removeSource(s.id).catch(() => {});
  }
  await withStartup(() => reload(true));
  const s = sources.value.find(x => x.id === id);
  if (s?.error) toast(`${s.name}: ${s.error}`, true);
  else toast(`${s?.name ?? 'Your playlist'} is ready`);
  await reply(replies, code, {
    id: login.id, ok: !s?.error, error: s?.error, name: s?.name,
    expires: s?.expires || 0, counts: s?.counts, at: Date.now(),
  });
}

async function reply(replies: string, code: string, data: unknown) {
  try { await request(`${RELAY}${replies}`, { method: 'POST', body: await seal(code, data), timeoutMs: 15000 }, 'text'); } catch {}
}

/** While the TV code is on screen, look every few seconds instead of every few minutes. */
export const fastCheck = signal(0);

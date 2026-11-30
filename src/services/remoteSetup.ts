// Remote set-up: the provider sends a customer's login to their TV from anywhere.
//
// Every TV has its own TV code (shown on the sign-in screen and in Settings → Account). The provider
// types that code and the login into the admin page (admin/index.html, published on GitHub Pages),
// which encrypts the login with a key made from the code and posts it to a mailbox on ntfy.sh (a free
// public message relay) whose name is also made from the code. The app checks that mailbox, decrypts
// what arrives, adds the login, loads it, and answers on a second mailbox whether it worked, so the
// admin page can say "Loaded on the TV" or what went wrong.
//
// Only someone with the TV code can read these messages: the relay only ever sees scrambled text. And
// the TV only acts on logins signed with the provider's admin password (the app holds only the
// matching public key), so even someone with the page and a TV code can't send anything.
// ntfy.sh keeps messages for 12 hours, so the TV picks a login up the next time the app is open within
// that time.
//
// The TV also reports in (at start, every 3 hours and after a change) on the provider's own mailbox:
// its code, its login, when the account ends and the app version, scrambled so that only the admin
// page unlocked with the admin password can read it. That's the admin page's Active TVs list.
import { signal } from '@preact/signals';
import nacl from 'tweetnacl';
import { OrbitPlayer } from '../core/native';
import { PLATFORM } from '../core/platform';
import { store } from '../core/storage';
import { request } from '../core/http';
import { addSource, updateSource, removeSource, reload, settings, sources } from '../sources/library';
import { withStartup } from '../sources/loadState';
import { sourceFromPhone } from '../screens/PairingPanel';
import { toast } from '../ui/overlays';
import { setVpnFromProvider, vpnInfo, vpnSupported } from './vpn';

const RELAY: string = import.meta.env.VITE_RELAY || 'https://ntfy.sh/';
/** The admin password's public keys (made from the password; the password itself is not in the app). */
const ADMIN_SIGN = 'UKvLu75lWj888pPDdHT81NVGZgvJZgKJaw4slJYeYjo=';
const ADMIN_BOX = 'Kv24F7VbooMFF76vslJ8coB+I8JB/NYvHP81HIjY2Fs=';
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

/** The provider's mailbox for TVs reporting in. */
export async function adminMailbox(): Promise<string> {
  return `m8k-a-${hex(await crypto.subtle.digest('SHA-256', enc.encode(`matrix8k:admin:${ADMIN_BOX}`))).slice(0, 28)}`;
}

/** A signed order from the admin page: the order as JSON text and its signature. */
interface Signed { p: string; s: string }
function verified(code: string, m: Signed | null): Login | null {
  if (!m || typeof m.p !== 'string' || typeof m.s !== 'string') return null;
  try {
    if (!nacl.sign.detached.verify(enc.encode(m.p), unb64(m.s), unb64(ADMIN_SIGN))) return null;
    const l = JSON.parse(m.p) as Login;
    // Meant for this TV, and sent in the last day (the relay keeps messages 12 hours).
    if (l.code !== code || !l.at || Math.abs(Date.now() - l.at) > 24 * 3600e3) return null;
    return l;
  } catch { return null; }
}

interface Login { cmd?: 'login' | 'remove' | 'vpn'; on?: boolean; config?: string | null; code?: string; at?: number; type?: string; name?: string; server?: string; user?: string; pass?: string; url?: string; portal?: string; mac?: string; epgUrl?: string; replace?: boolean; id?: string }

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
      const login = verified(code, await open<Signed>(code, m.message));
      if (!login) { console.info('[orbit] remote set-up: ignored a message that is not signed by the provider'); continue; }
      if (login.cmd === 'remove') await signOut(login, replies, code);
      else if (login.cmd === 'vpn') await applyVpn(login, replies, code);
      else await apply(login, replies, code);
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
  reportIn('login from provider');
}

/* ------------------------------ reporting in ------------------------------ */

const model = () => {
  const m = /Android [\d.]+; ([^;)]+)/.exec(navigator.userAgent);
  return (m?.[1] ?? PLATFORM).replace(/ Build\/.*$/, '').trim();
};

let lastReport = '';
/**
 * Tells the admin page this TV is in use, with its login (scrambled so only the admin page can read
 * it). Skipped when nothing has changed since the last report less than an hour ago.
 */
export async function reportIn(why = 'check-in'): Promise<void> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return;
  try {
    const app = PLATFORM === 'android' ? await OrbitPlayer.appInfo().catch(() => null) : null;
    const list = sources.value.map(s => ({
      name: s.name, type: s.type, server: s.server, user: s.user, pass: s.pass, url: s.url, portal: s.portal, mac: s.mac, epgUrl: s.epgUrl,
      enabled: s.enabled, expires: s.expires || 0, error: s.error || '', counts: s.counts,
    }));
    const v = vpnInfo.value;
    const vpn = vpnSupported ? { configured: !!settings.value.vpnConfig, on: settings.value.vpnOn, state: v.state, address: v.address || '' } : null;
    const body = { code: tvCode.value, sources: list, vpn, app: app ? `${app.versionName} (${app.versionCode})` : '', device: model(), why };
    const key = JSON.stringify(body);
    if (key === lastReport && Date.now() - store.get<number>('reportedAt', 0) < 3600e3) return;
    // Sealed box: a one-off key pair, so only the admin key can open it.
    const eph = nacl.box.keyPair();
    const nonce = nacl.randomBytes(24);
    const ct = nacl.box(enc.encode(JSON.stringify({ ...body, at: Date.now() })), nonce, unb64(ADMIN_BOX), eph.secretKey);
    const out = new Uint8Array(32 + 24 + ct.length);
    out.set(eph.publicKey); out.set(nonce, 32); out.set(ct, 56);
    await request(`${RELAY}${await adminMailbox()}`, { method: 'POST', body: 'm8kR1:' + b64(out), timeoutMs: 15000 }, 'text');
    lastReport = key;
    store.set('reportedAt', Date.now());
  } catch (e) {
    console.info('[orbit] report-in failed', e instanceof Error ? e.message : e);
  }
}

/** The provider turned this TV's VPN on or off, or sent it new VPN settings. */
async function applyVpn(login: Login, replies: string, code: string) {
  if (!vpnSupported) { await reply(replies, code, { id: login.id, ok: false, error: 'This device can’t use the VPN (Android and Fire TV only).' }); return; }
  if (login.on && login.config) toast('Your provider is turning on a private connection. If asked, press OK to allow it.');
  const r = await setVpnFromProvider(login.config ?? null, !!login.on && !!login.config);
  const ok = login.on ? r.state === 'connected' : r.state === 'off';
  await reply(replies, code, { id: login.id, ok, error: ok ? '' : r.error || r.state, vpn: r.state, at: Date.now() });
  reportIn('vpn changed');
}

/** The provider signed this TV out: remove its logins (the sign-in screen shows again). */
async function signOut(login: Login, replies: string, code: string) {
  for (const s of [...sources.value]) await removeSource(s.id).catch(() => {});
  toast('Your provider signed this TV out');
  await reply(replies, code, { id: login.id, ok: true, removed: true, at: Date.now() });
  reportIn('signed out');
}

async function reply(replies: string, code: string, data: unknown) {
  try { await request(`${RELAY}${replies}`, { method: 'POST', body: await seal(code, data), timeoutMs: 15000 }, 'text'); } catch {}
}

/** While the TV code is on screen, look every few seconds instead of every few minutes. */
export const fastCheck = signal(0);

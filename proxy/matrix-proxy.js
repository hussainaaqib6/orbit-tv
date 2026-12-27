#!/usr/bin/env node
/*
 * Matrix 8K streaming proxy.
 *
 * Hides the real IPTV provider from the viewer's device and from the network. A device is given
 * only this proxy's address plus an opaque token; the real server address, username and password
 * live here and never leave the server. Every request — the Xtream API and the video streams
 * themselves — is relayed through here, so a WiFi network or ISP watching the box sees only traffic
 * to this proxy's domain, never the provider.
 *
 * What it relays:
 *   - Xtream Codes: player_api.php, xmltv.php, get.php, and the /live /movie /series /timeshift
 *     stream paths. The placeholder username/password the app sends are swapped for the real ones
 *     here, in both the query string and the stream path.
 *   - M3U links: get.php (and the returned playlist is rewritten so its stream URLs point back here).
 *
 * It is NOT an open relay: each token forwards only to its own fixed upstream.
 *
 * Environment:
 *   ADMIN_TOKEN   required. Secret for the /admin API that mints and removes tokens.
 *   PORT          default 8091 (plain HTTP; put Caddy/your load balancer in front for HTTPS).
 *   DATA_DIR      default ./data. Token map is kept in DATA_DIR/tokens.json.
 *   UPSTREAM_TIMEOUT_MS  default 20000 connect/first-byte timeout to the provider.
 *   ALIGN_CMD     default 'ffsubsync {video} -i {in} -o {out}'. Runs audio-based subtitle alignment
 *                 for VOD/series; tokens are substituted as separate argv (no shell).
 *   ALIGN_MAX_CONCURRENT  default 1. How many alignments may run at once (each is CPU + bandwidth).
 *   ALIGN_TIMEOUT_MS      default 180000 per alignment.
 */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');

const VERSION = '1.1.0';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const PORT = +process.env.PORT || 8091;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const TOKENS_FILE = path.join(DATA, 'tokens.json');
const UPSTREAM_TIMEOUT = +process.env.UPSTREAM_TIMEOUT_MS || 20000;
// Many IPTV panels reject browser user-agents, so present as a media player, like the app does.
const UA = 'VLC/3.0.21 LibVLC/3.0.21';

// Audio-based subtitle alignment (VOD/series only). The command reads the video's audio and shifts
// the subtitle to match. {video} {in} {out} are substituted as separate argv (no shell), so a stream
// URL can't inject anything. Results are cached per (video, subtitle), so each title aligns once.
const ALIGN_DIR = path.join(DATA, 'align');
const ALIGN_CMD = process.env.ALIGN_CMD || 'ffsubsync {video} -i {in} -o {out}';
const ALIGN_MAX = Math.max(1, +process.env.ALIGN_MAX_CONCURRENT || 1);
const ALIGN_TIMEOUT = +process.env.ALIGN_TIMEOUT_MS || 180000;
const ALIGN_SRT_MAX = 4 * 1024 * 1024;

if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 12) {
  console.error('Set ADMIN_TOKEN to a secret of at least 12 characters, e.g. ADMIN_TOKEN=$(openssl rand -hex 24)');
  process.exit(1);
}
fs.mkdirSync(DATA, { recursive: true });

/** token -> { name, type: 'xtream'|'m3u', base, user, pass } */
let tokens = {};
try { tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch { tokens = {}; }
let saveTimer = null;
function saveTokens() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2)); } catch (e) { console.error('save failed', e.message); }
  }, 50);
}

/** Normalise an Xtream/M3U server address to a scheme://host[:port] base, like the app's xtBase. */
function normBase(server) {
  let s = String(server || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/(player_api\.php|get\.php|xmltv\.php).*$/i, '');
}

// CORS is open because the admin API is guarded by the X-Admin-Token header, not by cookies, so the
// panel (served from GitHub Pages, a different origin) can call it from the browser.
const json = (res, status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), 'Access-Control-Allow-Origin': '*' }); res.end(b); };

/* ------------------------------------ admin API ------------------------------------ */

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''; let size = 0;
    req.on('data', c => { size += c.length; if (size > 1e6) { reject(new Error('body too large')); req.destroy(); } else data += c; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handleAdmin(req, res, parts) {
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) return json(res, 401, { error: 'bad admin token' });
  const [, , id] = parts; // ['admin','tokens', <token?>]

  if (parts[1] !== 'tokens') return json(res, 404, { error: 'not found' });

  if (req.method === 'GET' && !id) {
    // List without exposing credentials.
    return json(res, 200, Object.entries(tokens).map(([t, v]) => ({ token: t, name: v.name, type: v.type, host: hostOf(v.base) })));
  }
  if (req.method === 'POST' && !id) {
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'invalid JSON' }); }
    const type = body.type === 'm3u' ? 'm3u' : 'xtream';
    const base = normBase(body.server || body.url);
    if (!base || !/^https?:\/\/.+/i.test(base)) return json(res, 400, { error: 'server/url required' });
    if (type === 'xtream' && (!body.user || !body.pass)) return json(res, 400, { error: 'user and pass required for xtream' });
    const token = crypto.randomBytes(18).toString('base64url');
    tokens[token] = { name: String(body.name || hostOf(base)), type, base, user: String(body.user || ''), pass: String(body.pass || '') };
    saveTokens();
    return json(res, 201, { token, name: tokens[token].name, type });
  }
  if (req.method === 'DELETE' && id) {
    if (!tokens[id]) return json(res, 404, { error: 'no such token' });
    delete tokens[id];
    saveTokens();
    return json(res, 200, { deleted: id });
  }
  return json(res, 405, { error: 'method not allowed' });
}

const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };

/* ------------------------------------ forwarding ------------------------------------ */

// Hop-by-hop and host-specific headers we must not copy straight through.
const STRIP_REQ = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'accept-encoding']);
const STRIP_RES = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'set-cookie']);

/** Map the path the app requested onto the real upstream path, swapping in the real credentials. */
function upstreamUrl(entry, pathname, search) {
  const base = entry.base;
  const u = encodeURIComponent(entry.user);
  const p = encodeURIComponent(entry.pass);

  // Stream paths: /<type>/<user>/<pass>/<id>.<ext>  and legacy live /<user>/<pass>/<id>
  let m = /^\/(live|movie|series|timeshift)\/[^/]+\/[^/]+\/(.+)$/i.exec(pathname);
  if (m) return `${base}/${m[1].toLowerCase()}/${u}/${p}/${m[2]}${search}`;
  m = /^\/([^/]+)\/([^/]+)\/(\d+(?:\.[A-Za-z0-9]+)?)$/.exec(pathname);
  if (m && !/\.php$/i.test(pathname)) return `${base}/${u}/${p}/${m[3]}${search}`;

  // API endpoints (player_api.php, xmltv.php, get.php): swap the username/password query values.
  const sp = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (sp.has('username') || sp.has('password')) { sp.set('username', entry.user); sp.set('password', entry.pass); }
  const qs = sp.toString();
  return `${base}${pathname}${qs ? '?' + qs : ''}`;
}

function forward(req, res, entry, rest, search) {
  const target = upstreamUrl(entry, rest, search);
  let t;
  try { t = new URL(target); } catch { return json(res, 502, { error: 'bad upstream' }); }
  const lib = t.protocol === 'https:' ? https : http;

  const headers = { 'User-Agent': UA };
  for (const [k, v] of Object.entries(req.headers)) if (!STRIP_REQ.has(k.toLowerCase())) headers[k] = v;
  headers['host'] = t.host;

  // get.php returns an M3U whose stream URLs point straight at the provider, so rewrite it whatever
  // the source type (Xtream accounts expose get.php too).
  const isM3U = /\/get\.php$/i.test(rest);

  const upReq = lib.request(t, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, timeout: UPSTREAM_TIMEOUT }, up => {
    const outHeaders = {};
    for (const [k, v] of Object.entries(up.headers)) if (!STRIP_RES.has(k.toLowerCase())) outHeaders[k] = v;
    outHeaders['Access-Control-Allow-Origin'] = '*';

    if (isM3U) {
      // Rewrite the playlist so its stream URLs come back through the proxy with placeholder creds.
      const chunks = [];
      up.on('data', c => chunks.push(c));
      up.on('end', () => {
        let body = Buffer.concat(chunks).toString('utf8');
        body = rewriteM3U(body, entry, req);
        delete outHeaders['content-length']; delete outHeaders['Content-Length'];
        res.writeHead(up.statusCode || 200, outHeaders);
        res.end(body);
      });
      up.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'upstream error' }); });
      return;
    }

    res.writeHead(up.statusCode || 200, outHeaders);
    up.pipe(res);
  });

  upReq.on('timeout', () => upReq.destroy(new Error('upstream timeout')));
  upReq.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'cannot reach provider' }); });
  req.on('close', () => upReq.destroy());
  upReq.end();
}

/** Point a returned M3U's stream URLs back at this proxy, with the real creds blanked to placeholders. */
function rewriteM3U(body, entry, req) {
  const proxyBase = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const origin = entry.base.replace(/^(https?:\/\/[^/]+).*$/i, '$1');
  const prefix = `${proxyBase}/t/${req._token}`;
  // Real stream URLs look like <origin>/<type>/<user>/<pass>/<id>; send them back through us as /x/x/.
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = body.split(origin).join(prefix);
  if (entry.user) out = out.split(new RegExp(`/${esc(encodeURIComponent(entry.user))}/${esc(encodeURIComponent(entry.pass))}/`, 'g')).join('/x/x/');
  return out;
}

/* ------------------------------------ align ------------------------------------ */

fs.mkdirSync(ALIGN_DIR, { recursive: true });
let alignRunning = 0;
const alignWaiters = [];
function acquireAlign() {
  if (alignRunning < ALIGN_MAX) { alignRunning++; return Promise.resolve(); }
  return new Promise(resolve => alignWaiters.push(resolve));
}
function releaseAlign() {
  alignRunning--;
  const next = alignWaiters.shift();
  if (next) { alignRunning++; next(); }
}

function runAligner(videoUrl, inFile, outFile) {
  return new Promise((resolve, reject) => {
    const argv = ALIGN_CMD.split(/\s+/).filter(Boolean).map(tok => tok === '{video}' ? videoUrl : tok === '{in}' ? inFile : tok === '{out}' ? outFile : tok);
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { if (err.length < 4000) err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), ALIGN_TIMEOUT);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('aligner exited ' + code + (err ? ': ' + err.slice(-300) : ''))); });
  });
}

async function handleAlign(req, res, entry) {
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'invalid JSON' }); }
  const relPath = String(body.path || '');
  const srt = String(body.srt || '');
  if (!/^\/(movie|series)\//i.test(relPath) || relPath.includes('..')) return json(res, 400, { error: 'align is for VOD/series paths only' });
  if (!srt.trim()) return json(res, 400, { error: 'srt required' });
  if (srt.length > ALIGN_SRT_MAX) return json(res, 413, { error: 'subtitle too large' });

  const videoUrl = upstreamUrl(entry, relPath, '');
  const key = crypto.createHash('sha256').update(videoUrl + '\n' + srt).digest('hex');
  const cacheFile = path.join(ALIGN_DIR, key + '.srt');
  try {
    const cached = fs.readFileSync(cacheFile, 'utf8');
    return sendSrt(res, cached, true);
  } catch { /* not cached yet */ }

  await acquireAlign();
  const inFile = path.join(ALIGN_DIR, 'tmp-' + key + '.in.srt');
  const outFile = path.join(ALIGN_DIR, 'tmp-' + key + '.out.srt');
  try {
    fs.writeFileSync(inFile, srt);
    await runAligner(videoUrl, inFile, outFile);
    const aligned = fs.readFileSync(outFile, 'utf8');
    if (!aligned.trim()) throw new Error('aligner produced nothing');
    fs.writeFileSync(cacheFile, aligned);
    sendSrt(res, aligned, false);
  } catch (e) {
    if (!res.headersSent) json(res, 502, { error: 'could not align: ' + (e && e.message ? e.message : 'failed') });
  } finally {
    releaseAlign();
    for (const f of [inFile, outFile]) { try { fs.unlinkSync(f); } catch { /* already gone */ } }
  }
}

function sendSrt(res, text, cached) {
  const b = Buffer.from(text, 'utf8');
  res.writeHead(200, { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Content-Length': b.length, 'Access-Control-Allow-Origin': '*', 'X-Align-Cache': cached ? 'hit' : 'miss' });
  res.end(b);
}

/* ------------------------------------ server ------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return json(res, 400, { error: 'bad request' }); }
  const parts = url.pathname.replace(/^\/+/, '').split('/');

  if (url.pathname === '/health' || url.pathname === '/api/health') return json(res, 200, { ok: true, version: VERSION, tokens: Object.keys(tokens).length });

  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,POST,DELETE,OPTIONS' }); return res.end(); }

  if (parts[0] === 'admin') return handleAdmin(req, res, parts);

  if (parts[0] === 't' && parts[1]) {
    const entry = tokens[parts[1]];
    if (!entry) return json(res, 404, { error: 'unknown token' });
    req._token = parts[1];
    const rest = '/' + parts.slice(2).join('/');
    if (rest === '/align') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      return handleAlign(req, res, entry);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
    return forward(req, res, entry, rest, url.search || '');
  }

  return json(res, 404, { error: 'not found' });
});

server.requestTimeout = 0; // long-lived streams
server.headersTimeout = 60000;
server.listen(PORT, () => console.log(`Matrix 8K proxy ${VERSION} on :${PORT} (${Object.keys(tokens).length} tokens)`));

module.exports = { server, normBase, upstreamUrl, rewriteM3U };

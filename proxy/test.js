#!/usr/bin/env node
/* Self-test: start a fake Xtream provider + the proxy, and check that credentials are swapped in,
 * streams are relayed with Range support, bad tokens are refused, M3U bodies are rewritten, and the
 * admin API mints and removes tokens. Run with: node proxy/test.js */
'use strict';
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

const REAL_USER = 'real_user';
const REAL_PASS = 'r3al:pass/+';
const PAYLOAD = 'TSBYTES-0123456789';
let passed = 0; const fail = [];
const ok = (name, cond) => { if (cond) { passed++; } else { fail.push(name); console.error('  FAIL:', name); } };

// 1) Fake provider.
const upstream = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/player_api.php') {
    const good = u.searchParams.get('username') === REAL_USER && u.searchParams.get('password') === REAL_PASS;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ user_info: { auth: good ? 1 : 0, username: u.searchParams.get('username') } }));
  }
  if (u.pathname === `/live/${REAL_USER}/${encodeURIComponent(REAL_PASS)}/7.ts` ||
      u.pathname === `/live/${REAL_USER}/${REAL_PASS}/7.ts`) {
    const range = req.headers.range && /bytes=(\d+)-(\d+)/.exec(req.headers.range);
    if (range) {
      const a = +range[1], b = +range[2];
      res.writeHead(206, { 'Content-Type': 'video/mp2t', 'Content-Range': `bytes ${a}-${b}/${PAYLOAD.length}`, 'Accept-Ranges': 'bytes' });
      return res.end(PAYLOAD.slice(a, b + 1));
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    return res.end(PAYLOAD);
  }
  if (u.pathname === '/get.php') {
    const origin = `http://127.0.0.1:${upstream.address().port}`;
    res.writeHead(200, { 'Content-Type': 'application/x-mpegurl' });
    return res.end(`#EXTM3U\n#EXTINF:-1,BBC One\n${origin}/live/${REAL_USER}/${encodeURIComponent(REAL_PASS)}/7.ts\n`);
  }
  res.writeHead(404); res.end('no');
});

async function main() {
  await new Promise(r => upstream.listen(0, r));
  const UP = `http://127.0.0.1:${upstream.address().port}`;

  const ADMIN = 'test-admin-token-123456';
  const PORT = 18791;
  process.env.ADMIN_TOKEN = ADMIN;
  process.env.PORT = String(PORT);
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mxproxy-'));
  // Stub aligner: ignores the video, appends a unique marker to the subtitle, so we can test the
  // endpoint and caching without ffsubsync/ffmpeg. A cache hit returns the identical marker.
  const stub = path.join(process.env.DATA_DIR, 'stub-aligner.js');
  fs.writeFileSync(stub, "const fs=require('fs');fs.writeFileSync(process.argv[4],fs.readFileSync(process.argv[3],'utf8')+'\\n; aligned '+Math.random());");
  process.env.ALIGN_CMD = `node ${stub} {video} {in} {out}`;
  require('./matrix-proxy.js');
  const BASE = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) break; } catch { /* starting */ } await new Promise(r => setTimeout(r, 50)); }

  // 2) Mint a token for our fake provider.
  const mint = await fetch(BASE + '/admin/tokens', {
    method: 'POST', headers: { 'X-Admin-Token': ADMIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test', type: 'xtream', server: UP, user: REAL_USER, pass: REAL_PASS }),
  });
  ok('mint returns 201', mint.status === 201);
  const { token } = await mint.json();
  ok('mint returns a token', !!token);

  // 3) API call with placeholder creds -> proxy swaps in the real ones -> provider authenticates.
  const api = await (await fetch(`${BASE}/t/${token}/player_api.php?username=PLACEHOLDER&password=PLACEHOLDER&action=`)).json();
  ok('API: provider authenticates after credential swap', api?.user_info?.auth === 1);
  ok('API: device placeholder never reached provider', api?.user_info?.username === REAL_USER);

  // 4) Stream with placeholder creds in the path -> relayed bytes.
  const sres = await fetch(`${BASE}/t/${token}/live/PLACEHOLDER/PLACEHOLDER/7.ts`);
  ok('stream: 200', sres.status === 200);
  ok('stream: full body relayed', (await sres.text()) === PAYLOAD);

  // 5) Range request -> 206 partial.
  const rres = await fetch(`${BASE}/t/${token}/live/x/x/7.ts`, { headers: { Range: 'bytes=0-3' } });
  ok('stream: Range -> 206', rres.status === 206);
  ok('stream: Range body is the slice', (await rres.text()) === PAYLOAD.slice(0, 4));

  // 6) M3U body is rewritten to hide the provider and blank the creds.
  const m3u = await fetch(`${BASE}/t/${token}/get.php?type=m3u`, { headers: { 'X-Forwarded-Host': 'api.example.com', 'X-Forwarded-Proto': 'https' } });
  const body = await m3u.text();
  ok('m3u: provider origin removed', !body.includes(`127.0.0.1:${upstream.address().port}`));
  ok('m3u: real credentials removed', !body.includes(REAL_USER) && !body.includes(REAL_PASS));
  ok('m3u: points back at the proxy', body.includes(`https://api.example.com/t/${token}/`));

  // 6b) Audio auto-align (VOD/series), with caching.
  const srt = '1\n00:00:05,000 --> 00:00:07,000\nHello\n';
  const al1 = await fetch(`${BASE}/t/${token}/align`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/movie/x/x/7.mkv', srt }) });
  ok('align: 200', al1.status === 200);
  ok('align: first run is a cache miss', al1.headers.get('x-align-cache') === 'miss');
  const aligned1 = await al1.text();
  ok('align: returns the aligned subtitle', aligned1.startsWith(srt) && aligned1.includes('aligned'));
  const al2 = await fetch(`${BASE}/t/${token}/align`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/movie/x/x/7.mkv', srt }) });
  ok('align: identical request is served from cache', al2.headers.get('x-align-cache') === 'hit');
  ok('align: cached body is identical (aligner not re-run)', (await al2.text()) === aligned1);
  ok('align: live paths refused', (await fetch(`${BASE}/t/${token}/align`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/live/x/x/7.ts', srt }) })).status === 400);
  ok('align: missing srt refused', (await fetch(`${BASE}/t/${token}/align`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/movie/x/x/7.mkv' }) })).status === 400);
  ok('align: GET not allowed', (await fetch(`${BASE}/t/${token}/align`)).status === 405);

  // 7) Unknown token refused.
  ok('unknown token -> 404', (await fetch(`${BASE}/t/not-a-real-token/player_api.php`)).status === 404);

  // 8) Admin requires the secret.
  ok('admin without secret -> 401', (await fetch(BASE + '/admin/tokens')).status === 401);
  const list = await (await fetch(BASE + '/admin/tokens', { headers: { 'X-Admin-Token': ADMIN } })).json();
  ok('admin list omits credentials', Array.isArray(list) && list[0] && !('pass' in list[0]) && !('user' in list[0]));

  // 9) Delete, then it stops working.
  ok('delete -> 200', (await fetch(`${BASE}/admin/tokens/${token}`, { method: 'DELETE', headers: { 'X-Admin-Token': ADMIN } })).status === 200);
  ok('deleted token -> 404', (await fetch(`${BASE}/t/${token}/player_api.php`)).status === 404);

  console.log(`\n${passed} passed, ${fail.length} failed`);
  process.exit(fail.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });

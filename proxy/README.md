# Matrix 8K streaming proxy

Fully hides the real IPTV provider from the viewer's device **and** from the network. Each device is
given only this proxy's address and an opaque token. The real server address, username and password
live on this server and never leave it. Every request — the Xtream API and the video streams
themselves — is relayed through here, so a WiFi network or ISP watching the box sees only HTTPS
traffic to your own domain, never the provider.

```
Fire Stick ──HTTPS──▶  api.yourdomain  ──▶  real provider
  (token only)          (this proxy,          (address + login
                         holds the login)       kept here)
```

## What it covers

- **Xtream Codes** — `player_api.php`, `xmltv.php`, `get.php`, and the `/live` `/movie` `/series`
  `/timeshift` stream paths. The placeholder username/password the app sends are swapped for the
  real ones here, in both the query string and the stream path.
- **M3U links** — `get.php` is relayed and the returned playlist is rewritten so its stream URLs
  point back through the proxy with the credentials blanked out.

Each token forwards only to its own fixed provider — this is **not** an open relay.

## Deploy (VPS with a domain)

You need a small VPS and a domain (or subdomain) pointed at it with an A record. Because every video
flows through this server, pick a plan with generous or unmetered bandwidth — at roughly 6 Mbit/s per
HD stream, 75 viewers can move several terabytes a month.

1. Point `api.yourdomain.com` at the VPS (DNS A record).
2. Copy this `proxy/` folder to the VPS.
3. Set your secret and domain:
   ```bash
   # in docker-compose.yml: ADMIN_TOKEN (openssl rand -hex 24) and PROXY_DOMAIN=api.yourdomain.com
   docker compose up -d --build
   ```
   Caddy fetches an HTTPS certificate automatically. Check it:
   ```bash
   curl https://api.yourdomain.com/health
   ```

Run without Docker: `ADMIN_TOKEN=... PORT=8091 node matrix-proxy.js` (put your own HTTPS in front).

## Mint a token for a provider

```bash
curl -X POST https://api.yourdomain.com/admin/tokens \
  -H "X-Admin-Token: <your ADMIN_TOKEN>" -H "Content-Type: application/json" \
  -d '{"name":"Provider A","type":"xtream","server":"http://realpanel.com:8080","user":"REALUSER","pass":"REALPASS"}'
# -> { "token": "AbC123…", "name": "Provider A", "type": "xtream" }
```

List tokens (credentials are never returned): `GET /admin/tokens`.
Remove one: `DELETE /admin/tokens/<token>`.

## Point a TV at it

In Matrix 8K Player add (or push from the admin panel) an **Xtream Codes** playlist with:

| Field | Value |
|---|---|
| Server address | `https://api.yourdomain.com/t/<token>` |
| Username | `x` (any value — the proxy injects the real one) |
| Password | `x` (any value) |

The box now stores only the proxy URL, the token and the placeholders — no real panel. (On the device
those are encrypted at rest and hidden in the edit screen too.)

## Automatic subtitle sync (VOD / series)

When a film or episode is played through the proxy, the app can line a downloaded subtitle up against
the stream's **audio** automatically (ffsubsync), fixing both offset and drift with no tapping. In the
app it's **Subtitles → Auto-sync to audio** (shown only for proxied VOD/series).

- `POST /t/<token>/align` with `{ "path": "/movie/x/x/123.mkv", "srt": "<raw srt>" }` → returns the
  corrected `.srt`. The proxy reads the title's audio from the provider and runs the aligner.
- **Cached per (title, subtitle):** each title aligns once, then every viewer reuses the result
  (`X-Align-Cache: hit`). Cache lives in `DATA_DIR/align`.
- Cost: no fees (ffsubsync + ffmpeg are free). The real cost is bandwidth — aligning a title reads its
  whole audio track (≈ one download of that file from the provider), once, then it's cached. CPU is
  minor. Tune `ALIGN_MAX_CONCURRENT` (default 1) and `ALIGN_TIMEOUT_MS` (default 180000).
- Live TV can't be auto-synced (no fixed file); use the app's two-point manual sync there.

## Honest limits

- The network still sees *that* the box talks to your domain — it just learns nothing about the
  provider, which is the point.
- You host and therefore trust this server; it sees all traffic by design.
- If a provider serves its streams from a **different** CDN host than its API, the M3U rewrite only
  covers the API host — tell me the provider and I'll extend it.
- MAC / Stalker portals aren't proxied yet (they authenticate by MAC in a cookie, not creds in the
  URL); they still get on-device encryption and URL masking from the app.

## API model

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness + token count |
| `GET /t/<token>/…` | Relay to the token's provider (creds swapped in) |
| `POST /t/<token>/align` | Audio-align a subtitle for a VOD/series title (cached) |
| `POST /admin/tokens` | Mint a token (needs `X-Admin-Token`) |
| `GET /admin/tokens` | List tokens without credentials |
| `DELETE /admin/tokens/<token>` | Remove a token |

Run the self-test: `node proxy/test.js`.

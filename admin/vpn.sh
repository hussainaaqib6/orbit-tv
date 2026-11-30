#!/bin/bash
# Matrix 8K VPN server. Run once as root on a new Ubuntu 22.04 / 24.04 server:
#
#   curl -sL hussainaaqib6.github.io/orbit-tv/vpn.sh | sudo bash
#
# It installs WireGuard with 250 ready-made VPN keys (one per TV) and tells the Matrix 8K admin page
# about itself, scrambled so only the admin page unlocked with the admin password can read it. The
# admin page then hands a key to each TV. Keys are made from one random secret kept on this server
# (/etc/matrix-vpn/seed) and shared only with the admin page. The server reports in every 30 minutes
# (how many TVs are connected, how busy it is). Running this again is safe: it keeps the same keys.
set -euo pipefail

SLOTS=250
PORT=51820
NET=10.66.66
DIR=/etc/matrix-vpn
# The admin password's public key (the same one the app holds).
ADMIN_BOX='Kv24F7VbooMFF76vslJ8coB+I8JB/NYvHP81HIjY2Fs='

say() { printf '\n\033[1;31m▶\033[0m %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Run this with sudo: curl -sL hussainaaqib6.github.io/orbit-tv/vpn.sh | sudo bash"; exit 1; }

say "Installing WireGuard…"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wireguard-tools iptables python3-nacl curl openssl cron >/dev/null

mkdir -p "$DIR" /etc/wireguard
chmod 700 "$DIR" /etc/wireguard
[ -s "$DIR/seed" ] || head -c 32 /dev/urandom | base64 > "$DIR/seed"
[ -s "$DIR/server.key" ] || wg genkey > "$DIR/server.key"
chmod 600 "$DIR/seed" "$DIR/server.key"
SERVER_PUB=$(wg pubkey < "$DIR/server.key")
SEEDHEX=$(base64 -d < "$DIR/seed" | od -An -v -tx1 | tr -d ' \n')
IP=$(curl -4 -s --max-time 10 https://api.ipify.org || true)
[ -n "$IP" ] || IP=$(hostname -I | awk '{print $1}')
IFACE=$(ip -4 route show default | awk '{print $5; exit}')

say "Making $SLOTS VPN keys…"
{
  echo "[Interface]"
  echo "Address = $NET.1/24"
  echo "ListenPort = $PORT"
  echo "PrivateKey = $(cat "$DIR/server.key")"
  echo "PostUp = iptables -t nat -A POSTROUTING -s $NET.0/24 -o $IFACE -j MASQUERADE; iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
  echo "PostDown = iptables -t nat -D POSTROUTING -s $NET.0/24 -o $IFACE -j MASQUERADE; iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
  for n in $(seq 1 "$SLOTS"); do
    # Each TV's key: HMAC-SHA256(seed, "matrix8k-peer-N"); the admin page works out the same key.
    PRIV=$(printf 'matrix8k-peer-%d' "$n" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$SEEDHEX" -binary | base64)
    echo
    echo "[Peer]"
    echo "PublicKey = $(echo "$PRIV" | wg pubkey)"
    echo "AllowedIPs = $NET.$((n + 1))/32"
  done
} > /etc/wireguard/wg0.conf
chmod 600 /etc/wireguard/wg0.conf

say "Starting the VPN…"
cat > /etc/sysctl.d/99-matrix-vpn.conf <<EOF
net.ipv4.ip_forward = 1
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 7500000
net.core.wmem_max = 7500000
EOF
sysctl -q -p /etc/sysctl.d/99-matrix-vpn.conf || true
if command -v ufw >/dev/null && ufw status | grep -q active; then
  ufw allow "$PORT/udp" >/dev/null
  sed -i 's/^DEFAULT_FORWARD_POLICY=.*/DEFAULT_FORWARD_POLICY="ACCEPT"/' /etc/default/ufw
  ufw reload >/dev/null
fi
systemctl enable -q wg-quick@wg0
systemctl restart wg-quick@wg0

cat > "$DIR/info.json" <<EOF
{"endpoint":"$IP:$PORT","serverPub":"$SERVER_PUB","seed":"$(cat "$DIR/seed")","slots":$SLOTS,"net":"$NET","dns":"1.1.1.1, 1.0.0.1"}
EOF
chmod 600 "$DIR/info.json"

# Reporting in to the admin page.
cat > /usr/local/bin/matrix-vpn-report <<'PY'
#!/usr/bin/env python3
import base64, hashlib, json, os, subprocess, time, urllib.request
import nacl.public, nacl.utils
ADMIN_BOX = 'Kv24F7VbooMFF76vslJ8coB+I8JB/NYvHP81HIjY2Fs='
info = json.load(open('/etc/matrix-vpn/info.json'))
now = time.time()
def wg(*a):
    return subprocess.run(['wg', 'show', 'wg0', *a], capture_output=True, text=True).stdout.split('\n')
active = sum(1 for l in wg('latest-handshakes') if l.strip() and 0 < now - int(l.split()[1]) < 300)
rx = tx = 0
for l in wg('transfer'):
    p = l.split()
    if len(p) == 3: rx += int(p[1]); tx += int(p[2])
msg = dict(info, kind='vpn-server', active=active, rx=rx, tx=tx, load=float(open('/proc/loadavg').read().split()[0]),
           cpus=os.cpu_count(), at=int(now * 1000))
eph = nacl.public.PrivateKey.generate()
nonce = nacl.utils.random(24)
ct = nacl.public.Box(eph, nacl.public.PublicKey(base64.b64decode(ADMIN_BOX))).encrypt(json.dumps(msg).encode(), nonce).ciphertext
body = 'm8kR1:' + base64.b64encode(bytes(eph.public_key) + nonce + ct).decode()
topic = 'm8k-a-' + hashlib.sha256(('matrix8k:admin:' + ADMIN_BOX).encode()).hexdigest()[:28]
urllib.request.urlopen(urllib.request.Request('https://ntfy.sh/' + topic, data=body.encode(), method='POST'), timeout=20)
PY
chmod 700 /usr/local/bin/matrix-vpn-report
cat > /etc/cron.d/matrix-vpn <<EOF
*/30 * * * * root /usr/local/bin/matrix-vpn-report >/dev/null 2>&1
@reboot root sleep 60; /usr/local/bin/matrix-vpn-report >/dev/null 2>&1
EOF
systemctl enable -q cron 2>/dev/null || true
systemctl restart cron 2>/dev/null || true
/usr/local/bin/matrix-vpn-report && REPORTED=yes || REPORTED=no

say "Done."
echo "  VPN server: $IP:$PORT ($(wg show wg0 peers | wc -l) TV keys ready)"
if [ "$REPORTED" = yes ]; then
  echo "  Your admin page will show it under TVs within a minute (unlock it and press Refresh)."
else
  echo "  Couldn't reach the admin page's relay just now; it will try again within 30 minutes."
fi

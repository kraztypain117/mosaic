#!/usr/bin/env bash
# Install Mosaic as a systemd service on Linux.
#
#   sudo ./deploy/install.sh [path/to/mosaic-server] [path/to/client/dist]
#
# Defaults to the release build in this repository. Safe to re-run for upgrades:
# your config (/etc/mosaic) and data (/var/lib/mosaic) are kept.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${1:-$REPO/server/target/release/mosaic-server}"
CLIENT="${2:-$REPO/client/dist}"

[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)." >&2; exit 1; }
[[ -x "$BIN" ]] || { echo "Server binary not found at $BIN. Build it: (cd server && cargo build --release)" >&2; exit 1; }
[[ -f "$CLIENT/index.html" ]] || { echo "Web client not found at $CLIENT. Build it: (cd client && npm ci && npm run build)" >&2; exit 1; }

id mosaic &>/dev/null || useradd --system --home /var/lib/mosaic --shell /usr/sbin/nologin mosaic
install -d -o mosaic -g mosaic -m 750 /var/lib/mosaic
install -d -m 755 /etc/mosaic /opt/mosaic

install -m 755 "$BIN" /opt/mosaic/mosaic-server
rm -rf /opt/mosaic/client && cp -r "$CLIENT" /opt/mosaic/client

if [[ ! -f /etc/mosaic/mosaic.toml ]]; then
  PUBLIC_IP="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
  cat > /etc/mosaic/mosaic.toml <<CONF
# Mosaic server configuration — see README for every option.
bind = "127.0.0.1:8080"          # put Caddy/nginx with HTTPS in front (deploy/Caddyfile)
instance_name = "Mosaic"
data_dir = "/var/lib/mosaic"
client_dir = "/opt/mosaic/client"
registration = "invite"          # open | invite | closed
allow_space_creation = true
max_upload_mb = 25

# Voice & video: one UDP port, reachable by clients at public_ip.
media_port = 50000
${PUBLIC_IP:+public_ip = \"$PUBLIC_IP\"}

# tenor_api_key = "..."          # optional: enables GIF search
CONF
  echo "Wrote /etc/mosaic/mosaic.toml${PUBLIC_IP:+ (public_ip = $PUBLIC_IP)}"
fi

install -m 644 "$REPO/deploy/mosaic.service" /etc/systemd/system/mosaic.service
systemctl daemon-reload
systemctl enable --now mosaic
systemctl restart mosaic

cat <<MSG

Mosaic is running:  systemctl status mosaic   ·   logs: journalctl -u mosaic -f

Next steps:
  1. Open the firewall:  TCP 80 + 443 (web), UDP 50000 (voice/video)
       e.g.  ufw allow 80,443/tcp && ufw allow 50000/udp
  2. Set up HTTPS with Caddy (simplest):  see deploy/Caddyfile
  3. Visit your domain and create the first account — it becomes the owner.
MSG

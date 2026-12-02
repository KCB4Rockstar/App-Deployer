#!/usr/bin/env bash
# Installs or updates vec-agent as a systemd service. Served by the control plane, which fills in its own URL.
#   curl -fsSL __CONTROL_PLANE__/agent/install.sh | sudo bash -s -- --token <token>
set -euo pipefail

CONTROL_PLANE="__CONTROL_PLANE__"
TOKEN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$TOKEN" ] || { echo "missing --token" >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required" >&2; exit 1; }

case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
curl -fsSL "$CONTROL_PLANE/agent/download/$ARCH" -o "$tmp"
install -m 0755 "$tmp" /usr/local/bin/vec-agent

WS_URL="$(printf '%s' "$CONTROL_PLANE" | sed 's#^http#ws#')/agent/ws"
install -d -m 0700 /etc/vec-agent
umask 077
printf '{"url":"%s","token":"%s"}\n' "$WS_URL" "$TOKEN" > /etc/vec-agent/config.json

cat > /etc/systemd/system/vec-agent.service <<'UNIT'
[Unit]
Description=VEC Deploy agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/vec-agent run
Restart=always
RestartSec=5
# Root is needed to read every user's pm2 list and the nginx config. Phase 1 only reads.
User=root
NoNewPrivileges=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable vec-agent >/dev/null
systemctl restart vec-agent
echo "vec-agent $(/usr/local/bin/vec-agent version) installed and connecting to $WS_URL"
echo "Logs: journalctl -u vec-agent -f"

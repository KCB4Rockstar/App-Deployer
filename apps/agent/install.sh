#!/usr/bin/env bash
# Installs or updates vec-agent as a systemd service. Served by the control plane, which fills in its own URL.
#   curl -fsSL __CONTROL_PLANE__/agent/install.sh | sudo bash -s -- --token <token>
#   curl -fsSL __CONTROL_PLANE__/agent/install.sh | sudo bash          (update an installed agent)
set -euo pipefail

CONTROL_PLANE="__CONTROL_PLANE__"
TOKEN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
# Without --token this updates an installed agent and keeps its existing config.
if [ -z "$TOKEN" ] && [ ! -f /etc/vec-agent/config.json ]; then
  echo "missing --token (needed for a first install)" >&2; exit 2
fi
command -v systemctl >/dev/null || { echo "systemd is required" >&2; exit 1; }

case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
curl -fsSL "$CONTROL_PLANE/agent/download/$ARCH" -o "$tmp"
# Swap the binary with a rename, which works while the old one is running.
install -m 0755 "$tmp" /usr/local/bin/.vec-agent.new
mv -f /usr/local/bin/.vec-agent.new /usr/local/bin/vec-agent

WS_URL="$(printf '%s' "$CONTROL_PLANE" | sed 's#^http#ws#')/agent/ws"
if [ -n "$TOKEN" ]; then
  install -d -m 0700 /etc/vec-agent
  umask 077
  printf '{"url":"%s","token":"%s"}\n' "$WS_URL" "$TOKEN" > /etc/vec-agent/config.json
fi

cat > /etc/systemd/system/vec-agent.service <<'UNIT'
[Unit]
Description=VEC Deploy agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/vec-agent run
Restart=always
RestartSec=5
# Stop only the agent on a restart: a pm2 daemon it happened to start must keep running with its apps.
KillMode=process
# Root, unsandboxed: the agent reads every user's pm2 list and the nginx config, runs the setup steps built into it
# (apt, Docker, Caddy) and replaces its own binary when updated from the dashboard. It only runs its typed commands.
User=root

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable vec-agent >/dev/null
systemctl restart vec-agent
echo "vec-agent $(/usr/local/bin/vec-agent version) installed and connecting to $WS_URL"
echo "Logs: journalctl -u vec-agent -f"

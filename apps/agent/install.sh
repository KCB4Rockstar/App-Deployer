#!/usr/bin/env bash
# Installs or updates deployer-agent as a systemd service. Served by the control plane, which fills in its own URL.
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
if [ -z "$TOKEN" ] && [ ! -f /etc/deployer-agent/config.json ]; then
  echo "missing --token (needed for a first install)" >&2; exit 2
fi
command -v systemctl >/dev/null || { echo "systemd is required" >&2; exit 1; }

case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

# The download continues where it stopped: a site on a slow link (a few KB/s) can take a quarter of an hour for the
# agent, and a long connection may be cut on the way. Kept in /var/tmp, so running this again continues it too. The
# result is checked against the checksum the dashboard publishes for it.
URL="$CONTROL_PLANE/agent/download/$ARCH"
WANT="$(curl -fsSL --retry 5 "$CONTROL_PLANE/agent/sha256/$ARCH" | tr -d '[:space:]')"
printf '%s' "$WANT" | grep -Eq '^[0-9a-f]{64}$' || { echo "the dashboard didn't give a checksum for the agent ($CONTROL_PLANE/agent/sha256/$ARCH)" >&2; exit 1; }
PART="/var/tmp/deployer-agent-$ARCH.download"
matches() { [ -f "$PART" ] && [ "$(sha256sum "$PART" | cut -d' ' -f1)" = "$WANT" ]; }
PROGRESS="-sS"
[ -t 2 ] && PROGRESS="-#"
echo "Downloading deployer-agent ($ARCH)..."
for round in 1 2; do
  for try in $(seq 1 60); do
    matches && break
    if curl -fL -C - --connect-timeout 30 --speed-limit 1 --speed-time 120 $PROGRESS -o "$PART" "$URL"; then
      break
    fi
    matches && break
    echo "The download was interrupted; continuing in 10 seconds (try $try of 60)..." >&2
    sleep 10
  done
  matches && break
  # Doesn't match: a new agent was published mid-download, or the file was damaged. Start it once more from zero.
  rm -f "$PART"
  [ "$round" -eq 1 ] && echo "The download didn't match its checksum; downloading it again from the start." >&2
done
matches || { echo "couldn't download the agent completely; run this command again (it continues where it stopped)" >&2; exit 1; }
# Swap the binary with a rename, which works while the old one is running.
install -m 0755 "$PART" /usr/local/bin/.deployer-agent.new
mv -f /usr/local/bin/.deployer-agent.new /usr/local/bin/deployer-agent
rm -f "$PART"

WS_URL="$(printf '%s' "$CONTROL_PLANE" | sed 's#^http#ws#')/agent/ws"
if [ -n "$TOKEN" ]; then
  install -d -m 0700 /etc/deployer-agent
  umask 077
  printf '{"url":"%s","token":"%s"}\n' "$WS_URL" "$TOKEN" > /etc/deployer-agent/config.json
fi

cat > /etc/systemd/system/deployer-agent.service <<'UNIT'
[Unit]
Description=App Deployer agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/deployer-agent run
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
systemctl enable deployer-agent >/dev/null
systemctl restart deployer-agent
echo "deployer-agent $(/usr/local/bin/deployer-agent version) installed and connecting to $WS_URL"
echo "Logs: journalctl -u deployer-agent -f"

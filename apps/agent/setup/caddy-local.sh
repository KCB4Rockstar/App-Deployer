#!/usr/bin/env bash
# Caddy for a machine at a client's site. The tunnel brings its traffic here, so Caddy listens on 127.0.0.1:8090 only,
# plain HTTP (the tunnel's server holds the certificates), and nginx keeps ports 80 and 443 for what it serves today.
# It runs on the host's network so it reaches each app on its own port of this machine (see the agent's hostmode.go).
# The agent configures it through Caddy's admin API on a unix socket, never on the network. Safe to run again.
set -euo pipefail

PORT=8090
command -v docker >/dev/null || { echo "Docker isn't installed. Run the Docker step first." >&2; exit 1; }
# Server folders (/srv, /var/www, /mnt, /media) are mounted read-only at /host/... for virtual directories: a URL path
# of an app served from a folder on the server (see the agent's virtualdirs.go).
HOST_DIRS=()
for d in /srv /var/www /mnt /media; do
  if [ -d "$d" ]; then HOST_DIRS+=(-v "$d:/host$d:ro,rslave"); fi
done
has_host_dirs() { docker inspect -f '{{range .Mounts}}{{.Destination}} {{end}}' deployer-caddy 2>/dev/null | grep -q '/host/'; }

mode=$(docker inspect -f '{{.HostConfig.NetworkMode}} {{.State.Running}}' deployer-caddy 2>/dev/null || true)
if [ "$mode" = "host true" ] && has_host_dirs; then
  echo "Caddy is already running on 127.0.0.1:$PORT."
  install -d -m 0755 /opt/deployer && touch /opt/deployer/hostnet
  exit 0
fi
case "$mode" in
  deployer*) echo "This machine already runs the cloud-server Caddy (deployer-caddy on ports 80/443); leaving it alone." >&2; exit 1 ;;
esac

# Caddy running from before the server folders were mounted holds the port itself; it's replaced below.
if [ "$mode" != "host true" ] && ss -ltnH "sport = :$PORT" | grep -q .; then
  echo "Port $PORT is already in use, so Caddy can't start:" >&2
  ss -ltnpH "sport = :$PORT" >&2
  exit 1
fi

install -d -m 0755 /opt/deployer /opt/deployer/caddy /opt/deployer/frontends
install -d -m 0700 /opt/deployer/caddy/run
if [ ! -f /opt/deployer/caddy/caddy.json ]; then
  echo "==> Writing the starting Caddy config (no sites yet)"
  cat >/opt/deployer/caddy/caddy.json <<JSON
{
  "admin": {"listen": "unix//run/caddy/admin.sock"},
  "apps": {"http": {"servers": {"deployer": {"listen": ["127.0.0.1:$PORT"], "automatic_https": {"disable": true}, "routes": []}}}}
}
JSON
fi

echo "==> Pulling caddy:2"
docker pull -q caddy:2
docker rm -f deployer-caddy >/dev/null 2>&1 || true
# The old Caddy's socket is left behind; the wait below must see the new one answer.
rm -f /opt/deployer/caddy/run/admin.sock
# A Caddy from before the server folders were mounted is started again here; --resume brings its routes back.

echo "==> Starting deployer-caddy on 127.0.0.1:$PORT"
# --resume: after the first start, Caddy reloads the last config the agent pushed rather than the empty one above.
docker run -d --name deployer-caddy --restart unless-stopped --network host \
  -v /opt/deployer/caddy/caddy.json:/etc/caddy/caddy.json:ro \
  -v /opt/deployer/caddy/run:/run/caddy \
  -v /opt/deployer/frontends:/srv/frontends:ro \
  "${HOST_DIRS[@]}" \
  -v deployer_caddy_data:/data \
  -v deployer_caddy_config:/config \
  caddy:2 caddy run --config /etc/caddy/caddy.json --resume >/dev/null

for _ in $(seq 1 30); do
  curl -fsS --unix-socket /opt/deployer/caddy/run/admin.sock http://localhost/config/ >/dev/null 2>&1 && break
  sleep 1
done
if curl -fsS --unix-socket /opt/deployer/caddy/run/admin.sock http://localhost/config/ >/dev/null; then
  touch /opt/deployer/hostnet
  echo "Caddy is up on 127.0.0.1:$PORT and its admin API answers."
else
  echo "Caddy started, but its admin API didn't answer. Check: docker logs deployer-caddy" >&2
  exit 1
fi

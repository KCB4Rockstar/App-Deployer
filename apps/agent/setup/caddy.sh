#!/usr/bin/env bash
# Runs Caddy in Docker on ports 80 and 443. It issues and renews a certificate for every hostname a deployment adds,
# replacing nginx + certbot. The agent configures it through Caddy's admin API on a unix socket, which is never
# exposed on the network. Safe to run again.
set -euo pipefail

command -v docker >/dev/null || { echo "Docker isn't installed. Run the Docker step first." >&2; exit 1; }
# Server folders (/srv, /var/www, /mnt, /media) are mounted read-only at /host/... for virtual directories: a URL path
# of an app served from a folder on the server (see the agent's virtualdirs.go).
HOST_DIRS=()
for d in /srv /var/www /mnt /media; do
  if [ -d "$d" ]; then HOST_DIRS+=(-v "$d:/host$d:ro,rslave"); fi
done
has_host_dirs() { docker inspect -f '{{range .Mounts}}{{.Destination}} {{end}}' deployer-caddy 2>/dev/null | grep -q '/host/'; }

running=$(docker inspect -f '{{.State.Running}}' deployer-caddy 2>/dev/null || true)
if [ "$running" = "true" ] && has_host_dirs; then
  echo "Caddy is already running."
  exit 0
fi

# Caddy running from before the server folders were mounted holds the ports itself; it's replaced below.
for port in 80 443; do
  if [ "$running" != "true" ] && ss -ltnH "sport = :$port" | grep -q .; then
    echo "Port $port is already in use, so Caddy can't start:" >&2
    ss -ltnpH "sport = :$port" >&2
    exit 1
  fi
done

install -d -m 0755 /opt/deployer/caddy /opt/deployer/frontends
install -d -m 0700 /opt/deployer/caddy/run
if [ ! -f /opt/deployer/caddy/caddy.json ]; then
  echo "==> Writing the starting Caddy config (no sites yet)"
  cat >/opt/deployer/caddy/caddy.json <<'JSON'
{
  "admin": {"listen": "unix//run/caddy/admin.sock"},
  "apps": {"http": {"servers": {"deployer": {"listen": [":443"], "routes": []}}}}
}
JSON
fi

echo "==> Pulling caddy:2"
docker pull -q caddy:2
docker rm -f deployer-caddy >/dev/null 2>&1 || true
# The old Caddy's socket is left behind; the wait below must see the new one answer.
rm -f /opt/deployer/caddy/run/admin.sock
# A Caddy from before the server folders were mounted is started again here; --resume brings its routes back.

echo "==> Starting deployer-caddy"
# --resume: after the first start, Caddy reloads the last config the agent pushed rather than the empty one above.
docker run -d --name deployer-caddy --restart unless-stopped --network deployer \
  -p 80:80 -p 443:443 -p 443:443/udp \
  -v /opt/deployer/caddy/caddy.json:/etc/caddy/caddy.json:ro \
  -v /opt/deployer/caddy/run:/run/caddy \
  -v /opt/deployer/frontends:/srv/frontends:ro \
  "${HOST_DIRS[@]}" \
  -v deployer_caddy_data:/data \
  -v deployer_caddy_config:/config \
  caddy:2 caddy run --config /etc/caddy/caddy.json --resume

for _ in $(seq 1 30); do
  curl -fsS --unix-socket /opt/deployer/caddy/run/admin.sock http://localhost/config/ >/dev/null 2>&1 && break
  sleep 1
done
docker ps --filter name=deployer-caddy --format '{{.Names}}: {{.Status}}'
if curl -fsS --unix-socket /opt/deployer/caddy/run/admin.sock http://localhost/config/ >/dev/null; then
  echo "Caddy's admin API is reachable."
else
  echo "Caddy started, but its admin API didn't answer. Check: docker logs deployer-caddy" >&2
  exit 1
fi

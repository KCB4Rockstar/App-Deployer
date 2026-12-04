#!/usr/bin/env bash
# Caddy for a machine at a client's site. The tunnel brings its traffic here, so Caddy listens on 127.0.0.1:8090 only,
# plain HTTP (the tunnel's server holds the certificates), and nginx keeps ports 80 and 443 for what it serves today.
# It runs on the host's network so it reaches each app on its own port of this machine (see the agent's hostmode.go).
# The agent configures it through Caddy's admin API on a unix socket, never on the network. Safe to run again.
set -euo pipefail

PORT=8090
command -v docker >/dev/null || { echo "Docker isn't installed. Run the Docker step first." >&2; exit 1; }

mode=$(docker inspect -f '{{.HostConfig.NetworkMode}} {{.State.Running}}' vec-caddy 2>/dev/null || true)
if [ "$mode" = "host true" ]; then
  echo "Caddy is already running on 127.0.0.1:$PORT."
  install -d -m 0755 /opt/vec && touch /opt/vec/hostnet
  exit 0
fi
case "$mode" in
  vec*) echo "This machine already runs the cloud-server Caddy (vec-caddy on ports 80/443); leaving it alone." >&2; exit 1 ;;
esac

if ss -ltnH "sport = :$PORT" | grep -q .; then
  echo "Port $PORT is already in use, so Caddy can't start:" >&2
  ss -ltnpH "sport = :$PORT" >&2
  exit 1
fi

install -d -m 0755 /opt/vec /opt/vec/caddy /opt/vec/frontends
install -d -m 0700 /opt/vec/caddy/run
if [ ! -f /opt/vec/caddy/caddy.json ]; then
  echo "==> Writing the starting Caddy config (no sites yet)"
  cat >/opt/vec/caddy/caddy.json <<JSON
{
  "admin": {"listen": "unix//run/caddy/admin.sock"},
  "apps": {"http": {"servers": {"vec": {"listen": ["127.0.0.1:$PORT"], "automatic_https": {"disable": true}, "routes": []}}}}
}
JSON
fi

echo "==> Pulling caddy:2"
docker pull -q caddy:2
docker rm -f vec-caddy >/dev/null 2>&1 || true

echo "==> Starting vec-caddy on 127.0.0.1:$PORT"
# --resume: after the first start, Caddy reloads the last config the agent pushed rather than the empty one above.
docker run -d --name vec-caddy --restart unless-stopped --network host \
  -v /opt/vec/caddy/caddy.json:/etc/caddy/caddy.json:ro \
  -v /opt/vec/caddy/run:/run/caddy \
  -v /opt/vec/frontends:/srv/frontends:ro \
  -v vec_caddy_data:/data \
  -v vec_caddy_config:/config \
  caddy:2 caddy run --config /etc/caddy/caddy.json --resume >/dev/null

for _ in $(seq 1 15); do
  [ -S /opt/vec/caddy/run/admin.sock ] && break
  sleep 1
done
if curl -fsS --unix-socket /opt/vec/caddy/run/admin.sock http://localhost/config/ >/dev/null; then
  touch /opt/vec/hostnet
  echo "Caddy is up on 127.0.0.1:$PORT and its admin API answers."
else
  echo "Caddy started, but its admin API didn't answer. Check: docker logs vec-caddy" >&2
  exit 1
fi

#!/usr/bin/env bash
# Meilisearch for the dashboard's deployments on a machine at a client's site: on the host's network at
# 127.0.0.1:7701 (a pm2 Meilisearch may already hold 7700; this one is separate and doesn't touch it). The master key
# is generated here and stays in /opt/deployer/meili (mode 600). Each deployment gets its own key, limited to its own
# index, made at deploy time. Safe to run again.
set -euo pipefail

IMAGE=getmeili/meilisearch:v1.10
DIR=/opt/deployer/meili
ADDR=127.0.0.1:7701

command -v docker >/dev/null || { echo "Docker isn't installed. Run the Docker step first." >&2; exit 1; }

mode=$(docker inspect -f '{{.HostConfig.NetworkMode}} {{.State.Running}}' deployer-meili 2>/dev/null || true)
if [ "$mode" = "host true" ]; then
  echo "Meilisearch is already running on $ADDR."
  install -d -m 0755 /opt/deployer && touch /opt/deployer/hostnet
  exit 0
fi
case "$mode" in
  deployer*) echo "This machine already runs the cloud-server Meilisearch (deployer-meili on the deployer network); leaving it alone." >&2; exit 1 ;;
esac

if ss -ltnH "sport = :7701" | grep -q .; then
  echo "Port 7701 is already in use, so Meilisearch can't start:" >&2
  ss -ltnpH "sport = :7701" >&2
  exit 1
fi

install -d -m 0700 "$DIR"
if [ ! -s "$DIR/meili.env" ]; then
  echo "==> Generating the master key (kept in $DIR/meili.env)"
  umask 077
  key=$(head -c 32 /dev/urandom | base64 | tr -d '/+=\n')
  {
    echo "MEILI_MASTER_KEY=$key"
    echo "MEILI_ENV=production"
    echo "MEILI_NO_ANALYTICS=true"
    echo "MEILI_MAX_INDEXING_MEMORY=256Mb"
  } >"$DIR/meili.env"
  chmod 600 "$DIR/meili.env"
fi

echo "==> Pulling $IMAGE"
docker pull -q "$IMAGE"
docker rm -f deployer-meili >/dev/null 2>&1 || true

echo "==> Starting deployer-meili on $ADDR"
docker run -d --name deployer-meili --restart unless-stopped --network host \
  --env-file "$DIR/meili.env" -e MEILI_HTTP_ADDR="$ADDR" \
  --memory 512m \
  -v deployer_meili_data:/meili_data \
  "$IMAGE" >/dev/null

for _ in $(seq 1 30); do
  if curl -fsS "http://$ADDR/health" >/dev/null 2>&1; then
    install -d -m 0755 /opt/deployer && touch /opt/deployer/hostnet
    echo "Meilisearch is up: $(curl -fsS "http://$ADDR/health")"
    exit 0
  fi
  sleep 1
done
echo "Meilisearch started but didn't answer. Check: docker logs deployer-meili" >&2
exit 1

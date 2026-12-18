#!/usr/bin/env bash
# Runs one Meilisearch (deployer-meili) on the deployer network for every deployment on this server. It isn't published on
# any host port; containers reach it as http://deployer-meili:7700 and the agent through the network. The master key is
# generated here and stays in /opt/deployer/meili (mode 600). Each deployment gets its own key, limited to its own index,
# which the agent creates at deploy time. Safe to run again.
set -euo pipefail

IMAGE=getmeili/meilisearch:v1.10
DIR=/opt/deployer/meili

command -v docker >/dev/null || { echo "Docker isn't installed. Run the Docker step first." >&2; exit 1; }
docker network inspect deployer >/dev/null 2>&1 || { echo "The deployer network is missing. Run the Docker step first." >&2; exit 1; }

if [ "$(docker inspect -f '{{.State.Running}}' deployer-meili 2>/dev/null || true)" = "true" ]; then
  echo "Meilisearch is already running."
  exit 0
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

echo "==> Starting deployer-meili"
docker run -d --name deployer-meili --restart unless-stopped --network deployer \
  --env-file "$DIR/meili.env" \
  --memory 768m \
  -v deployer_meili_data:/meili_data \
  "$IMAGE" >/dev/null

ip=""
for _ in $(seq 1 30); do
  ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "deployer").IPAddress}}' deployer-meili 2>/dev/null || true)
  if [ -n "$ip" ] && curl -fsS "http://$ip:7700/health" >/dev/null 2>&1; then
    echo "Meilisearch is up: $(curl -fsS "http://$ip:7700/health")"
    exit 0
  fi
  sleep 1
done
echo "Meilisearch started but didn't answer. Check: docker logs deployer-meili" >&2
exit 1

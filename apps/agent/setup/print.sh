#!/usr/bin/env bash
# The libraries and fonts the print service's headless browser needs, for backends run by pm2 on this machine.
# (A backend in a container gets them from its image instead.) Only installs packages; restarts nothing.
#
# Ubuntu 24.04 and later renamed some of them with a t64 suffix (libasound2 -> libasound2t64); the old name is then
# only a virtual package, so each is installed under whichever name this release has.
set -euo pipefail

pkgs="libgbm1 libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 libasound2 libxshmfence1 fonts-liberation fonts-dejavu-core"

# A broken source added by something else (a re-keyed Webmin repository, say) makes `apt-get update` fail as a whole,
# though Ubuntu's own sources loaded fine. Warn and carry on; each package is checked below.
if ! apt-get update; then
  echo "! apt-get update reported a problem with a package source (above). Carrying on: this step only needs" >&2
  echo "  Ubuntu's own sources. Any other broken source is left as it is, for a person to fix." >&2
fi

has_candidate() {
  local c
  c=$(LC_ALL=C apt-cache policy "$1" 2>/dev/null | awk '/Candidate:/ {print $2}')
  [ -n "$c" ] && [ "$c" != "(none)" ]
}

install=()
for p in $pkgs; do
  if has_candidate "$p"; then
    install+=("$p")
  elif has_candidate "${p}t64"; then
    install+=("${p}t64")
  else
    echo "No package $p (or ${p}t64) in this release's sources." >&2
    exit 1
  fi
done

apt-get install -y --no-install-recommends "${install[@]}"
echo "Installed: ${install[*]}"

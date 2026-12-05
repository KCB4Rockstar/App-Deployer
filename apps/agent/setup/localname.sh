#!/usr/bin/env bash
# Gives this machine a name people on the site's network can use instead of its address: <name>.local, answered by
# avahi (mDNS). Useful where the machine has no fixed address. Run with VEC_NAME set (checked by the agent).
# Renames the machine only when the name differs; restarts nothing but avahi itself.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
NAME="${VEC_NAME:?}"

current=$(hostname)
if [ "$NAME" != "$current" ]; then
  echo "==> Renaming the machine from $current to $NAME"
  hostnamectl set-hostname "$NAME"
  # Ubuntu maps its own name to 127.0.1.1 so sudo and others can look it up.
  if grep -qE '^127\.0\.1\.1[[:space:]]' /etc/hosts; then
    sed -i -E "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1\t$NAME/" /etc/hosts
  else
    printf '127.0.1.1\t%s\n' "$NAME" >>/etc/hosts
  fi
else
  echo "The machine is already named $NAME"
fi

if ! command -v avahi-daemon >/dev/null; then
  echo "==> Installing avahi-daemon (answers $NAME.local on the site's network)"
  if ! apt-get update; then
    echo "! apt-get update reported a problem with a package source (above). Carrying on: only Ubuntu's own sources are needed." >&2
  fi
  apt-get install -y --no-install-recommends avahi-daemon
fi
systemctl enable avahi-daemon >/dev/null 2>&1 || true
systemctl restart avahi-daemon # picks up the name

# mDNS questions arrive on UDP 5353; let them through if ufw is on. (awk reads all of ufw's output, unlike grep -q.)
if command -v ufw >/dev/null && ufw status 2>/dev/null | awk '/^Status: active/ {on=1} END {exit !on}'; then
  ufw allow 5353/udp comment 'mDNS: answers <name>.local' >/dev/null
  echo "Let mDNS (UDP 5353) through ufw"
fi

if [ "$(systemctl is-active avahi-daemon)" = "active" ]; then
  echo "This machine now answers as $NAME.local on the site's network."
else
  echo "avahi-daemon didn't start; check: systemctl status avahi-daemon" >&2
  exit 1
fi

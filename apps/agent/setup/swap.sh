#!/usr/bin/env bash
# Adds a 2 GB swap file so a deploy on a 2 GB droplet isn't killed for memory. Safe to run again.
set -euo pipefail

if [ -n "$(swapon --noheadings)" ]; then
  echo "Swap is already on:"
  swapon --show
  exit 0
fi

# A /swapfile left from before is reused if it works, and never overwritten if it doesn't.
if [ -e /swapfile ]; then
  if swapon /swapfile 2>/dev/null; then
    echo "Turned on the existing /swapfile."
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
    swapon --show
    exit 0
  fi
  echo "/swapfile already exists but isn't a usable swap file. Nothing was changed." >&2
  exit 1
fi

avail_kb=$(df --output=avail -k / | tail -1 | tr -d ' ')
if [ "$avail_kb" -lt $((6 * 1024 * 1024)) ]; then
  echo "Less than 6 GB free on /, so no swap file was added." >&2
  exit 1
fi

echo "==> Creating /swapfile (2 GB)"
fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab

echo "==> Preferring RAM over swap (vm.swappiness=10)"
echo 'vm.swappiness=10' >/etc/sysctl.d/60-deployer-swap.conf
sysctl -q -p /etc/sysctl.d/60-deployer-swap.conf

swapon --show

#!/usr/bin/env bash
# Ubuntu's automatic updates install security fixes every day, then restart any service still using an updated
# library (needrestart). For pm2 that means every app on the server stops and starts again, at a random time of day;
# for Docker, every container. This keeps the updates but leaves those restarts to a person.
#
# Changes one file (/etc/needrestart/conf.d/90-deployer.conf) and restarts nothing.
set -euo pipefail

if [ ! -d /etc/needrestart ]; then
  echo "needrestart isn't installed here, so automatic updates don't restart services. Nothing to do."
  exit 0
fi
conf=/etc/needrestart/conf.d/90-deployer.conf
install -d -m 0755 /etc/needrestart/conf.d
cat >"$conf" <<'NR'
# Written by App Deployer: updates install, but these are restarted by a person, never automatically.
$nrconf{override_rc}{qr(^docker)} = 0;
$nrconf{override_rc}{qr(^containerd)} = 0;
$nrconf{override_rc}{qr(^pm2-)} = 0;
NR
echo "Automatic updates will no longer restart Docker, containerd or pm2 ($conf)."

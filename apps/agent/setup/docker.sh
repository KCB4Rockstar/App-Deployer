#!/usr/bin/env bash
# Installs Docker Engine and the compose plugin from Docker's own apt repository, turns on log rotation, and creates
# the `vec` network and /opt/vec folders that deployments use.
#
# Safe to run again, and safe on a droplet that already runs other things:
#   - an existing Docker is never reinstalled or replaced, whatever it was installed from
#   - running containers are never restarted (live-restore is turned on with a reload, which keeps them running)
#   - if adding Docker's apt repository fails, it is removed again, so the server's apt is left as it was
#   - apt waits for unattended-upgrades (busy on a new droplet's first boot) instead of failing
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
APT=(apt-get -q -y -o DPkg::Lock::Timeout=600)
REPO_LIST=/etc/apt/sources.list.d/docker.list

remove_repo_unless_installed() {
  if ! command -v docker >/dev/null; then
    rm -f "$REPO_LIST"
    echo "Removed Docker's apt repository again, so apt is as it was." >&2
  fi
}

had_docker=""
if command -v docker >/dev/null; then had_docker=1; fi

if [ -n "$had_docker" ]; then
  echo "Docker is already installed: $(docker --version)"
  if ! docker compose version >/dev/null 2>&1; then
    if dpkg -s docker-ce >/dev/null 2>&1 && [ -f "$REPO_LIST" ]; then
      echo "==> Adding the compose plugin"
      "${APT[@]}" update
      "${APT[@]}" install docker-compose-plugin
    else
      echo "Docker here wasn't installed from Docker's repository, and it has no compose plugin." >&2
      echo "Nothing was changed. Install the compose plugin for it (on Ubuntu: apt install docker-compose-v2), then run this again." >&2
      exit 1
    fi
  fi
else
  . /etc/os-release
  case "${ID:-}" in
    ubuntu | debian) ;;
    *) echo "Unsupported OS: ${ID:-unknown}. Ubuntu or Debian is needed." >&2; exit 1 ;;
  esac
  codename="${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}"
  [ -n "$codename" ] || { echo "Couldn't tell which ${ID} release this is." >&2; exit 1; }

  # Ubuntu's own docker.io packages conflict with Docker's; replacing them is a decision for a person, not a script.
  for pkg in docker.io docker-doc docker-compose podman-docker containerd runc; do
    if dpkg -s "$pkg" >/dev/null 2>&1; then
      echo "Package $pkg is installed and conflicts with Docker Engine. Nothing was changed." >&2
      exit 1
    fi
  done

  echo "==> Adding Docker's apt repository ($ID $codename)"
  "${APT[@]}" update
  "${APT[@]}" install ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $codename stable" >"$REPO_LIST"
  # If the repository doesn't work (e.g. Docker has no packages for this release), take it out again.
  trap remove_repo_unless_installed EXIT
  "${APT[@]}" update
  echo "==> Installing Docker Engine"
  "${APT[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  trap - EXIT
fi

if [ ! -f /etc/docker/daemon.json ]; then
  echo "==> Log rotation: at most 3 x 10 MB of logs per container"
  install -d -m 0755 /etc/docker
  printf '{\n  "log-driver": "local",\n  "log-opts": {"max-size": "10m", "max-file": "3"},\n  "live-restore": true\n}\n' >/etc/docker/daemon.json
  if [ -z "$had_docker" ] || [ -z "$(docker ps -q 2>/dev/null)" ]; then
    systemctl restart docker
  else
    echo "Containers are running, so Docker wasn't restarted. Log rotation applies after its next restart."
  fi
else
  echo "Keeping the existing /etc/docker/daemon.json."
fi
systemctl enable --now docker

# live-restore: containers keep running while Docker itself restarts (an update, or Ubuntu restarting it after a
# library update), instead of every client going down with it. Docker applies it on a reload, without restarting
# anything.
if [ "$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null)" != "true" ]; then
  echo "==> Turning on live-restore (containers keep running when Docker restarts)"
  if ! command -v python3 >/dev/null; then
    echo "python3 isn't installed, so /etc/docker/daemon.json wasn't changed. Add \"live-restore\": true to it, then: systemctl reload docker" >&2
    exit 1
  fi
  cp -p /etc/docker/daemon.json "/etc/docker/daemon.json.bak.$(date +%s)"
  python3 - <<'PY'
import json
p = '/etc/docker/daemon.json'
with open(p) as f:
    cfg = json.load(f)
cfg['live-restore'] = True
with open(p, 'w') as f:
    json.dump(cfg, f, indent=2)
    f.write('\n')
PY
  systemctl reload docker
  sleep 2
  if [ "$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null)" != "true" ]; then
    echo "Docker didn't pick up live-restore after a reload. It applies at its next restart." >&2
  fi
fi

# Ubuntu's automatic updates restart services that use an updated library (needrestart). Never Docker, containerd or
# pm2: that stops every client on the server at a random time. Updates still install; the restart is left to a person.
if [ -d /etc/needrestart ]; then
  conf=/etc/needrestart/conf.d/90-vec.conf
  if [ ! -f "$conf" ]; then
    echo "==> Stopping automatic updates from restarting Docker, containerd or pm2"
    install -d -m 0755 /etc/needrestart/conf.d
    cat >"$conf" <<'NR'
# Written by VEC Deploy: updates install, but these are restarted by a person, never automatically.
$nrconf{override_rc}{qr(^docker)} = 0;
$nrconf{override_rc}{qr(^containerd)} = 0;
$nrconf{override_rc}{qr(^pm2-)} = 0;
NR
  fi
fi

if ! docker network inspect vec >/dev/null 2>&1; then
  echo "==> Creating the vec network"
  docker network create vec
fi

echo "==> Making sure /opt/vec exists"
install -d -m 0755 /opt/vec /opt/vec/frontends /opt/vec/deployments /opt/vec/caddy
install -d -m 0700 /opt/vec/backups

docker version --format 'Docker {{.Server.Version}}'
docker compose version

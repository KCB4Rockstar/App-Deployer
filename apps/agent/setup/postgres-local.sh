#!/usr/bin/env bash
# PostgreSQL for a machine at a client's site that has none, for apps that keep their database on the machine (the
# License Plate Reader, say). Ubuntu's own postgresql package: it listens on 127.0.0.1:5432 only, which containers on
# the host's network reach, and the agent makes each app's database and login there (as the postgres user).
#
# Safe to run again:
#   - a Postgres cluster that's already installed is only started, never reinstalled or reconfigured
#   - if anything else answers on port 5432 (Windows' own Postgres, seen through WSL's mirrored networking), nothing
#     is installed
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
APT=(apt-get -q -y -o DPkg::Lock::Timeout=600)

online() { command -v pg_lsclusters >/dev/null && pg_lsclusters --no-header 2>/dev/null | awk '$4 == "online"' | grep -q .; }
# Under WSL's mirrored networking a connection to a closed port can hang rather than be refused, so it's cut short.
port_used() { timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5432' 2>/dev/null; }

if online; then
  echo "PostgreSQL is already running here:"
  pg_lsclusters
  exit 0
fi

if ! command -v pg_lsclusters >/dev/null; then
  if port_used; then
    echo "Something already answers on 127.0.0.1:5432 (another Postgres, perhaps Windows' own), so nothing was installed." >&2
    ss -ltnpH "sport = :5432" >&2 || true
    exit 1
  fi
  . /etc/os-release
  case "${ID:-}" in
    ubuntu | debian) ;;
    *) echo "Unsupported OS: ${ID:-unknown}. Ubuntu or Debian is needed." >&2; exit 1 ;;
  esac
  echo "==> Installing PostgreSQL (Ubuntu's package)"
  if ! "${APT[@]}" update; then
    echo "! apt-get update reported a problem with a package source (above). Carrying on with Ubuntu's own." >&2
  fi
  "${APT[@]}" install postgresql postgresql-contrib
fi

echo "==> Starting it, and at every boot"
if [ -d /run/systemd/system ]; then
  systemctl enable --now postgresql
else
  echo "! systemd isn't running here, so PostgreSQL won't start by itself after a restart." >&2
fi
pg_lsclusters --no-header | while read -r ver name _ status _; do
  if [ "$status" != "online" ]; then pg_ctlcluster "$ver" "$name" start; fi
done

for _ in $(seq 1 30); do
  if runuser -u postgres -- psql -tAc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
runuser -u postgres -- psql -tAc 'select version()'
pg_lsclusters
echo "PostgreSQL listens on 127.0.0.1 only; apps' databases are made on it when they're deployed."

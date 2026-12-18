# Running the dashboard on an Ubuntu server

The dashboard is one Node process (API plus the built web app) and a Postgres database, with Caddy in front for
TLS. Nothing in it is tied to a machine or a domain: every address comes from `apps/api/.env`.

## What moves with it

| What | Why it matters |
|---|---|
| The `app_deployer` database | Clients, servers, settings, backups list, history. |
| `MASTER_KEY` | Every stored secret (provider tokens, cluster passwords, client settings) is encrypted with it. A new key can't read the old database. |
| `BETTER_AUTH_SECRET` | Keeps sessions valid. A new one only signs everyone out. |
| Agent binaries | Built from `apps/agent` on the droplet (`make`, needs Go), served to servers from `apps/agent/bin`. |

Passkeys belong to the web address they were added on. After moving to a new domain, sign in with the authenticator
app and add the passkey again.

## 1. The droplet

Ubuntu 24.04, 1 GB is enough. Two DNS A records to it, e.g. `deploy.example.com` (people) and
`deploy-agents.example.com` (agents).

```bash
sudo apt update && sudo apt install -y postgresql caddy git make
sudo snap install go --classic   # the agent needs Go 1.24+; Ubuntu's golang-go is older
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash - && sudo apt install -y nodejs
sudo npm install -g pnpm
sudo useradd --system --create-home --home-dir /opt/app-deployer deployer
sudo -u deployer git clone https://github.com/KCB4Rockstar/App-Deployer.git /opt/app-deployer
cd /opt/app-deployer && sudo -u deployer pnpm install --frozen-lockfile
sudo -u deployer make -C apps/agent
```

## 2. The database

On the old machine: `pg_dump -Fc app_deployer > app_deployer.dump`. Copy it over, then:

```bash
sudo -u postgres createuser deployer && sudo -u postgres createdb -O deployer app_deployer
sudo -u postgres pg_restore -d app_deployer --no-owner --role=deployer app_deployer.dump
```

## 3. `apps/api/.env`

Copy `.env.example`, then set:

```
DATABASE_URL=postgres://deployer@/app_deployer?host=/var/run/postgresql
MASTER_KEY=<the same value as before>
BETTER_AUTH_SECRET=<the same value as before>
WEB_ORIGIN=https://deploy.example.com
EXTRA_ORIGINS=
HOST=127.0.0.1
PORT=4000
AGENT_HOST=127.0.0.1
AGENT_PORT=4001
AGENT_PUBLIC_URL=wss://deploy-agents.example.com/agent/ws
```

`chmod 600` it. Then `pnpm --filter @deployer/web build` and `pnpm --filter @deployer/api db:migrate`.

## 4. Caddy and the service

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # edit the two hostnames first
sudo systemctl reload caddy
sudo cp deploy/app-deployer.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now app-deployer
```

Only ports 80 and 443 need to be open (`sudo ufw allow 80,443/tcp`, plus SSH).

## 5. Moving the agents over

Before stopping the old dashboard, open **Settings → Hosting** on it and give it the new agent address
(`wss://deploy-agents.example.com/agent/ws`). Every agent on 0.8.0 or later then tries the new address first at its
next reconnect, and the old one after it. Stop the old dashboard: the agents reconnect to the new one within a
minute. A server on an older agent keeps only the old address: update its agent first, or run the install command
from the new dashboard's server page on it.

Don't run both dashboards at once for long: each agent talks to one at a time, and both would run the nightly
backups and alerts.

## Updating

```bash
cd /opt/app-deployer && sudo -u deployer git pull && sudo -u deployer pnpm install --frozen-lockfile
sudo -u deployer pnpm --filter @deployer/web build && sudo -u deployer pnpm --filter @deployer/api db:migrate
sudo -u deployer make -C apps/agent      # when the agent changed
sudo systemctl restart app-deployer          # check Tasks first: a restart stops running tasks
```

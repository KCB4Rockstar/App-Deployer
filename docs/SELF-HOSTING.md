# Running the dashboard on a server

The dashboard is one Node process: the API, the built web app and the agent endpoint. It stores everything in a
Postgres database. Its image, `ghcr.io/kcb4rockstar/app-deployer:X.Y.Z`, is built by `.github/workflows/image.yml`
from a version tag. `deployer.json` makes the dashboard an app like any other, so it's deployed, backed up, watched
and updated by App Deployer itself.

## What moves with it

| What | Why it matters |
|---|---|
| The database | Servers, deployments, settings, the backups list, history. |
| `MASTER_KEY` | Every stored secret (provider tokens, cluster passwords, deployment settings) is encrypted with it. A new key can't read the old data. |
| `BETTER_AUTH_SECRET` | Signs sign-ins and encrypts authenticator-app (2FA) secrets. |

A handover (below) moves all three. Passkeys belong to the web address they were added on, so after moving to a
new address, sign in with the password and authenticator app and add the passkey again.

## Moving it onto a server (a handover)

From the dashboard you run today, whether from a checkout or on another server:

1. **Publish an image** of the same version you run: push a tag `vX.Y.Z` (or use the Releases page). The new
   dashboard must have the same migrations applied as the old one.
2. **Settings → Apps:** tick App Deployer, which is this repo with its `deployer.json`.
3. **Deploy it** from Apps like any app, on the server and main name you want (`deploy` gives
   `deploy.fellaguy.in`). It gets a database on the server's own Postgres, a tunnel hostname, and generated
   keys. It starts empty, with a user `admin` whose password is only in its log. You won't need it.
4. **Settings → Hosting → Move this dashboard → 1. Give it the keys.** This stores this dashboard's `MASTER_KEY` and
   `BETTER_AUTH_SECRET` (encrypted) in its settings and deploys it again. Once the new dashboard reports the same
   key id, step 2 unlocks.
5. **2. Copy the data and move the agents.**
   - All tables are sent as gzipped JSON, sealed with the master key (AES-256-GCM). The new dashboard takes the
     data only while it has no servers or deployments, then restarts on it.
   - Each agent is then told to connect to the new dashboard. The agent on the dashboard's own server uses the
     component's local address (`ws://127.0.0.1:32xx/agent/ws`, which follows the live container) first, then
     `wss://<host>/agent/ws` through the tunnel. Other servers use the tunnel address.
   - Agents keep their current connection until it drops.
6. **Stop the old dashboard.** The agents reconnect to the new one within a minute. Sign in at the new address with
   the same user. Don't run both for long: each would run the nightly backups and alerts.

## Updating it

Tag a new version (the Releases page lists this repo). Then on the dashboard's own deployment page, **Update to
latest** or deploy that version.

The agent pulls the image, runs the migrations against the live database, starts the new container next to the
old one, moves traffic once `/healthz` reports the new version, then stops the old one.

The dashboard that started the deploy is gone before the agent reports the result. So the deploy's command carries
its task's id, and the new version records the result when the agent reconnects (`deploy/selfDeploy.ts`). A failed
deploy leaves the old version serving. Check Tasks before updating, because the restart ends any other running jobs.

Migrations have to work with the version still running while they're applied (add columns and tables; drop them
one release later).

## When it's down

Your apps keep running: the agent and containers don't need the dashboard. The container has
`--restart unless-stopped`.

To get the dashboard back by hand on the server:
- `docker ps -a --filter label=deployer.code=<codename>` shows its containers, including the previous version kept
  for a rollback.
- `docker start <older container>` brings the previous version back. Caddy's route follows the internal address
  only after a deploy, so stop the broken one too.

Its database gets local backups like any app with a database (the deployment page's Backups card).

## Running from a checkout

For development, or a machine without Docker: `pnpm install`, `apps/api/.env` from `.env.example`,
`pnpm db:migrate`, `pnpm start` (builds the web app, then serves it on PORT). There the agent endpoint has its own
port (`AGENT_PORT`, 4101) unless `AGENT_PORT=0`. `deploy/app-deployer.service` and `deploy/Caddyfile` are a
systemd unit and Caddy site for that kind of setup.

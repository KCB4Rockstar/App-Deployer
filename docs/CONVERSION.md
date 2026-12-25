# Conversion plan: VEC Deploy → App Deployer

This file tracks the conversion from Varion's VEC Deploy into a personal, general-purpose deployment dashboard. Update
it as work lands: tick items off, record decisions, and add whatever turns up.

**Starting point:** commit `31cde25` (agent 0.32.0), copied from `Varion-Technologies/vec-deployment`.

## Goals

- **First milestone:** my **local Ubuntu server** runs my apps, and they're reachable at hostnames on **my own domain,
  whose DNS is on Cloudflare**, with the dashboard handling DNS, the tunnel or routing, the database and backups.
- Keep the agents, tunnels for machines behind NAT, databases, backups, releases and monitoring.
- **Keep DigitalOcean support** (droplets, DO DNS, managed databases, Spaces) as an optional provider for later. Don't
  remove it. Make it optional where the code assumes it, so everything works with no DO account.
- Nothing points at Varion: no `varion.one`, `ctl.remote.varion.one`, `Varion-Technologies` repos or GHCR images.

## Decisions to make first

Record the answers in "Decisions made" at the bottom.

1. **How traffic reaches the Ubuntu server.** It's a `local` server (behind my router), which in the current code
   means a tunnel. Today that tunnel is `frpc` connecting to **Varion's** frps (`ctl.remote.varion.one:7000`,
   wildcard `*.remote.varion.one`; see `apps/api/src/deploy/tunnels.ts`, `apps/agent/tunnel.go`, `wintunnel.go`),
   which isn't mine. Options:
   - **Cloudflare Tunnel (`cloudflared`)**. *Chosen; see Decisions made.* The domain is already on Cloudflare, no extra
     server is needed, the router stays closed and the home IP isn't exposed. The dashboard uses the Cloudflare API to
     create a remotely managed tunnel per machine, set its ingress rules (hostname → local port, i.e. the local Caddy
     on `LOCAL_CADDY_PORT` 8090) and add the CNAME records. The agent just runs `cloudflared` with the tunnel token.
     HTTP(S) and WebSockets work. Raw TCP needs `cloudflared` on the client side too.
   - **My own frps** on a small VPS, with a wildcard record `*.tunnel.<domain>`. This reuses the frp code almost
     as is (the `DEFAULTS` in `tunnels.ts` become required settings), but adds a server to run.
   - **Port forwarding** 80/443 to the server, with A records to my home IP. This treats it like a `droplet` with a
     public IP. It's the simplest, but depends on a static IP or DDNS and exposes the home IP.
2. **Where the dashboard runs.** Probably on the same Ubuntu server, published through the same tunnel (the agents'
   WSS works through Cloudflare Tunnel). Pick two hostnames: the web address (`WEB_ORIGIN`) and the agent address
   (`AGENT_PUBLIC_URL`). Agents on the same machine can also dial `ws://127.0.0.1:4101`. Restrict the web address
   with Cloudflare Access?
3. **Databases.** For the Ubuntu server: the per-server Postgres that already exists for local servers
   (`setup/postgres-local.sh`, `local_databases`). DO managed clusters were removed on 2026-12-20 (step 7): every
   deployment's database is on its server's own Postgres, on cloud servers too.
4. **Off-site backups.** Spaces through the S3 API (`apps/api/src/deploy/spaces.ts`) stays. Add **Cloudflare R2**
   (S3-compatible, no egress fees) as another S3 target: generic endpoint and region instead of the Spaces-only
   `SPACES_REGION` regex and endpoint. Local backups on the server already exist.
5. **What a "client" becomes.** *Decided 2026-12-18: nothing.* No projects layer: an Apps page lists each app's
   deployments. See step 8.

## Work list (in order)

### 1. Separate from Varion (small, do first) — done 2026-12-17
- [x] Package scope `@vec/*` → `@deployer/*` (root package `app-deployer`).
- [x] Agent `vec-agent` → `deployer-agent`: binary, systemd unit, `/etc/deployer-agent`,
      `/usr/local/lib/deployer-agent`, `/var/backups/deployer-agent`, `install.sh` / `install.ps1`, `build.ps1`,
      `Makefile`. Its frp unit `vec-tunnel` → `deployer-tunnel`. `go.mod` module → `app-deployer/agent`. Agent 0.33.0
      (an old `vec-agent` can't update itself into this; reinstall).
- [x] `varion` defaults removed: the frp tunnel has no default server or domain any more (`tunnelReady()` needs
      server, domain and token; deploys to local servers say so when it isn't set up), the push subject falls back to
      `mailto:admin@localhost`, `.env.example`, `tunnel/tunnel.ps1` (server, domain and frpc path are now required
      parameters, token in `DEPLOYER_TUNNEL_TOKEN`). The GitHub token check no longer falls back to
      `vec-core-backend` (uses any component's repo, or `/user`). UI placeholders and the base zone's pre-filled
      `varion.one` are gone.
- [x] `seed.ts` removed: a fresh database gets no components. (Migration 0037 still creates the VEC app row; see 7.)
- [x] README rewritten. ARCHITECTURE marked historical, SERVER-LAYOUT marked as written for VEC Deploy (no
      MOVING-TO-THE-CLOUD doc exists). Product name "VEC Deploy" → "App Deployer" in the UI, auth (passkey rpName, 2FA
      issuer), alerts and the dashboard's systemd unit (`deploy/app-deployer.service`, user `deployer`,
      `/opt/app-deployer`, database `app_deployer`).
- [x] Follow-ups done the same day (agent 0.34.0):
  - Images from any GHCR owner (`GhcrImage` in the protocol, `deploy.go`, `routers/components.ts`). The pull token
    decides what can be pulled, and can be saved before any component has an image (checked against GitHub's
    `/user` and its `read:packages` scope).
  - Taking over hand-installed tunnels removed (`wintunnel.go`, `tunnelcleanup.go`, protocol `adopt`,
    `TunnelStatus.legacy`, `cleanupLegacyTunnel`, `tunnels.adopt` / `removeOld`, the TunnelPanel sections).
  - On-server names: `/opt/deployer`, `deployer-<code>-<component>-*` containers, `deployer.*` labels, the
    `deployer` Docker network and Caddy server, `deployer-caddy` / `deployer-meili`, `deployer_*` volumes,
    `.deployer-release.json`, the `deployer` WSL distro and `C:\ProgramData\deployer`, `Deployer-LAN-<port>`
    firewall rules, frpc status user `deployer`. Generated database names are `app_<codename>`.
  - `varion.one` wording in the DNS zone, custom-domain, component and LAN screens; `vec-deploy` names (backup
    prefix `app-deployer-backups`, GitHub User-Agent, audit export, Postgres `application_name`).
- Still left, all VEC-only code that step 7 removes: `localbackup.go` reading `vec-*` pm2 app folders,
  `/etc/nginx/vec-disabled`, discovery and migrations (and their tests) that talk about `varion.one`. Old migrations
  0002/0003 set Varion image names, which does nothing on a fresh database.

### 2. Cloudflare provider (DNS) — done 2026-12-18 (not yet tried against the real API)
DNS was: `dns_zones` (role `base`, `custom`) written straight through the DO DNS API from eight places.
`deploy/domains.ts` and `helpers.ts` already detect Cloudflare's proxy.
- [x] `provider_kind` enum: `cloudflare` added (migration `0038_cloudflare_provider`).
- [x] `providers/cloudflare.ts`: zones (looked up by name, ids cached per token hash) and DNS records (list, create,
      update, delete). The token needs Zone → Zone → Read and Zone → DNS → Edit for now; Tunnel (step 3) and R2
      (step 6) permissions get added to the same token later.
- [x] DNS interface `providers/dnsProviders.ts` (`DnsProvider`: zones, records, create, update, remove; records
      relative to the zone, `@` for the apex, `proxied` null on DO) with DigitalOcean and Cloudflare implementations,
      unit-tested against a stubbed Cloudflare API. `providers/dns.ts` `dnsFor(providerId)` / `zoneDns(zone)` picks one
      by the account's kind. `routers/dns.ts`, `ensureDns`, component and deployment removal, app removal and
      `pointDns` / `removeDns` all go through it. A token without permission fails with `DnsPermissionError`, which
      names the permission to add.
- [x] Proxied or DNS only per record: `NewDnsRecord.proxied` (Cloudflare only; proxied records get TTL "auto", other
      TTLs are at least 60 s). A records for public servers are created DNS only, so Caddy's HTTP-01 keeps working.
      Tunnel CNAMEs (step 3) will be created proxied. No UI toggle: the kind of record decides.
- [x] Settings → Providers: Add Cloudflare account (with the token permissions to give it), Test lists the zones it
      sees, Replace token works for Cloudflare and DigitalOcean, the Add zone form pre-fills the account's one zone.
      `providerToken()` is now DigitalOcean-only (droplets, clusters, monitoring) and says so for other kinds;
      removing an account only moves servers and clusters to an account of the same kind.
- [x] A dashboard zone can be a subdomain of a Cloudflare zone (`apps.fellaguy.in` in `fellaguy.in`): records are
      written to the parent zone, and only those at and below the subdomain are read. DigitalOcean still needs the
      exact domain.
- [x] Cloudflare account added with the real token (2026-12-18): it sees `fellaguy.in`, and `apps.fellaguy.in`
      resolves into it (read-only check).
- [x] Add `fellaguy.in` as the base zone, then create a first record through a deployment (done: ntac-test, then
      fellaguy.in and ntac, 2026-12-18).
- [x] App hostnames are one level under the base zone, from a **main name** given when deploying (2026-12-18): the
      first web component gets `<main>.fellaguy.in`, the others `<main>-<prefix>.fellaguy.in`, workers none
      (`deploy/hostnameLabels.ts`, `deploy/hostnames.ts`, `deployments.mainName`, migration 0039). The deploy form
      checks the name as it's typed (`deployments.checkName`) and `createApp` / `addComponent` refuse names that
      don't fit: not a valid label, already a record in the zone (exact name; the zone's `*` wildcard doesn't count,
      an explicit record overrides it), used by another deployment or custom domain, or clashing with a tunnel name.
      Tried read-only against the real zone. VEC keeps `<prefix>.<codename>.<zone>` until step 7 removes it.

### 3. Tunnel for the Ubuntu server (after decision 1) — built 2026-12-18 (not yet run on a real server)
- [x] Cloudflare Tunnel, used for local servers whenever the base zone is on a Cloudflare account (frp otherwise).
      One remotely managed tunnel per local server, in its own table `cloudflare_tunnels` (migration 0040; frp's
      `tunnels` rows are VEC's per-client names and stay as they are). `deploy/cftunnel.ts`
      `applyCloudflareTunnel()` publishes the server's whole list each time: creates the tunnel the first time (or
      reuses one of the same name), sets its ingress (each app hostname → the local Caddy on `127.0.0.1:8090`, then
      `http_status:404`), adds a proxied CNAME per hostname to `<id>.cfargotunnel.com` (refusing to replace another
      record), deletes the CNAMEs of hostnames that went away, then has the agent run cloudflared. Deploying,
      adding or removing a component and removing an app all call it; Apply on the server page runs it by hand
      (job kind `cfTunnel`).
- [x] Agent 0.35.0 (`cftunnel.go`, Linux): `applyCloudflared` installs cloudflared from Cloudflare's GitHub release
      (the API picks the latest and passes the sha256 GitHub lists for the binary), writes the token to
      `/etc/deployer-agent/cloudflared.env` (0600), runs `deployer-cloudflared` under systemd with metrics on
      `127.0.0.1:7401`, and waits for an edge connection. A null token stops and removes it. The inventory reports
      `cloudflared` (version, running, edge connections). The tunnel token is encrypted at rest and never stored in
      task args or logs.
- [x] Server page: "Cloudflare Tunnel" panel (tunnel name, Cloudflare's status, cloudflared's connections, the
      hostnames, Apply). frp's panel only shows when frp is in use or still installed.
- [x] The token needs **Account → Cloudflare Tunnel → Edit** too (Settings → Providers lists it). Mine already
      reaches the tunnel API (read-only check, 2026-12-18).
- [x] frp stays as an option with no defaults: server, port, domain and token are settings (done in step 1).
- [x] Publish the dashboard itself the same way (2026-12-20): it runs on the Ubuntu server as deployment `deploy`,
      on `deploy.fellaguy.in` through that server's tunnel (one hostname: `AGENT_PORT=0`). `tunnel/tunnel.ps1` is
      deleted.
- [x] Certificates for proxied hostnames: decided 2026-12-18, see Decisions made. App names are one level under
      `fellaguy.in`, which the free Universal SSL certificate covers.
- [x] Try it on the Ubuntu server (step 4). Done 2026-12-18 with ntac-test: tunnel, CNAME, `cloudflared` 2026.12.2
      connected, HTTPS through Cloudflare. Original note:: first deploy creates the tunnel; check the CNAMEs, `journalctl -u
      deployer-cloudflared`, and that a removed app's CNAME goes.

### 4. Ubuntu server end to end
Local servers were mostly Windows + WSL at client sites (`setup/wsl-mirrored.sh`, `winfirewall.go`,
`hostmode.go`). Check and fix the native Linux path:
- [x] `install.sh` on Ubuntu, agent as a systemd service, connects to the dashboard (agent 0.37.1 running, 2026-12-18). For now the dashboard runs on my
      Windows PC and the agent reaches it over the LAN (`AGENT_PUBLIC_URL=ws://192.168.0.20:4101/agent/ws`; Node is
      allowed on private networks in Windows Firewall). `install.sh` itself needs nothing for native Ubuntu
      (systemd, amd64/arm64, checksum-checked download).
- [x] Setup steps on a local Linux server: Docker, Caddy (local), updates and swap are in place and used; the
      server's own Postgres (`postgres-local`) holds TTRL's database (2026-12-19).
- [x] Deploy one real app (2026-12-18): NTac 1.0.1 as `ntac-test.fellaguy.in`, image pulled, health checked, routed by
      the local Caddy, published on the tunnel, Firebase config from the deployment's Environment. Still to try with
      an app that has a database (TTRL). Original item: image pulled, Caddy route, local Postgres database, tunnel hostname and DNS record on my
      domain, working over HTTPS.
      My apps (2026-12-18), replacing what nginx serves on the server today:
      - fellaguy-site (`KCB4Rockstar/fellaguy-site`, image `fellaguy-site`): today `fellaguy.in` (the apex: naming
        needs apex support).
      - JAR MC (`KCB4Rockstar/Just-a-Regular-MC-Site`, image `jar`): today `jar.fellaguy.in`. That name is also the
        target of the `_minecraft._tcp.jar` SRV record (unproxied A record: the Minecraft server), which a tunnel can't
        carry, so the name check refuses it: the site needs another name, or the SRV another target.
      - NTac, TicTacToe-N (`KCB4Rockstar/N-Tic-Tac-Toe-Firebase-`, image `ntac`): today `ntac.fellaguy.in`. Firebase
        Auth needs the address in its authorized domains. Its Firebase config is set on the deployment's
        Environment (`FIREBASE_*`) and written into `/env.js` when the container starts: config lives in the
        dashboard, never in GitHub (the repos' workflows use no secrets of their own). Use this pattern for any
        static site that needs config.
      - TTRL Toilets App (`KCB4Rockstar/ttrl-toilets-rental`): client + API + Postgres, Puppeteer, uploads. App
        changes done 2026-12-19 (`4195687`, tag v1.0.0): one image where the API serves the built client; the
        database from `DATABASE_URL` (SSL only with `?sslmode=require`); `npm run db:deploy` (migrations, then
        seeders recorded so each runs once) as the component's migrate command; the first admin's password from
        `ADMIN_INITIAL_PASSWORD`; Debian's Chromium; the Maps key at runtime (`/env.js`); uploads in the volume
        `/app/server/uploads`. App `ttrl` and component `ttrl` added (port 8080, `/api/health`, needs a database).
        Image `ttrl:1.0.0` built (the tag pushed together with the new
        workflow started no run; pushing the tag again did). Deployed 2026-12-19 as `ttrl` on `ttrl.fellaguy.in`: database
        `ttrl_ttrl` on the server's own Postgres (the first use of it), migrations and seeders ran, JWT secrets and
        the first admin's password generated into the deployment's settings. Not done: SMTP (dev had none either),
        invoice PDFs not yet tried there.
      The three static sites have a Dockerfile, a Caddyfile (`/healthz` gives the version) and
      `.github/workflows/image.yml` (tag vX.Y.Z → `ghcr.io/kcb4rockstar/<image>:X.Y.Z`), pushed 2026-12-18.
- [x] Move a name from nginx to a deployment (2026-12-18). The name check lists names held only by an nginx site or
      their own A/AAAA/CNAME records as ones the deploy can take over; the deploy form has a box to tick, the
      deployment keeps the approved names (`deployments.take_over`), and only for those does the tunnel step remove
      the old records (logged in the task) before adding its CNAME. Never for a name an SRV/MX record points at or
      another deployment uses. nginx keeps its site (and its LAN/IP traffic); taking the site out of nginx is by hand.
- [x] Apex names: main name `@` = the zone itself, plus `www` (2026-12-18).
- [x] Shared folders the nginx site served (`/IW3-usermaps`, `/IW4-usermaps` with listings, `/scripts` without),
      used by GameSync: **virtual directories** (agent 0.37.0) on a deployment's page: a URL path, a folder on the
      server, file list on/off. The server's Caddy serves them in a route of its own ahead of the app's, from folders
      under /srv, /var/www, /mnt or /media mounted read-only into `deployer-caddy` (its setup step adds the mounts;
      an older Caddy is restarted once, routes kept). Saving changes only that route. Also **server folders** (agent
      0.36.0): folders mounted read-only into an app's own container, for apps that read files themselves.
      A listing's title and breadcrumbs said `/` (the prefix is stripped before Caddy lists it); fixed in agent
      0.40.0 with a listing template per directory (`browsetpl.go`), written on the next Save of the directories. nginx's `/_h5ai/` pointed at a folder that doesn't exist; dropped.
      Tested 2026-12-18 on `fellaguy-in-test.fellaguy.in` (fellaguy-site 1.3.0): every path GameSync uses gives the same
      files as nginx (manifests, version.json, GameSync.exe, a 113 MB map zip).
- [x] Switched `fellaguy.in` itself (2026-12-18): deployment `fellaguy` (fellaguy-site 1.3.0, main name `@`) took
      over `fellaguy.in` and `www` (their old records were `A 181.188.24.246`, proxied: to go back, put those back in
      place of the tunnel CNAMEs) and has the three virtual directories; checked, test deployment removed. nginx's
      `fellaguy.in` site still exists and answers on the LAN (GameSync tries `http://192.168.0.50` first); remove it
      by hand once nothing on the LAN needs it.
- [x] ntac off nginx (2026-12-18): deployment `ntac` (NTac 1.0.1, main name `ntac`) took over `ntac.fellaguy.in`
      (held only by nginx through the `*` record, so a CNAME was added and nothing removed). Its Firebase config was
      copied from ntac-test with the deploy form's "Copy environment from" (copied on the server). nginx's
      `ntac.fellaguy.in` site can go once nothing needs it; ntac-test can be removed. Firebase Auth needs
      `ntac.fellaguy.in` in its authorized domains (likely already, from nginx days).
- [ ] jar: `jar.fellaguy.in` is also the Minecraft server's SRV target, so the site needs another name, or the SRV
      another target (an unproxied `mc-jar` A record; Java clients follow the SRV, `:port` and Bedrock users don't).
- [x] Local backup and restore (2026-12-19, agent 0.38.0). VEC's local-backup code (dumps in
      /var/backups/deployer-agent on the machine, restore into a copy then swap, a "pre-restore" backup first) now
      covers app deployments: the agent reads their DATABASE_URL, the components that use the database are the ones
      read and stopped, the deployment page shows its Backups card, and an update with migrations makes a local
      backup first without a bucket (a failed backup stops the update). Tried on TTRL: backup, restore, app healthy.
- [ ] Off-site copies to R2 (the generic S3 target below): built, not wanted for now (see Decisions made, 2026-12-20).
- [x] Heartbeat, metrics, logs and alerts show for it (checked 2026-12-19): agent heartbeat, memory/disk usage,
      per-deployment requests and errors from Caddy's log, container logs in the log window, the Errors card. Alerts
      work but are off (Settings → Alerts), so nothing is sent yet. Backup and restore tasks now name their
      deployment (they said "(deleted client)").

- [x] **The dashboard on the Ubuntu server, updating itself** (moved 2026-12-20). The dashboard is an
      image (`Dockerfile`, tag → `ghcr.io/kcb4rockstar/app-deployer`) and an app (`deployer.json`: service on 4100,
      database, migrations), deployed by App Deployer like any other, one hostname for people and agents
      (`AGENT_PORT=0`). Moving it: Settings → Hosting → Move this dashboard (give it the keys, copy the data sealed
      with the master key, point the agents: on its own server the component's local address first, the tunnel
      after). A deploy of itself is finished by its new version (`deploy/selfDeploy.ts`). See SELF-HOSTING.md.
      Done 2026-12-20: 1.0.0 deployed as deployment `deploy` on `https://deploy.fellaguy.in` (database
      `app_deployer_deploy` on the server's Postgres, local address 127.0.0.1:3203), keys given, 2,927 rows in 38
      tables handed over, the agent pointed at `ws://127.0.0.1:3203/agent/ws` then `wss://deploy.fellaguy.in/agent/ws`,
      the dashboard on my PC stopped. Updating it from its own page works (1.0.0 → 1.0.1 → 1.0.2, 2026-12-20).
      `tunnel/tunnel.ps1` (frp) is deleted. The dev setup on my PC still has a copy
      of the real data and provider tokens: before running it again, give it its own empty database.

### 5. DigitalOcean optional, not removed
DO code: `providers/digitalocean.ts`, used from `routers/providers.ts`, `servers.ts`, `dns.ts`, `metrics.ts`,
`deploy/dbmoves.ts`, `metrics.ts`, `usage.ts`, `alerts.ts`. UI: `ProviderAccountTabs.vue`, `RegisterServer.vue`,
`settings/ProvidersTab.vue`, `HostingTab.vue`, `pages/Servers.vue`, `Clusters.vue`, `Analytics.vue`.
- [x] With no DO account (checked 2026-12-19): no errors in the API log or the pages (Servers, Clusters, Analytics,
      Register server). Register server starts on "Local server"; its cloud tab says a droplet can be picked once a
      DO account is added.
- [x] Wording: "droplet" in generic places → "cloud server" (Servers page, Register server). The `droplet` value of
      `servers.kind` stays in the schema. Clusters' empty state no longer says VEC's "Realm 1 and Realm 2".
- [x] Defaults: a new cluster starts at 5432 / `postgres` / `postgres`; picking a DO managed database fills in DO's
      (25060, `defaultdb`, `doadmin`). The bucket's region only applies to Spaces now (step 6).

### 6. Backups: generic S3
- [x] `deploy/spaces.ts` → `deploy/bucket.ts` (2026-12-19): the target has a provider, `r2` (endpoint from the
      Cloudflare account id, region `auto`, path-style), `spaces` (region → `<region>.digitaloceanspaces.com`) or `s3`
      (any endpoint and region; none = AWS). A bucket saved before this reads as Spaces.
- [x] `BackupSettings.vue`: R2 / Spaces / Other S3, with R2's account id filled in from the tunnels' Cloudflare
      account. Saving writes and removes a test object, as before.
- [ ] (Not wanted for now, 2026-12-20.) Try it against a real R2 bucket: a backup's presigned multipart upload (the agent sends equal-size parts, as
      R2 requires), a download link, and a restore from it. Needs an R2 bucket and an R2 API token (Object Read &
      Write on that bucket).

### 7. Remove VEC-only features — dashboard side done 2026-12-18
Raised 2026-12-18 after the first deploy: the dashboard still read as VEC's (clients everywhere, Settings → Deploy
listed VEC's shared values).
- [x] Shared values: VEC's list (`KNOWN_SHARED`), the region settings (`REGION_DEFAULTS`, `regionValueProblem`,
      `web/src/lib/region.ts`, the pickers in `SettingValueInput.vue`) and the "Shared environment" card are gone:
      only VEC's backend ever got shared values, apps take their own. `MANAGED_KEYS` is now DB2_*, DATABASE_URL and
      PORT. Idea for later: values shared by an app's deployments (per app, not global).
- [x] Report seeds (dashboard: `deploy/reportSeeds.ts`, `ReportSeeds.vue`, the procedures).
- [x] Legacy nginx + pm2 discovery and migration: `discovery.ts`, `deploy/migrations.ts`, `localMigrations.ts`,
      `oldSearch.ts`, `routers/migrations.ts`, the Migrations / Cleanup / found-client pages, `MigrationPanel.vue`,
      `ServerCleanup.vue`, `lib/pm2Clients.ts`, pm2 alert checks, the print-service setup step (filtered out; older
      agents still report it). `pointDns` moved to `deploy/dnsPoint.ts`. The cleanup report went too; its Docker
      image part could come back as a generic "old images" view.
- [x] The License Plate Reader: only examples in comments and placeholders; reworded.
- [x] The VEC new-client form (`NewClient.vue`, `deployments.create`). The VEC app is hidden on the Apps page while
      nothing of it is deployed.
- [x] Taking over hand-installed tunnels: removed (step 1 follow-ups). None of my machines have one.
- [x] Agent side (2026-12-19, agent 0.39.0): `legacy.go`, `reportseeds.go`, `servercleanup.go` and the `print`,
      `meilisearch` and `meilisearch-local` setup steps are gone, with their commands (`readLegacyEnv`, `pm2Action`,
      `packLegacyFiles`, `copyLegacyFiles`, `serverCleanup`, `reportSeeds`), `DeploySpec.searchIndex` and pm2 log
      sources. The agent no longer collects pm2, nginx or Meilisearch inventory; local backups find databases only
      from deployments' settings. Older agents still report the retired setup steps, which the protocol accepts
      (`RetiredSetupStep`) and the dashboard hides, so they can still be updated. Left for compatibility, always
      empty from 0.39.0: `Inventory.pm2`, `nginx`, `meilisearch`, `usage.pm2`, `LocalDatabase.pm2Names`, and the
      `pm2Name` field of local-backup commands (ignored). Left in the agent: taking LAN ports over from nginx sites
      and counting nginx's access log (my server still runs nginx), Windows-Postgres support, and its handling of
      the `api` / `spa` kinds in `deploy.go` (no component has them any more).
- [x] VEC's branches in the deploy engine (2026-12-19): `deployments.ts` keeps only the app path (`provision`,
      VEC's initial settings, CORS origins, config.json and the backend/frontend refreshes are gone); `vecAppId`,
      `VEC_APP_KEY` and the `api` / `spa` kinds are gone (migration 0045 deletes VEC's app and components). Moves,
      database moves, backups before an update and restores now act on the components that use the database
      (`needsDatabase`) instead of VEC's backend; moves are hidden on the deployment page until tried with an app.
      Custom domains (cloud servers only) and LAN access no longer pair a frontend with a backend. The deployment
      page's Health card checks each component's health path (and shows the version it reports); releases suggest
      a bump from added migrations or source files, without VEC's "requires backend". The server page lost its
      pm2, nginx and Meilisearch cards, the Servers list its pm2 column.
- [x] Schema: VEC's `migrations` table and `migration_stage` type dropped (0045). Report seed columns were already
      gone.

### 8. Make apps generic
- [x] Apps come from GitHub (2026-12-19). Each app repo carries a `deployer.json` (components: image, port, health
      path, prefix, database, migrate command, volumes; settings it reads, with defaults, `{{url}}`, or generated
      secrets), parsed by `deploy/manifest.ts`. Settings → Apps lists the repos the GitHub token sees (one GraphQL
      query, `deploy/githubRepos.ts`): ticking one with a manifest makes it an app (`apps.repo`, `apps.manifest`),
      "Update from GitHub" applies a changed manifest, unticking removes the app only when no deployment of it is
      left. Older apps were linked through their components' repo (following GitHub renames). The deploy form
      prefills the declared settings and won't deploy without the required ones; `generate` settings get a random
      secret; `{{url}}` becomes the deployment's address when its env is written. VEC's app is hidden there (its
      row stays until VEC's code goes). `docs/APP-GUIDE.md` is the copy-paste guide that converts a repo.
- [x] Releases from my own repos (2026-12-19): the Releases page lists the deployable apps' repos (once each), not
      VEC's; the GitHub token is fine-grained, so packages aren't listed (it can't), repos are found by contents.
- [x] Clients → an Apps page (decision 5, 2026-12-18: no projects layer). `/apps` lists each app with its
      deployments; a deployment's page is `/deployments/<codename>` (`/clients/...` redirects); the deploy form asks
      for the deployment's name and codename (no client to pick); the UI says "deployment".
- [x] Fold `clients` into `deployments` (2026-12-20, migrations 0049/0050): `codename` (unique) and `display_name`
      live on the deployment; the `clients` table and `client_id` in `deployments` and `tunnels` are gone. The frp
      tunnel's optional link to a deployment went with `tunnels.client_id` (the Tunnel card has no Deployment
      column any more; frp tunnel hostnames no longer count requests under a deployment).
- [x] Remove rollouts (2026-12-20, migration 0046): the Rollouts page, waves and pinning. A deployment updates from
      its own page ("Update to latest").
- [x] Remove database clusters (2026-12-20, migrations 0047/0048): the Clusters page, database moves and switches,
      restoring a bucket backup into a new database, cluster sampling, the deploy form's cluster picker and the
      per-deployment auto-backup switch (nightly backups are per server). What was useful moved to the server page:
      a Postgres card (agent 0.40.0 `readPostgres`: version, connections against the limit, each database with its
      size, owner, connections, deployment and local backups, queries running long). The Errors page's slow queries
      come from each server's Postgres. Old bucket backups stay listed on Backups (download, delete).
- [x] The app guide downloads from Settings → Apps and the Apps page (built into the web app). CLAUDE.md: update it
      whenever apps would need to change.
- [x] Disk card on the server page (2026-12-21, agent 0.41.0 `readDiskUsage`): each disk's size, used and free
      (and inodes when over half used), `docker system df`, and "Find what's big": a background scan of one
      filesystem (up to 4 minutes, never into another filesystem) that returns its big folders as a browsable tree
      and its 40 biggest files. The last scan is kept in the API's memory per server, not in the database. Only
      reads. Trimming the journal and `apt clean` are still done by hand.
- [x] "Remove unused images" on the Disk card (2026-12-22, agent 0.42.0 `pruneImages`, a task): lists the images
      no container uses (from `listImages`) with Docker's reclaimable figure, and removes them with
      `docker image prune --all`. Rollback is safe: the previous release's stopped container keeps its image.

- [x] Sites: static sites uploaded as a zip (2026-12-25, agent 0.43.1 `deploySite`/`removeSite`, table `sites`,
      migration 0052). The browser uploads in 16 MB parts (`/api/site-uploads`, under Cloudflare's 100 MB request
      limit); the zip is kept in the dashboard's temp folder until deployed (12 hours at most) and the agent fetches it
      from `/agent/site-zip/<id>/<token>` (a path: the agent joins it to the address it is connected through) with a one-off token. The dashboard reads the zip's file list to suggest the
      site's folder (top level, or up to two folders down such as `my-app/dist`), its start file, and whether it's a
      built single-page app (`spa`: every path that isn't a file gets the start file). Caddy serves releases from
      `/opt/deployer/frontends/_sites/<code>/r<n>`; the last two are kept, so going back is instant. Hostnames go
      through the same checks as deployments and the same Cloudflare Tunnel or A record. Only static files: PHP and
      apps that need a server of their own (`npm start`) aren't served; those go the app way (deployer.json).

### Bringing up the dashboard (do alongside 1–4)
- [x] New Postgres database, new `.env` (new `MASTER_KEY`, `BETTER_AUTH_SECRET`), `pnpm db:migrate`, create my user
      (2026-12-18; the API creates `admin` on first start). Runs at http://localhost:5190.
      Consider squashing the Drizzle migrations into one fresh baseline once the schema settles. Not done
      (2026-12-20): the live dashboard's database tracks the 51 migrations by hash, so a new baseline would need
      its `__drizzle_migrations` rewritten by hand; not worth the risk for a single user.

## Decisions made

- 2026-12-17: DigitalOcean support stays as an optional provider. It isn't removed, but nothing may require it.
- 2026-12-17: First host is my local Ubuntu server. Domain DNS is on Cloudflare.
- 2026-12-17: **Domain: `fellaguy.in`**, DNS on Cloudflare. Apps go one level under it (see 2026-12-18), and the
  tunnel's hostnames go under it.
- 2026-12-17: **Images live on my personal GitHub account** (GHCR, `ghcr.io/kcb4rockstar/<image>`), pulled with a
  classic token with `read:packages`. The dashboard doesn't restrict owners itself.
- 2026-12-18: **Apps are deployed one level under `fellaguy.in`** (`shop.fellaguy.in`, `shop-api.fellaguy.in`), from
  a main name I give per deployment, which the dashboard checks fits. Not `*.apps.fellaguy.in`: tunnel hostnames are
  proxied, and the free certificate only covers `*.fellaguy.in`, one level (no paying for Advanced Certificate
  Manager). The base zone is `fellaguy.in`. A base zone can still be a subdomain of a Cloudflare zone if ever needed.
- 2026-12-18: The dev ports 5190 / 4100 / 4101 are this app's defaults from now on.
- 2026-12-18 (decision 2): **The dashboard will run on the Ubuntu server** with my apps, and must be able to update
  itself like them. Until everything else works, it runs on my Windows PC and the server's agent connects over the LAN.
- 2026-12-17: No tunnel takeover: none of my machines have hand-installed tunnels.
- 2026-12-17: Names: package scope `@deployer/*`, agent `deployer-agent`, its frp unit `deployer-tunnel`, dashboard
  unit `app-deployer`, everything the agent puts on a server `deployer` (`/opt/deployer`, containers, network).
- 2026-12-20: **Everything stays free.** No off-site backups for now (local dumps on the server only); no paid
  Cloudflare, GitHub or other plans. The R2/S3 backup code stays, unused.
- 2026-12-17: Node 24 is pinned for this repo in Volta (`package.json` → `volta`), which is ahead of nvm on PATH here.
  tRPC's offered agent skills are denied in `pnpm-workspace.yaml`.
- 2026-12-18: Dev ports are web 5190, API 4100, agent 4101, and Vite uses `strictPort`. VEC Deploy (5173/4000/4001) and
  other projects run on this machine, and VEC Deploy's frpc forwards Varion's agents to local port 4001: on 4001 they reached
  this API (refused with 401, no servers here). `db:migrate` failed on the space in the checkout path; fixed. The API
  creates an `admin` user on first start and prints its password once; `pnpm user:create <username>` adds more.
- 2026-12-17 (decision 1): **Cloudflare Tunnel.** My apps currently use port forwarding on my router. The goal is to
  move them off it, so the router can eventually close 80/443. Apps can move one at a time: a hostname switches from
  its A record (port forward) to a proxied CNAME (tunnel). Port forwarding isn't built into the dashboard as a route
  type.

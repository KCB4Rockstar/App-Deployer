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
   (`AGENT_PUBLIC_URL`). Agents on the same machine can also dial `ws://127.0.0.1:4001`. Restrict the web address
   with Cloudflare Access?
3. **Databases.** For the Ubuntu server: the per-server Postgres that already exists for local servers
   (`setup/postgres-local.sh`, `local_databases`). DO managed clusters stay supported. Later, maybe "any Postgres
   I can reach" (self-hosted, Neon…) as a cluster with no provider.
4. **Off-site backups.** Spaces through the S3 API (`apps/api/src/deploy/spaces.ts`) stays. Add **Cloudflare R2**
   (S3-compatible, no egress fees) as another S3 target: generic endpoint and region instead of the Spaces-only
   `SPACES_REGION` regex and endpoint. Local backups on the server already exist.
5. **What a "client" becomes.** For one person, probably a **project** (or environment) that owns deployments.
   Rename it in the UI only at first, and maybe in the schema later.

## Work list (in order)

### 1. Separate from Varion (small, do first)
- [ ] Rename the package scope `@vec/*` → e.g. `@deployer/*` (root and app `package.json` files, imports,
      `pnpm --filter` scripts).
- [ ] Agent: `vec-agent` → new name (binary, service and unit names, install paths, `go.mod` module path,
      `install.sh` / `install.ps1`, `build.ps1`, `Makefile`). None of mine are installed yet, so it's safe to break.
- [ ] Remove the `varion` defaults: `tunnels.ts` `DEFAULTS`, `push.ts` (push subject fallback `https://varion.one`),
      `settings.ts` (GHCR repo example), `.env.example`, `README.md`, `tunnel/tunnel.ps1` (hard-coded frpc path in
      `D:\Files\Varion\...`).
- [ ] `apps/api/src/seed.ts`: drop the VEC components (vec-core-backend, admin, inventory-assistant…) and seed
      nothing, or one example app.
- [ ] README rewritten for this project. Mark ARCHITECTURE / SERVER-LAYOUT / MOVING-TO-THE-CLOUD as historical or
      rewrite them.

### 2. Cloudflare provider (DNS)
DNS today: `dns_zones` (role `base` = varion.one, `custom` = a client's domain) written through the DO DNS API in
`apps/api/src/providers/digitalocean.ts` and `routers/dns.ts`. `deploy/domains.ts` and `helpers.ts` already detect
Cloudflare's proxy.
- [ ] `provider_kind` enum: add `cloudflare` (keep `digitalocean`, `aws`, `manual`). New migration.
- [ ] `providers/cloudflare.ts`: API token. Needs Zone:DNS:Edit, plus Account:Cloudflare Tunnel:Edit for decision 1,
      plus R2 for decision 4. List zones, then list, create, update and delete records.
- [ ] A small DNS interface that both `digitalocean` and `cloudflare` implement. `routers/dns.ts` and deployment
      record creation go through it, picked by the zone's provider.
- [ ] Per record, choose proxied (orange cloud) or DNS only. Records pointing at a tunnel are CNAMEs and proxied.
      For A records, Caddy's HTTP-01 certificates need DNS only, or Caddy switches to DNS-01 with the Cloudflare
      plugin.
- [ ] Settings → Providers: add a Cloudflare account and pick my domain as the base zone.

### 3. Tunnel for the Ubuntu server (after decision 1)
- [ ] Cloudflare Tunnel: new tunnel kind next to frp, in the `tunnels` table and `deploy/tunnels.ts`. API: create
      the tunnel, set its config (ingress), get its token, add CNAMEs to `<id>.cfargotunnel.com`. Agent: install and
      run `cloudflared` as a systemd service on Linux (Windows and WSL later), alongside `tunnel.go`. `lan.go`
      (local network access through Caddy) stays.
- [ ] frp stays as an option with no defaults: server, port, domain and token are settings.
- [ ] Publish the dashboard itself the same way (replaces `tunnel/tunnel.ps1`).

### 4. Ubuntu server end to end
Local servers were mostly Windows + WSL at client sites (`setup/wsl-mirrored.sh`, `winfirewall.go`,
`hostmode.go`). Check and fix the native Linux path:
- [ ] `install.sh` on Ubuntu, agent as a systemd service, connects to the dashboard.
- [ ] Setup steps on a local Linux server: `docker.sh`, `caddy-local.sh`, `postgres-local.sh`, `updates.sh`
      (`swap.sh` assumes a droplet; check whether it should run on a local server).
- [ ] Deploy one real app: image pulled, Caddy route, local Postgres database, tunnel hostname and DNS record on my
      domain, working over HTTPS.
- [ ] Local backup, restore, and upload to the off-site bucket (R2).
- [ ] Heartbeat, metrics, logs and alerts all show for it.

### 5. DigitalOcean optional, not removed
DO code: `providers/digitalocean.ts`, used from `routers/providers.ts`, `servers.ts`, `dns.ts`, `metrics.ts`,
`deploy/dbmoves.ts`, `metrics.ts`, `usage.ts`, `alerts.ts`. UI: `ProviderAccountTabs.vue`, `RegisterServer.vue`,
`settings/ProvidersTab.vue`, `HostingTab.vue`, `pages/Servers.vue`, `Clusters.vue`, `Analytics.vue`.
- [ ] With no DO account: no errors, empty states that make sense, and DO-only screens or sections hidden or
      marked as needing a DO account (Analytics/usage from DO monitoring, droplet creation, cluster firewalls).
- [ ] Wording: "droplet" in generic places → "server" or "public server". The `droplet` value of `servers.kind`
      can stay in the schema.
- [ ] Defaults that assume DO (cluster port 25060, `defaultdb`, Spaces region): fine where it's DO-specific, but
      not as the generic default.

### 6. Backups: generic S3
- [ ] `deploy/spaces.ts` → generic S3 target (endpoint, region, bucket, keys), with presets for Spaces and R2.
      Check presigned multipart uploads and downloads against R2.
- [ ] `BackupSettings.vue`: provider preset plus the generic fields.

### 7. Remove VEC-only features
- [ ] Report seeds: `agent/reportseeds.go`, `deploy/reportSeeds.ts`, `ReportSeeds.vue`, protocol messages, schema
      columns.
- [ ] Legacy nginx + pm2 discovery and migration to Docker: `discovery.ts`, `agent/legacy.go`,
      `deploy/migrations.ts`, `localMigrations.ts`, `pages/Migrations.vue`, `FoundClient.vue`, `lib/pm2Clients.ts`,
      `Cleanup.vue` / `ServerCleanup.vue` (check what's worth keeping).
- [ ] `deploy/oldSearch.ts` (old Meilisearch cleanup). Check whether `backendEvents.ts` is specific to the VEC
      backend.
- [ ] VEC assumptions in `appDeploy.ts` / `deployments.ts` (`vecAppId`, required admin+backend pair, the
      `api` / `admin` host prefixes).
- [ ] The License Plate Reader app: keep the mechanism, drop the app.

### 8. Make apps generic
- [ ] An app is a set of components (container image + ports + env + optional static frontend + optional database),
      defined in Settings, with no hard-coded app. Check `apps`, `components`, `deployment_components` and
      `AppComponentDialog.vue` against this.
- [ ] Releases from any GitHub repo or GHCR image I own (`deploy/releases.ts`, `settings.ts`).
- [ ] Clients → projects (decision 5).

### Bringing up the dashboard (do alongside 1–4)
- [ ] New Postgres database, new `.env` (new `MASTER_KEY`, `BETTER_AUTH_SECRET`), `pnpm db:migrate`, create my user.
      Consider squashing the Drizzle migrations into one fresh baseline once the schema settles.

## Decisions made

- 2026-12-17: DigitalOcean support stays as an optional provider. It isn't removed, but nothing may require it.
- 2026-12-17: First host is my local Ubuntu server. Domain DNS is on Cloudflare.
- 2026-12-17 (decision 1): **Cloudflare Tunnel.** My apps currently use port forwarding on my router. The goal is to
  move them off it, so the router can eventually close 80/443. Apps can move one at a time: a hostname switches from
  its A record (port forward) to a proxied CNAME (tunnel). Port forwarding isn't built into the dashboard as a route
  type.

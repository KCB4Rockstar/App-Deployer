# VEC Deploy — Architecture & Plan

> **Historical.** This is VEC Deploy's original design document, kept for how the agent, deployments, DNS and
> tunnels came to work the way they do. It describes one product (VEC Core), Varion's clients, `varion.one` and
> DigitalOcean. Where this project is going is in [CONVERSION.md](CONVERSION.md).

A control plane for every VEC Core deployment: provisioning, configuration, releases, rollouts, and status from one web UI. You don't SSH into client servers, and there are no per-client repos or copied files.

---

## 1. What changes, at a glance

| Today | Target |
|---|---|
| New client means a new GitHub repo copied from vec-core | **No per-client repos.** One vec-core codebase. A client is a row in the database: codename, config, and the version it runs. |
| Deployment server copies core files, pushes repos, generates secrets | **CI builds versioned artifacts once per release.** Servers pull the version they're told to run. |
| Backend updates: SSH, `git pull`, `npm i`, migrate, seed, `pm2 restart` | **One click (or bulk rollout).** An agent on the server runs a fixed pipeline: backup, migrate, seed, swap, health check. |
| Frontends built per client on the deployment server, `scp`'d over | **Built once per release** and shared by every deployment on that server. Per-client values come from runtime config, not a rebuild. |
| `.env` files hand-typed (DB URL, CORS, ports) | **Env schema declared in vec-core.** Values are generated, computed (DB URL, CORS, domains), or entered in the UI. They're stored encrypted and validated per release. |
| `node_modules` duplicated per deployment, `ports.txt` | Docker images share layers, so one copy per version per server. A reverse proxy routes by domain, so there are no hand-picked ports. |
| No versioning | SemVer releases (`v1.4.2`) tied to commit SHAs, a changelog, and a version matrix of who runs what. |
| Plaintext `secrets/` folder on the deployment server | Encrypted secret store in the control plane DB. The deployment server is retired. |
| DNS A records (`admin.<code>.varion.one`, `api.…`, `csr.…`, `via.…`) added by hand in DO; nginx + certbot configured by hand per client | **DNS records created and removed by the control plane** (DO DNS API behind a DNS-provider interface). **Caddy** on each server issues and renews TLS automatically, and its routes are pushed by the agent. |
| Locked to DigitalOcean by the scripts | A provider interface (DigitalOcean first, AWS/others later). Everything after provisioning is provider-agnostic because of the agent. |

---

## 2. System overview

```mermaid
flowchart LR
  subgraph GH[GitHub]
    CORE[vec-core repo] -->|release-please tag vX.Y.Z| CI[GitHub Actions]
    CI -->|images| GHCR[(Container registry - DOCR)]
    CI -->|release manifest webhook| API
  end

  subgraph CP[Control plane - VEC Deploy]
    WEB[Web UI - Vue 3] <--> API[API + workers - Fastify/tRPC]
    API <--> PG[(Postgres - state, secrets enc., jobs, audit)]
  end

  subgraph S1[Client server e.g. VEC-Realm-1]
    AG1[deployer-agent] --> DK1[Docker: backends, meilisearch]
    AG1 --> CAD1[Caddy: TLS + routing + static frontends]
  end

  subgraph S2[Client server e.g. VEC-Realm-2]
    AG2[deployer-agent] --> DK2[Docker]
    AG2 --> CAD2[Caddy]
  end

  AG1 -- outbound WSS --> API
  AG2 -- outbound WSS --> API
  DK1 -.pull.-> GHCR
  DK2 -.pull.-> GHCR
  API -- provider API --> DO[DigitalOcean / AWS]
  API -- admin conn --> DBC[(Managed PG clusters Realm 1/2)]
  DK1 --> DBC
  DK2 --> DBC
```

There are three pieces:

1. **Release pipeline**, in vec-core CI. It turns a commit into an immutable, versioned release.
2. **Control plane**, the dashboard: web, API, and database. It is the source of truth for clients, servers, DB clusters, config, and desired versions, and it orchestrates jobs.
3. **Agent**, a small daemon on each server. It dials out to the control plane, reports status, and runs a fixed set of typed commands. It never takes arbitrary shell input from the network.

### Why an agent instead of SSH from the dashboard

- **No inbound access.** Servers only make outbound connections, so you can close SSH to the world.
- **Live status for free.** It runs heartbeats, container health, CPU/RAM/disk, and log streaming.
- **On-prem works later without redesign.** Machines at client sites sit behind NAT, so you can't SSH into them, but they can dial out. The future "local servers" phase is the same agent on a different box.
- **Provider-agnostic.** Once the agent is installed, DigitalOcean, AWS, Hetzner, and a box under someone's counter all look identical.

---

## 3. Release pipeline (vec-core)

### Versioning
- **Conventional Commits** plus **release-please** (GitHub Action). Merging to `main` keeps a "Release PR" open with the next version and changelog. Merging that PR tags `vX.Y.Z` and creates a GitHub Release.
- **Each component repo is versioned on its own.** The repos stay separate: `vec-core-backend`, `vec-core-admin`, and the optional `vec-core-csr` and `vec-core-inventory-assistant`. Each one gets release-please and its own tags (backend `v1.4.2`, admin `v1.6.0`, …). An optional component that rarely changes doesn't get empty version bumps.
- **Frontends declare which backend they work with.** Each frontend release states a compatible backend range, e.g. `"backend": ">=1.4.0 <2.0.0"`. The dashboard enforces it:
  - It won't deploy admin 1.6.0 onto a deployment whose backend is 1.3.x.
  - When you pick a backend upgrade, it offers the matching frontend versions alongside.
- **A deployment's version is the set of its component versions**, e.g. `nssc: backend 1.4.2 · admin 1.6.0 · via 0.9.1`. The fleet view's version column shows backend and admin, which most clients run.
- **Optional "VEC release" bundles.** A bundle is a named, tested combination such as `2026.12` = backend 1.4.2 + admin 1.6.0 + csr 1.1.0 + via 0.9.1. Bulk rollouts can target a bundle so you don't pick four versions each time. Bundles are created in the dashboard, so no repo restructuring is needed.
- SemVer meaning for VEC:
  - **patch**: fixes only, no migrations.
  - **minor**: features plus backward-compatible migrations.
  - **major**: requires manual steps or breaking migrations. The dashboard asks for explicit confirmation.
- Every artifact carries both labels: `version=1.4.2`, `commit=a1b2c3d`.

### Artifacts produced on a tag
| Artifact | Form |
|---|---|
| Backend | Docker image `registry.digitalocean.com/varion/vec-backend:1.4.2`. Multi-stage build, `npm ci --omit=dev`, Node LTS on Debian slim with the system libraries that puppeteer, canvas and tesseract need. Migrations and seeders are included. |
| Each frontend | Docker image `.../vec-admin:1.4.2` containing only the built `dist/`. The agent extracts it once per server. |
| `release.json` (one per component release) | The manifest: component, version, commit, image digest, and changelog. The backend's manifest adds the **env schema** and migration list. A frontend's adds its compatible backend range. Flags such as `requiresManualSteps` mark releases that need confirmation. It is posted to the control plane by webhook. |

The CI workflow, Dockerfile, and release-please config are the same in every component repo. They live once as a **reusable GitHub Actions workflow**, and each repo calls it with a few lines.

### Changes needed inside vec-core
These are based on the current code in `vec-core-backend` and `vec-core-admin`. Items 1–4 come from `vec-core-backend/docs/devops-pipeline-plan.md` (August 2026) and are still undone. No deploy system can do zero-downtime swaps until they are.

**Backend**
> **Done (uncommitted, branch `dev`):** items 1–3, plus a migration that replaces `sync()`. See the status note at the end of this list.

1. **Readiness endpoint.** The boot IIFE in `app.js` (sessions, locations, globals, users, …) isn't awaited, so the server takes traffic before it's ready. Add a `ready` flag and **`GET /healthz`**. It returns 503 until boot finishes, then `{ version, commit, migrations: { applied, pending } }`.
2. **Only one scheduler per database.** `schedulerService` and `expenseRecurrenceService` must take a Postgres advisory lock. Otherwise the old and new containers both fire jobs during a swap.
3. **Remove `db.sequelize.sync()`** (`app.js:394`). Migrations are the source of truth. Running every migration on an empty database and then `sync()` showed that `sync()` still created:
   - 3 tables: `DeliveryOptions`, `ProductVatTypes`, and `SalesQuota` (see the bug note below)
   - 15 indexes declared in the models, 14 of them unique constraints (brand/supplier names, product/category/tag slugs, the product join tables) plus the product trigram search index

   `20261201000001-replace-sequelize-sync.js` creates all of them only where missing, so it changes nothing on existing databases.
   - **Bug found:** the `SalesQuota` model uses table `"SalesQuota"`, which only `sync()` created, without the unique index. Migration `20260928000002` creates a separate `"SalesQuotas"` table with the unique index, and nothing uses it. The new migration keeps current behavior. Merging the two tables is a separate, deliberate fix.
4. **Expand/contract migrations**, enforced in CI: destructive operations such as `removeColumn` or `renameColumn` need an explicit marker. This keeps code rollback safe without a schema rollback. Seeders are already tracked (`seederStorage: "sequelize"`), so `db:seed:all` is safe on every deploy.
5. **Make hardcoded values configurable:**
   - `MEILI_HOST`: `bin/search.js` hardcodes `http://127.0.0.1:7700`, which doesn't work inside a container.
   - `CORS_ORIGINS` (a list): `globalsManager.getCORSEndpoints` only knows one `ADMIN_URI` and one `CSR_URI`, but a deployment now has `varion.one` hostnames plus custom-domain aliases. Keep the existing `*.remote.varion.one` tunnel rule.
6. **Env schema** (`env.schema.js`) declares every variable using today's names, so nothing is renamed:
   ```js
   module.exports = defineEnv({
     DB2_HOST:     { source: 'computed', from: 'database.host' },
     DB2_DATABASE: { source: 'computed', from: 'database.name' },
     DB2_USERNAME: { source: 'computed', from: 'database.user' },
     DB2_PASSWORD: { source: 'computed', from: 'database.password', secret: true },
     SEQUELIZE_MAX_CONNECTIONS: { source: 'computed', from: 'database.poolSize', default: 3 },
     ACCESS_TOKEN_SECRET: { source: 'generated', generator: 'random:64', secret: true },
     CORS_ORIGINS: { source: 'computed', from: 'domains.frontends' },
     MEILI_HOST:   { source: 'computed', from: 'server.meilisearch.url' },
     SEARCHKEY:    { source: 'computed', from: 'server.meilisearch.tenantKey', secret: true },
     SEARCH_INDEX_NAME: { source: 'computed', from: 'deployment.codename' },
     IMAGE_CDN_BASE_URL: { source: 'shared' },          // same for every client
     ACCESS_KEY_ID:      { source: 'shared', secret: true },
     SECRET_ACCESS_KEY:  { source: 'shared', secret: true },
     OPENAI_API_KEY:     { source: 'shared', secret: true },
   })
   ```
   - **`shared`** values are set once in the dashboard and inherited by every deployment. A deployment can override them.
   - The backend validates the schema at boot and refuses to start misconfigured. CI exports it into `release.json`.
   - The dev-only `DB1_*`/`DEV*` values and the on-prem `LOCAL_IP`/`PUBLIC_IP`/`*_PORT` values aren't part of the schema for droplets.
   - Because the dashboard knows every deployment's pool size, it can warn when the sum on one cluster gets near that cluster's `max_connections`.
7. **Upgrade Node 16 → 26 LTS: deferred.** First get the whole system working on **Node 16**, with containers, the dashboard and the first releases. Upgrade only after that, as its own release, so an upgrade problem is never mixed up with a deployment problem. Target: 26 LTS (supported until April 2029). This is based on a static audit of every installed production package, scanned for APIs that Node 22–26 removed, plus a check of the native addons. It needs two code changes:
   - **`canvas` 2.11.2 → 3.x.** 2.x is a NAN addon, which has to be compiled for each Node version. 3.x uses N-API with prebuilt binaries for Node 20+. The only use is `createCanvas` in `bin/printService.js`, which 3.x keeps.
   - **Replace `jsonwebtoken`** with `jose` or Node's own `crypto` HMAC. Even the latest `jsonwebtoken` (9.0.3) pulls in `buffer-equal-constant-time`, which reads `SlowBuffer.prototype` as soon as it is loaded. Node 25 removed `SlowBuffer`, so the backend would crash on startup. There is one `jwt.sign` call (`server/routes/auth.js`).

   On **Node 24** (supported until April 2028), only the `canvas` change is needed.

   Everything else checks out on 26:
   - `bcrypt` 5 is N-API, so its prebuilt binary works on any version.
   - puppeteer 13, tesseract.js 5, sequelize 6, pg 8, cls-hooked, socket.io 4, meilisearch and openai have no removed APIs on their load paths.
   - `tesseract.js` uses `fs.F_OK`. It is `undefined` on 25+, which `fs.access` treats as the default, so it still works.
   - `jade`'s `clean-css` calls `util.isRegExp`, which is gone, but only from a CSS filter. Every view is `.pug`, so it never runs. `jade` can be dropped.

   Verify it by booting the image on Node 26 against a test DB. `html-pdf`/phantomjs (invoices, delivery notes in `bin/pdfman.js`) isn't tied to the Node version, so replacing it can wait. The admin is built with webpack 4. The md4 workaround in `vue.config.js` already handles newer OpenSSL, and the Node used to build the admin doesn't affect the server at all.
8. **Dockerfile.** The backend image starts from `node:16-bullseye` until item 7 is done.

**Frontends** (admin, inventory-assistant, csr, and display/ec if they're in scope)

9. **Runtime config.** Today `App.vue` picks the API from `VUE_APP_*_ORIGIN/_ENDPOINT` values baked into a per-client build. Replace that with `GET /config.json` at boot, which Caddy serves per hostname:
   ```json
   { "apiUrl": "https://api.nssc.varion.one",
     "adminTitle": "…", "loginPageTitle": "…" }
   ```
   One build then serves every client.
   - The existing `*.remote.varion.one` rule (derive `<name>api` from `<name>`) stays as a fallback when there's no config, so tunnel deployments keep working.
   - Drop `puppeteer` from the admin's dependencies.
10. **Show the version** in the UI. It is injected at build as `__APP_VERSION__`.

### Will these changes break current deployments?
They can all be made now and deployed with today's manual `git pull` / pm2 process. The condition is that each change works the same as today when its new setting is missing:

| Change | Risk to current clients | How it stays safe |
|---|---|---|
| `/healthz` + `ready` flag | None | Additive. The boot sequence is unchanged; it only records when boot finishes. |
| Scheduler advisory lock | Very low | With one process per DB (today's setup) the lock is always granted, so behavior is unchanged. It only matters when two copies overlap. |
| Remove `sync()` | **Done, together with its replacement migration.** Without the migration, new clients would miss 3 tables and 15 indexes. | Tested both cases on a temporary database. A new DB gets everything from the migration, and `sync()` afterwards has nothing left to do. On an existing DB (today's state) the migration is a no-op. |
| CI check for destructive migrations | None | CI only; doesn't touch runtime. |
| `MEILI_HOST` | None | Defaults to `http://127.0.0.1:7700` when unset. |
| `CORS_ORIGINS` list | None | Added on top of `ADMIN_URI`/`CSR_URI` and the tunnel rule, which all keep working. |
| Env schema validation | **Could stop a backend from booting.** Strict mode refuses to start when a required value is missing. Today's hand-written `.env` files were never checked, so some likely lack a value the schema calls required, even though the app gets by without it. | Start in **warn-only** mode, which logs missing values and starts anyway. A deployment switches to strict once the dashboard writes its `.env`, because by then every value comes from the schema. |
| Dockerfile, release-please, reusable CI workflow | None | Additive files. Tags and GitHub Releases don't affect `git pull` deploys. |
| Admin `config.json` | None | If `/config.json` is missing (every current deploy), `App.vue` falls back to today's `VUE_APP_*` and tunnel logic. |
| Drop `puppeteer` from admin deps | None | Nothing in `vec-core-admin/src` imports it. It just stops downloading Chromium during admin builds. |
| `__APP_VERSION__` in the UI | None | Additive. |
| Node upgrade / replace html-pdf | **Real risk:** native modules (`bcrypt`, `canvas`), phantomjs install, PDF output | Kept separate, as above. Test on a demo deployment first. |

**Status of the backend changes** (in `vec-core-backend`, branch `dev`, not committed):
- `bin/readiness.js` + `GET /healthz`.
- `bin/backgroundJobsLock.js`. The schedulers, e-commerce sync, and product and stock sync run only in the process holding a Postgres advisory lock. The lock uses its own connection, outside the pool. A second process takes over within 15 s of the first stopping.
- `server/migrations/20261201000001-replace-sequelize-sync.js`, and `sync()` removed from `app.js`.
- Verified by booting two processes against a fresh, migrated database:
  - `/healthz` went 503 `starting` → 200 `ready`.
  - Only one process ran the jobs.
  - The second took over after the first was stopped.

**Runtime state on disk** (gitignored, per deployment)
- `public/`, `views/`, `sketches/`, `expenses/` (attachments) and `logs/` become a **per-deployment volume**: `/opt/vec/deployments/<code>/data/...`.
- These folders are included in backups and in moves between servers. Moving them to Spaces is a later improvement.
- `server/custom/` is regenerated at boot from `CustomController` rows. It stays inside the container, so nothing needs mounting. The deploy pipeline checks that it loads (6.3).

---

## 4. Server runtime layout

Every client server, whether droplet, EC2, or later on-prem, looks the same:

```
/opt/vec/
  agent/                    deployer-agent binary + config (server id, token)
  frontends/
    admin/1.4.2/            extracted once, shared by every deployment on 1.4.2
    admin/1.3.0/
    csr/1.4.2/
  deployments/
    nssc/
      backend.env           rendered by control plane, mode 600
      data/                 volume: public/ views/ sketches/ expenses/ logs/
      config.admin.json     runtime config served to the admin SPA
    perf/
      ...
  backups/                  temp only; dumps are shipped to object storage
Docker:
  network "vec"
  caddy                     :80/:443, automatic TLS, config pushed via admin API
  meilisearch               one per server, tenant-scoped keys per deployment
  vec-nssc-backend          image vec-backend:1.4.2
  vec-perf-backend          image vec-backend:1.3.0
```

- **No more duplicated `node_modules`.** Ten clients on 1.4.2 share one image. Nothing deletes old images or frontend versions automatically. The server page lists the ones no deployment uses, with their size and last use, for you to review and remove.
- **No ports to manage.** Caddy routes `api.nssc.varion.one` to container `vec-nssc-backend:3000` on the Docker network. `admin.nssc.varion.one` is served from `/opt/vec/frontends/admin/<version>` plus that deployment's `config.admin.json`.
- **Caddy replaces nginx + certbot.** It issues a certificate per hostname (HTTP-01) when a route is added and renews it automatically. The agent configures it through Caddy's admin API, so there are no config files to hand-edit.
- **Log rotation** is set at the Docker level, so disks don't silently fill.
- Memory per backend container is about the same as under pm2 (~40 MB). Docker adds ~50–80 MB per server. Realm-2 is at 83% RAM, so the agent reports memory and the dashboard warns before you place another deployment on a tight server.

> If you'd rather not use Docker, the fallback is the same design with Capistrano-style release directories (`/opt/vec/backend/releases/1.4.2` with a shared `node_modules`, run by pm2) managed by the agent. Docker is recommended: it gives immutable artifacts, the same behavior on any host, and clean rollbacks.

---

## 5. Control plane

### Tech stack

| Concern | Choice | Why |
|---|---|---|
| Language | **TypeScript** end-to-end (Go for the agent) | One language for UI and API, typed agent protocol |
| Repo | **pnpm + Turborepo** monorepo | `apps/web`, `apps/api`, `apps/agent`, `packages/*` |
| API | **Fastify + tRPC v11** | End-to-end types with no codegen. tRPC SSE subscriptions for live logs and status. |
| DB | **PostgreSQL 16** | You already operate it. It also hosts the job queue. |
| ORM | **Drizzle** | SQL-first, typed, light migrations |
| Jobs | **pg-boss** (Postgres-backed queue), added in Phase 2 | Durable deploy and rollout jobs, retries, and scheduling with no Redis. Phase 1 has no jobs. |
| Web | **Vue 3 + Vite + Vue Router + TanStack Query (Vue) + shadcn-vue + Tailwind** | The team already writes Vue. TanStack Query caches tRPC calls, and shadcn-vue/TanStack Table cover tables and forms. Talks to the API through tRPC's plain client. |
| Forms/validation | **zod** (shared with the API), vee-validate | One schema source |
| Auth | **Better Auth** with passkeys + TOTP | This app holds the keys to every client, so it needs strong auth |
| Network access | Dashboard reachable only via **Tailscale** (or Cloudflare Access) | Defense in depth. Agents connect to a separate public endpoint. |
| Secrets at rest | Envelope encryption (AES-256-GCM, Node's built-in crypto) with a master key from the environment (later AWS KMS / Vault) | Secrets in the DB are useless without the key. No native dependency. |
| Agent | **Go** single static binary, systemd service | ~10 MB RAM, no runtime to install, talks to the Docker Engine API and the Caddy admin API |
| Agent link | **Outbound WebSocket (WSS)**, JSON messages, per-agent token, typed by a shared JSON Schema | Works through NAT and firewalls. Go structs are generated from the same schema. |
| Registry | **DO Container Registry** (any OCI registry works) | The backend image is large (Chromium for puppeteer), and GHCR bills data transfer for private pulls outside Actions, while DOCR pulls within DigitalOcean are free. It's a standard OCI registry, so moving to ECR later means changing one URL. Each server gets a read-only pull token. |
| Object storage | S3-compatible (**DO Spaces** now, S3/R2 later) | DB backups before deploys, plus nightly dumps |
| Hosting | One small droplet, `docker compose` (api, worker, web, postgres) | Provider-agnostic itself |

### Domain model (core tables)

```
providers        id, kind (digitalocean|aws|manual), name, credentials_enc
servers          id, provider_id, external_id, name, region, public_ip, size,
                 agent_status, agent_version, last_seen_at, cpu/mem/disk snapshot
db_clusters      id, provider_id, external_id, name (Realm 1/2), host, port,
                 admin_user, admin_password_enc, ca_cert
clients          id, codename (nssc), display_name, contact, notes
deployments      id, client_id, name (prod|demo), server_id, db_cluster_id,
                 database_name, db_role,
                 status (provisioning|healthy|degraded|deploying|failed|stopped),
                 pinned (bool, exclude from bulk rollouts)
components       id, key (backend|admin|inventory-assistant|csr|ec|ec-backend|display|...), repo, kind (api|spa),
                 default_hostname_prefix (api|admin|csr|via), required (bool)
releases         id, component_id, version, commit_sha, channel (beta|stable|deprecated),
                 manifest (json: image, env schema, migrations, backend range, flags),
                 changelog, created_at
bundles          id, name (2026.12), release_ids[]  -- tested combinations
deployment_components  deployment_id, component_id, current_release_id,
                 desired_release_id, hostnames[]
shared_config    key, value_enc   -- CDN/Spaces keys, OpenAI key, …
config_values    deployment_id, key, value_enc, source (user|generated|computed|shared-override),
                 updated_by, updated_at
jobs             id, type (provision|deploy|rollback|restart|backup|import|...),
                 deployment_id?, server_id?, params, status, started/finished, actor
job_steps        job_id, seq, name, status, started/finished, output (log)
rollouts         id, release_id, strategy (waves), status
rollout_targets  rollout_id, deployment_id, wave, job_id, status
backups          id, deployment_id, kind (pre-deploy|nightly|manual), location, size
audit_log        actor, action, target, diff (secrets redacted), at
```

**Desired-state model.** You set the desired release per component on a deployment, or on many at once through a rollout or bundle. A worker reconciles current toward desired using a deploy job. The dashboard always shows drift, for example "nssc: backend running 1.3.0, desired 1.4.2".

---

## 6. Key workflows

### 6.1 Register infrastructure (one time)
- **Add provider**: paste a DO API token, stored encrypted.
- **Add DB cluster**: pick from the DO API listing (Realm 1, Realm 2) or enter manually. The dashboard stores admin credentials and CA cert.
- **Add server**, in one of two ways:
  - *Create*: pick provider, region, and size. The dashboard creates the droplet with **cloud-init** that installs Docker, Caddy, and the agent with a one-time bootstrap token.
  - *Adopt existing*: the dashboard shows a one-line install command (`curl … | sh -s -- --token …`) to run once on the existing droplet. This is the last time you need SSH on that box.

### 6.2 New client (replaces all the init scripts)
A wizard:
1. Codename, display name.
2. **Server**: pick an existing server (RAM/disk headroom shown) or create one.
3. **Database**: pick a cluster (any realm, independent of the server's realm).
4. **Components**: backend and admin are required. csr and inventory-assistant are optional checkboxes. A component can also be added to or removed from an existing deployment later.
5. **Domains**: derived from the codename and components using the existing convention `<component>.<codename>.varion.one`. The prefix for each component is a default you set once under **Settings → Components** (pre-filled as below). The wizard pre-fills each deployment's hostnames from it, and you can edit them per deployment:

   | Component | Hostname prefix |
   |---|---|
   | admin | `admin` |
   | backend | `api` |
   | csr | `csr` |
   | inventory-assistant | `via` |

   A records are created in the `varion.one` zone through the DO DNS API and point at the chosen server's IP. **You never add these by hand again.** Removing a deployment removes its records, and moving it to another server updates them. The DNS code sits behind a provider interface, so a later move to Cloudflare/Route 53 is a new adapter. Custom domains can be added here or later (see 6.6).
6. **Version**: latest stable by default.
7. **Config**: a form generated from that release's env schema. Generated and computed values are pre-filled, and you only enter the `user` ones.

The provision job then:
- Creates the database and a **dedicated role** in the cluster. That role owns only its DB, and `CONNECT` is revoked from public.
- Adds the server to the cluster's **trusted sources** (DO API).
- Generates secrets and renders the env.
- Runs the deploy pipeline (6.3) with the seed step enabled.
- Configures Caddy routes and TLS.
- Runs a health check and marks the deployment `healthy`.

### 6.3 Deploy / update one deployment
The pipeline runs on the server's agent, and each step is streamed live to the UI:
1. **Preflight**: release ≥ minimum upgrade path, frontend versions compatible with the target backend version, env schema satisfied (new required keys block the deploy until provided), disk/RAM ok, DB reachable.
2. **Pull** images (cheap if another deployment on the server already uses this version).
3. **Backup**: `pg_dump` of this client's DB, shipped to object storage.
4. **Migrate**: one-off container `sequelize db:migrate`.
5. **Seed**: one-off `sequelize db:seed:all`. Tracked, so only new seeders run.
6. **Start new backend** container alongside the old one, and wait for `/healthz` to report ready on the new version. If the client's custom controllers fail to load against the new code, this step fails, and the deploy aborts with that error shown.
7. **Switch** the Caddy upstream to the new container. Let the old one drain for about 90 s (print jobs, sockets), then stop it. It is kept, not removed, for instant rollback.
8. **Frontends**: extract the dist if it isn't already on the server, write `config.*.json`, and point the Caddy site root at the new version.
9. **Verify** with an external HTTPS check, then record `current_release`.

If anything fails before step 7, the old version keeps serving. A failed migration aborts. Migrations run in transactions, and the pre-deploy dump is there if you need it.

### 6.4 Rollback
Code rollback re-runs the deploy with the previous release and skips migrate and seed. It takes seconds because the image is still local. Expand/contract migrations keep the old code compatible with the new schema. A DB restore from the pre-deploy backup is a separate, explicit, confirmed action.

### 6.5 Bulk rollout
Pick a release, select deployments (filters: version, server, realm, tag), and choose waves. For example: wave 1 is `demo`, `systemdemo`, `testdemo`; wave 2 is 3 low-risk clients; wave 3 is the rest. Each wave proceeds only if the previous one is healthy. **Pinned** deployments are skipped. After it has run cleanly on demos, the release gets promoted from `beta` to `stable`.

### 6.6 Custom client domains (e.g. `admin.clientdomain.com`)
The `varion.one` hostname is always the **canonical** one, and a custom domain is an alias of it:

1. In the deployment, add `admin.clientdomain.com` as an alias of the admin component.
2. The CNAME **`admin.clientdomain.com` → `admin.nssc.varion.one`** is created one of two ways:
   - **The dashboard has access to that zone** (a zone you manage, or credentials you got for the client's provider, stored encrypted under Settings → DNS accounts): it creates the record itself through that provider's adapter (DigitalOcean first; Cloudflare, Route 53, GoDaddy, etc. are added as clients need them).
   - **No access**: the dashboard shows the exact record for you or the client to add by hand.
   - Because it's a CNAME to your record, moving the client to another server later only changes your `varion.one` A record. The client's DNS is never touched again.
   - For a bare apex domain (`clientdomain.com`), which can't be a CNAME, the dashboard gives an A record and marks that alias "pinned to IP". It warns you about it before a server move.
3. The dashboard checks DNS until the record resolves to the right server, then shows it as *verified*.
4. Caddy is configured with the alias and issues its certificate. Caddy's on-demand TLS is limited by an `ask` check against the agent's list of registered hostnames, so nobody can point a random domain at your server and get a certificate.
5. CORS origins and the frontend's `config.json` automatically include the alias.

### 6.7 Relationship to the `*.remote.varion.one` tunnel
The tunnel (`vec-core-admin/tunnel`) works like this:
- **frpc** runs on the local machine and dials out to **frps** on the `varion-wp-hosting` droplet (`ctl.remote.varion.one:7000`).
- That droplet's nginx holds the wildcard `*.remote.varion.one` certificate and routes by subdomain: `<name>` serves the frontend and `<name>api` serves the API.
- No DNS records are made per client because a single wildcard record points at the one frps box.

Should droplets use it too? No. Every droplet has a public IP, so routing all client traffic through one frps droplet would add a hop and a single point of failure. The automatic A records in 6.2 are just as hands-off. You still never touch the DigitalOcean DNS page.

**For the on-prem phase, the tunnel becomes a route type in the dashboard:**

| Route type | Used for | How hostnames work |
|---|---|---|
| `direct` | droplets | A records + Caddy |
| `tunnel` | on-prem | The agent installs and manages frpc for each deployment and writes the frpc config the install scripts generate today. The dashboard assigns `<name>`, rejects duplicates and shows tunnel status. |

That replaces the install scripts and the hand-edited `tunnel.json`.

Today one shared token lets anyone claim any subdomain. Later, frps's server-side plugin can call the dashboard to authorize each tunnel, so each machine only gets its own names.

### 6.8 Day-to-day operations from the UI
Restart, stop or start, live logs, run a pending migration, edit config (diffed, audited, with an optional restart), on-demand backup or download, rotate the DB password or JWT secret, and move a deployment to another server or cluster (backup, restore, redeploy).

---

## 7. Dashboard screens

- **Fleet overview**: every deployment as a row with client, server, DB cluster, version (with a drift badge), status, uptime, and last deploy. Filter and multi-select for bulk actions.
- **Version matrix**: releases × deployment count, plus who is behind by how much.
- **Client / deployment detail**: status, health history, config (secrets masked, reveal is audited), domains, deploy history, backups, and logs.
- **Servers**: resources, agent status, the deployments it hosts, and images or frontends present.
- **DB clusters**: the databases on each, sizes, and connection counts.
- **Releases**: changelog, manifest, env schema diff vs the previous release, channel promotion.
- **Jobs**: live step-by-step output, plus history.
- **Audit log**.

---

## 8. Security

- The control plane is the most sensitive system you run. It sits behind Tailscale/Access, uses passkeys + TOTP, and audits every action.
- The agent accepts **only typed commands** (`deploy`, `restart`, `logs`, `backup`, …), not arbitrary shell. If a "run command" escape hatch is ever added, it should require re-auth and be audited.
- Each agent has its own token, revocable from the UI. Its pull token for GHCR is read-only.
- Each client DB has its own role. No backend connects as `doadmin`. Existing clients get migrated to per-client roles during import.
- Secrets are encrypted at rest and only decrypted in the worker when rendering for a deploy. They are never logged.
- After cutover, these are destroyed or archived: the plaintext `secrets/` folder, per-client repos, the deployment server, and the `.env-<client>` files kept in the `vec-core-backend` folder on dev machines. Their values are imported into the dashboard first.

---

## 9. Migration from the current setup (phased)

Each phase is useful on its own and low risk.

**Phase 0: vec-core readiness.** The "Changes needed inside vec-core" list in section 3. Start with `vec-core-backend` items 1–3 (`/healthz`, scheduler lock, removing `sync()`), because they also make today's manual deploys safer. Then do the env schema, Dockerfile and shared release workflow, the admin's runtime config, and the first tagged release of backend and admin. Per-client repos no longer drift, so there's no code to fold back into core.

**Phase 1: read-only dashboard.** Control plane skeleton, auth, providers, servers, and DB clusters. Install the agent on Realm 1 and Realm 2 alongside the existing pm2 setup. The agent **discovers** pm2 processes and nginx sites (`/etc/nginx/sites-enabled`: hostname to port or dist root), and the control plane reads the `varion.one` DNS records. Together these let it pre-fill the client list:

| Source | What it gives |
|---|---|
| DNS | codename, components, server IP |
| nginx | which port or folder each hostname uses |
| pm2 | the process and its health |

The dashboard also flags mismatches, such as a DNS record pointing at a server that no longer hosts that client, or a pm2 process with no domain. You get a live fleet view with nothing changed on the servers.

**Phase 2: new deploy path on demos.** Docker, Caddy, and the deploy pipeline, piloted on `demo` / `systemdemo` / `testdemo`.

**Phase 2.5: swap nginx for Caddy, one server at a time.** Two proxies can't both bind ports 80/443, so the switch is per server, not per client:
1. The agent generates a Caddy config equivalent to the discovered nginx sites. Routes for not-yet-imported clients still point at their existing pm2 ports and dist folders.
2. Stop nginx and start Caddy. Caddy issues fresh certificates (DNS already points there).
3. If anything is wrong, stop Caddy and start nginx again to roll back.

Certbot and nginx are removed once the server is stable. After this, importing a client only changes its Caddy routes.

**Phase 3: import existing clients one at a time.** The *Import* job:
1. Reads the existing `.env` through the agent and maps it to the schema. Unknown keys are flagged and the values stored encrypted.
2. Creates a per-client DB role.
3. Determines which backend release the client's database is on by comparing its `SequelizeMeta` (applied migrations) with each release's migration list. That release, or the nearest newer one, gets deployed, so the switch never runs unexpected migrations.
4. Starts the container next to the pm2 process and switches routing.
5. Stops the pm2 process but leaves it for rollback.

Once all clients on a server are imported, remove pm2, the old folders, and the `node_modules` copies.

**Phase 4: full provisioning.** Droplet creation via cloud-init, the new-client wizard, and DNS automation. Retire the deployment server and the init scripts. Archive the per-client GitHub repos (`vec-<client>-backend/-admin/-…`) first, delete them once nothing references them, and leave unrelated projects such as `oem` alone.

**Phase 5: fleet features.** Bulk rollouts with waves, nightly backups, alerts (email/Telegram/Discord on unhealthy, disk >85%, or a failed job), and a report of unused images and frontend versions per server (nothing is deleted automatically).

**Later:** an AWS provider, on-prem agents at client sites, and metrics/log retention (Prometheus/Loki) if Postgres snapshots stop being enough.

---

## 10. Build vs. buy note

Coolify, Dokploy, and Kamal cover generic "deploy a container to a server". They don't model **one codebase × many tenants**: per-tenant DB provisioning on shared clusters, a schema-driven env per release, a version matrix, and wave rollouts. That tenant layer is the value here. The plan reuses standard parts (Docker, Caddy, an OCI registry, pg-boss) and only builds that layer plus a thin agent.

---

### Compared with `vec-core-backend/docs/devops-pipeline-plan.md`
That plan proposed GitHub Actions running **Kamal** over SSH for droplets, plus a separate pull agent for on-prem, with a thin console calling `workflow_dispatch`.

**What this design keeps from it:**
- all the app changes (its section 3)
- one image for every tenant, with per-tenant env, volumes and DB
- pre-migration dumps
- canary waves
- expand/contract migrations

**Where it differs, and why:**

| Earlier plan | This design | Why |
|---|---|---|
| Kamal over SSH, plus a separate pull agent for on-prem | One agent everywhere | You want everything driven from the UI with no SSH. On-prem needs an agent anyway, so using it for droplets too means one deploy path instead of two. |
| Console as a remote control for GitHub Actions | Control plane that holds state | Provisioning DBs and DNS, encrypted config, the version matrix and live status need a real database. The Actions run log can't be the system of record. |
| kamal-proxy | Caddy | Caddy does the same health-checked switch and draining, plus automatic TLS for custom domains with an allow-list. |
| Admin on Cloudflare Pages | Admin on the client's server | Keeps the current setup and keeps custom domains in one place. Pages remains a fine option later. |

---

## 11. Decisions and open questions

**Decided**
- vec-core is several repos. **backend and admin are required**. Every other `vec-*` repo (inventory-assistant `via`, csr, ec, ec-backend, display, …) is an **optional component**. Adding a component means adding a row: repo, kind (api or spa), hostname prefix, and env schema. No dashboard code changes.
- Per-client repos no longer drift. They get removed, and other unrelated projects stay out of scope.
- Domains: `<component>.<codename>.varion.one` is created automatically, and client custom domains are aliases set up by CNAME (6.6).
- Meilisearch: one per server.
- Master/slave product sync is configured inside the VEC app, so the dashboard doesn't need to model it.
- `gateKeep` licensing is deprecated and ignored.
- print-server and `ppm.workforce`: out of scope.
- Hostname prefixes: configurable defaults per component in Settings, editable per deployment.
- Node: everything ships on **Node 16** first. Upgrading to 26 LTS (after the `canvas` and `jsonwebtoken` changes, section 3 item 7) comes later as its own step.
- One deployment per client today. The model still allows more (e.g. prod + training) if that's ever needed.
- DNS: you control `varion.one`. For custom domains you either manage the zone yourself or get credentials for the client's DNS provider. The dashboard manages those records too when it has credentials, and shows instructions otherwise (6.6).
- Web UI: Vue 3, matching the rest of vec-core.

**Open**: none right now.

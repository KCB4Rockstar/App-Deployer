# App Deployer

A personal, general-purpose deployment dashboard. It deploys, updates and monitors my apps on my own servers and
on local machines. It started as a copy of Varion's **VEC Deploy** (`D:\Files\Varion\varion\vec-deployment`), which
deployed one product (VEC Core) for Varion's clients on DigitalOcean. This repo is being turned into something
general. **[docs/CONVERSION.md](docs/CONVERSION.md) is the plan and its current state: read it before changing
anything, and keep it up to date as work lands.**

The git history comes from VEC Deploy, and its commit messages are detailed. Use `git log` / `git show` to learn
why something was built the way it was. Commits from before the split talk about clients, droplets and
`varion.one`. That's expected.

## Where this is going

- **First target: my local Ubuntu server hosts my apps**, reached from the internet on **my own domain (`fellaguy.in`), whose DNS
  is on Cloudflare**. Apps go one level under it (`<main name>.fellaguy.in`, `<main name>-<prefix>.fellaguy.in`), checked to fit before deploying. Cloudflare is added as a provider (DNS, probably tunnels and R2). See CONVERSION.md.
- **DigitalOcean stays.** I'm not using it now, but its code (droplets, DO DNS, Spaces) is kept working as an
  optional provider. Don't remove it. Make it optional where it's assumed, so everything works with no DO account at
  all. Database clusters (DO managed databases) were removed on 2026-12-20: every deployment's database is on its
  server's own Postgres.
- **Keeping:** the Go agent on every machine (outbound WSS, typed commands only, never arbitrary shell), tunnels for
  machines behind NAT, Postgres databases with backups and restore, Caddy on servers, releases from GitHub/GHCR,
  alerts, logs and metrics.
- **Generic apps, not one product.** The "apps + components" model (`apps`, `components` tables, Settings →
  Components) is the base to build on. VEC-only features (report seeds, legacy nginx/pm2 discovery and migration,
  the old-search cleanup) get removed, not generalized.
- **Single user.** "Clients" can become projects or environments. Multi-tenant features are not needed.

## Layout

| Path | What |
|---|---|
| `apps/api` | Fastify + tRPC API, Better Auth, Drizzle (Postgres). Also serves the agent endpoint on its own port. `src/deploy/*` is the domain logic, `src/routers/*` the tRPC routers, `src/db/schema.ts` the schema, `src/agent/*` the agent hub, tasks, releases and changelog. |
| `apps/web` | Vue 3 + Vite + Tailwind dashboard (`src/pages`, `src/components`) |
| `apps/agent` | The Go agent (`deployer-agent`). `setup/*.sh` are the server setup steps it runs. `build.ps1` / `Makefile` build `bin/`. |
| `packages/shared` | Agent protocol (zod). `apps/agent/protocol.go` mirrors it by hand. |
| `deploy/` | Caddyfile and systemd unit for hosting the dashboard itself |
| `tunnel/` | Script that publishes the dashboard through an frp server of your own (to be replaced by Cloudflare Tunnel) |
| `docs/` | ARCHITECTURE, SELF-HOSTING, SERVER-LAYOUT: written for VEC Deploy, useful for how things work |

## Running it

Node 24 (`.nvmrc`), pnpm, PostgreSQL, Go 1.24+ for the agent.

```
pnpm install
pnpm db:migrate
pnpm user:create <username> "Name"   # asks for the password
pnpm dev                      # web on :5190, API on :4100, agent endpoint on :4101
.\apps\agent\build.ps1        # agent binaries into apps/agent/bin
```

`apps/api/.env` comes from `.env.example`. Use a new database and new `MASTER_KEY` / `BETTER_AUTH_SECRET`. Nothing
here shares data or secrets with VEC Deploy.

Checks: `pnpm typecheck`, `pnpm --filter @deployer/api test`, and after protocol changes
`pnpm --filter @deployer/shared protocol:schema`. Keep `apps/agent/protocol.go` in step with it.

## Working rules

- The agent protocol is versioned. A new feature checks the agent version (see `*_AGENT_SINCE` constants), and
  agent changes bump the version in `apps/agent/build.ps1` with a line in `apps/api/src/agent/changelog.ts`.
- Schema changes go through Drizzle: edit `schema.ts`, then `pnpm db:generate`. Don't hand-edit old migrations.
- Secrets (provider tokens, DB passwords, tunnel tokens) are encrypted with `MASTER_KEY` (`src/crypto.ts`). Never
  store or log them in plain text.
- `docs/APP-GUIDE.md` is what converts an app's repo to deploy here (downloadable from Settings → Apps and the Apps
  page, built into the web app). When a change to the deployment system means apps need to change to keep working
  (what's in `deployer.json`, the environment a container gets, ports, health checks, migrations, databases), update
  the guide in the same change.
- Never point anything at Varion infrastructure: `*.varion.one`, `ctl.remote.varion.one`, the
  `Varion-Technologies` GitHub org or GHCR images.

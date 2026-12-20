# App Deployer

A personal dashboard that deploys, updates and monitors my apps on my own servers and local machines. Each machine
runs a small Go agent that dials out to the dashboard over one WebSocket and only runs typed commands, never
arbitrary shell. The dashboard handles DNS, tunnels for machines behind NAT, Caddy routes, Postgres databases with
backups and restores, releases from GitHub/GHCR, alerts, logs and metrics.

It started as a copy of VEC Deploy, a single-product deployment dashboard, and is being made general.
**[docs/CONVERSION.md](docs/CONVERSION.md) is the plan and its current state.** The other files in `docs/` were
written for VEC Deploy: they're still accurate about how most things work, but name its product, domain and
servers.

| Path | What |
|---|---|
| `apps/api` | Fastify + tRPC API, Better Auth, Drizzle (Postgres). Also runs the agent endpoint on its own port. |
| `apps/web` | Vue 3 + Vite + Tailwind dashboard |
| `apps/agent` | `deployer-agent`, the Go daemon installed on each server |
| `packages/shared` | Agent protocol (zod), shared by the API and mirrored by the Go agent |
| `deploy/` | Caddyfile and systemd unit for hosting the dashboard itself ([docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)) |

## Requirements

- Node 24 (`.nvmrc`) and pnpm (`corepack enable pnpm`).
- PostgreSQL for the dashboard's own data.
- Go 1.24+ to build the agent.

## First run

1. Create a database and role, for example:
   ```sql
   create role app_deployer login password '<password>';
   create database app_deployer owner app_deployer;
   ```
2. Copy `apps/api/.env.example` to `apps/api/.env` and fill in `DATABASE_URL`. Generate `MASTER_KEY` and
   `BETTER_AUTH_SECRET` with the commands in that file. **Back up `MASTER_KEY`**: without it, the stored provider
   tokens and database passwords can't be decrypted.
3. Install and migrate:
   ```
   pnpm install
   pnpm db:migrate
   ```
4. Create your account (public sign-up is disabled):
   ```
   pnpm user:create <username> "Your Name"   # asks for the password
   ```
5. Start it: `pnpm dev`, then open http://localhost:5190. Add a passkey or authenticator app under
   Settings → Security.
6. Build the agent: `.\apps\agent\build.ps1` on Windows, or `make -C apps/agent` on Linux/macOS. It writes
   `apps/agent/bin/`, which the API serves to new servers.

## Ports

| Port | Serves | Exposure |
|---|---|---|
| 5190 | Web (dev) | You |
| 4100 | Dashboard API (`/trpc`, `/api/auth`) and, with `pnpm start`, the built web app | Private, or behind Caddy / a tunnel |
| 4101 | Agent WebSocket, install script, agent binaries | Reachable by the servers. Every connection needs a valid agent token. |

## Checks

```
pnpm typecheck
pnpm --filter @deployer/api test
pnpm --filter @deployer/shared protocol:schema   # after changing the agent protocol; keep apps/agent/protocol.go in sync
```

## Publishing the dashboard

The dashboard deploys itself: it's an app like any other (`deployer.json` at the root, image built by
`.github/workflows/image.yml` from a version tag) and runs on a server through that server's Cloudflare Tunnel.
docs/SELF-HOSTING.md covers moving a dashboard there (Settings → Hosting). Passkeys are tied to `WEB_ORIGIN`, so add
them while signed in through that address.

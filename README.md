# App Deployer

A personal dashboard that deploys, updates and monitors my apps on my own servers and local machines. Each machine
runs a small Go agent that dials out to the dashboard over one WebSocket and only runs typed commands, never
arbitrary shell. The dashboard handles DNS, tunnels for machines behind NAT, Caddy routes, Postgres databases with
backups and restores, releases from GitHub/GHCR, rollouts, alerts, logs and metrics.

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
| `tunnel/` | Publishes a dashboard running on this machine through an frp server of your own |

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

## Publishing a dashboard that runs on this machine

Until the Cloudflare Tunnel work lands (CONVERSION.md, step 3), `tunnel/tunnel.ps1` publishes it through an frp
server of your own:

1. In `apps/api/.env` set `WEB_ORIGIN=https://deployer.<domain>`,
   `EXTRA_ORIGINS=http://localhost:4100,http://localhost:5190` and
   `AGENT_PUBLIC_URL=wss://deployerapi.<domain>/agent/ws`.
2. `pnpm start` builds the web app and serves it from the API on port 4100.
3. Put the frps token in `tunnel/.token` (gitignored), then run
   `.\tunnel\tunnel.ps1 -Server <frps host> -Domain <domain> -Frpc <path to frpc.exe>` and leave it open.

Passkeys are tied to `WEB_ORIGIN`, so add them while signed in through that address.

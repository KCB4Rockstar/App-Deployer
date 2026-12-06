# VEC Deploy

The dashboard that deploys, updates and monitors VEC Core client deployments. The design is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); where everything lives on a server's disk is in
[docs/SERVER-LAYOUT.md](docs/SERVER-LAYOUT.md).

**Status: Phase 1 (read-only fleet view).** Sign-in, servers with the agent, DB clusters, provider accounts, DNS
zones, and a client list discovered from DNS + nginx + pm2. Nothing on the servers, the clusters or DNS is changed.

| Path | What |
|---|---|
| `apps/api` | Fastify + tRPC API, Better Auth, Drizzle (Postgres). Also runs the agent endpoint on its own port. |
| `apps/web` | Vue 3 + Vite + Tailwind dashboard |
| `apps/agent` | `vec-agent`, the Go daemon installed on each server |
| `packages/shared` | Agent protocol (zod), shared by the API and mirrored by the Go agent |

## Requirements

- Node 24 (`.nvmrc`) and pnpm (`corepack enable pnpm`). This is only for the control plane; client backends stay on
  Node 16.
- PostgreSQL for the control plane's own data (its own database, not a client cluster).
- Go 1.24+ to build the agent.

## First run

1. Create a database and role for the control plane, for example:
   ```sql
   create role vec_deploy login password '<password>';
   create database vec_deploy owner vec_deploy;
   ```
2. Configure the API: copy `apps/api/.env.example` to `apps/api/.env` and fill in `DATABASE_URL`. Generate
   `MASTER_KEY` and `BETTER_AUTH_SECRET` with the commands in that file. **Back up `MASTER_KEY`**: without it, the
   stored provider tokens and cluster passwords can't be decrypted.
3. Install and migrate:
   ```
   pnpm install
   pnpm db:migrate
   ```
4. Create your account (public sign-up is disabled):
   ```
   pnpm user:create you@example.com "Your Name"
   ```
5. Start it: `pnpm dev`, then open http://localhost:5173. Add a passkey or authenticator app under
   Settings → Security.
6. Build the agent: `.\apps\agent\build.ps1` on Windows, or `make -C apps/agent` on Linux/macOS. It writes
   `apps/agent/bin/`, which the API serves to new servers.

## Ports

| Port | Serves | Exposure |
|---|---|---|
| 5173 | Web (dev) | You |
| 4000 | Dashboard API (`/trpc`, `/api/auth`) | Private: localhost / Tailscale only |
| 4001 | Agent WebSocket, install script, agent binaries | Reachable by client servers. Every connection needs a valid agent token. |

## Checks

```
pnpm typecheck
pnpm --filter @vec/api test
pnpm --filter @vec/shared protocol:schema   # after changing the agent protocol; keep apps/agent/protocol.go in sync
```

## Testing through the remote.varion.one tunnel

For testing before the dashboard has its own droplet, it can be published through the existing frp tunnel:

1. In `apps/api/.env` set `WEB_ORIGIN=https://vecdeploy.remote.varion.one`,
   `EXTRA_ORIGINS=http://localhost:4000,http://localhost:5173` and
   `AGENT_PUBLIC_URL=wss://vecdeployapi.remote.varion.one/agent/ws`.
2. `pnpm start` builds the web app and serves it from the API on port 4000.
3. Put the shared tunnel token in `tunnel/.token` (gitignored), then run `.\tunnel\tunnel.ps1` and leave it open.

The dashboard is then at https://vecdeploy.remote.varion.one and agents dial `vecdeployapi`. Passkeys are tied to
`WEB_ORIGIN`, so add them while signed in through the tunnel address.

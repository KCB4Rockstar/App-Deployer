# Where things live on a server

> **Written for VEC Deploy.** Names have been updated (agent 0.34.0: `/opt/deployer`, `deployer-*` containers, the
> `deployer` network); the VEC-specific parts (pm2, nginx, Meilisearch) are still described (see [CONVERSION.md](CONVERSION.md)).

What VEC Deploy and its agent put on a client server's disk, and where. The layout is the same on every Linux
server, cloud or local; Windows machines run the same thing inside WSL (see the end).

```
/var/lib/docker/                    Docker's own store (Docker's default, the agent doesn't move it)
  ├─ image layers                   shared pool: base OS, Node, Chromium, node_modules, app code
  ├─ containers/                    each running container's thin writable layer + its logs
  └─ volumes/
       ├─ deployer_caddy_data            Caddy's HTTPS certificates
       ├─ deployer_caddy_config
       └─ deployer_meili_data            the Meilisearch indexes

/opt/deployer/                           everything VEC Deploy creates itself
  ├─ deployments/<client>/
  │    ├─ backend.env               the client's settings (passwords etc.), mode 600
  │    └─ backend/                  files that outlive containers, mounted into /app/…
  │         ├─ public/  views/  sketches/  expenses/  logs/
  ├─ frontends/<client>/admin/      admin builds: the live one + one to roll back to (Caddy serves these)
  ├─ caddy/
  │    ├─ caddy.json                Caddy's starting config
  │    └─ run/                      admin socket + access log
  ├─ meili/meili.env                Meilisearch master key, mode 600
  ├─ lan/                           nginx sites set aside by local network access
  ├─ hostnet                        marker: this machine uses host networking
  └─ archive/                       old pm2 app folders packed by the server cleanup (.tar.gz)

/etc/deployer-agent/                     agent config, tunnel config (frpc.toml)
/etc/systemd/system/                deployer-agent.service, deployer-tunnel.service
/etc/nginx/vec-disabled/            nginx sites the server cleanup took out of use
/var/lib/postgresql/                local servers' Postgres data (cloud servers use the managed cluster)
/var/backups/deployer-agent/             dumps of local databases before upload
/usr/lib, /usr/share/fonts          host print libraries, only where a backend still runs on pm2
```

The paths are set in the agent: `apps/agent/deploy.go` (`/opt/deployer`, deployments, the backend's data folders),
`frontend.go`, `lan.go`, `hostmode.go`, `servercleanup.go`, `localbackup.go`, `tunnel.go`, and the setup scripts in
`apps/agent/setup/` (Caddy and Meilisearch containers and their volumes).

## The old pm2 setup

Not in a fixed place: each app sits wherever it was cloned (e.g. `/root/vec-core-backend`), with pm2's state in
`/root/.pm2` or `/home/<user>/.pm2`, and nginx's sites in `/etc/nginx/sites-enabled/` and `/etc/nginx/conf.d/`. The
server cleanup packs those app folders into `/opt/deployer/archive` (without `node_modules`) and deletes them.

## Windows machines (WSL)

Everything above lives inside the WSL Linux system. WSL keeps that whole system in one virtual disk file
(`ext4.vhdx`) on the Windows drive, so Docker's image pool, `/opt/deployer` and the rest all count against that file;
where it is depends on how the distro was installed. The old setup is on the Windows side: pm2 for Windows apps in
their own folders, and Windows Postgres under `C:\Program Files\PostgreSQL\<version>\` unless installed elsewhere.

## What takes the space

The Docker image pool is the largest, a few GB per server, shared by all its clients: one copy of each layer, however
many containers or versions use it. Next are the clients' `public/`, `sketches/` and `expenses/` folders under
`/opt/deployer/deployments`. Everything else is small. Old images are never removed automatically; the cleanup report
highlights them for checking.

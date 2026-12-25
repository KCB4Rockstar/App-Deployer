// Messages exchanged between deployer-agent (Go, on each server) and the control plane over one outbound WebSocket.
// Every message is a JSON object with a `type`. The agent only ever runs commands from `CommandName`; there is no
// free-form shell. The Go structs in apps/agent/protocol.go mirror these shapes; `pnpm protocol:schema` writes the
// JSON Schema both sides are checked against.
import {z} from 'zod'

export const PROTOCOL_VERSION = 1

// ---- agent -> control plane -------------------------------------------------------------------------------------

export const HostFacts = z.object({
  hostname: z.string(),
  os: z.string(), // e.g. "Ubuntu 22.04.4 LTS"
  kernel: z.string(),
  arch: z.string(),
  cpus: z.number().int(),
  memTotalBytes: z.number(),
  publicIp: z.string().nullable(),
  /** Running in WSL on a Windows machine (agents from 0.10.0). */
  wsl: z.boolean().optional(),
})
export type HostFacts = z.infer<typeof HostFacts>

export const Hello = z.object({
  type: z.literal('hello'),
  protocol: z.number().int(),
  agentVersion: z.string(),
  facts: HostFacts,
})

export const DiskUsage = z.object({mount: z.string(), totalBytes: z.number(), usedBytes: z.number()})

export const Heartbeat = z.object({
  type: z.literal('heartbeat'),
  uptimeSeconds: z.number(),
  load1: z.number(),
  memUsedBytes: z.number(),
  disks: z.array(DiskUsage),
})
export type Heartbeat = z.infer<typeof Heartbeat>

/** One pm2 process, from `pm2 jlist`. Agents from 0.39.0 don't read pm2: Inventory.pm2 is always empty. */
export const Pm2Process = z.object({
  name: z.string(),
  pmId: z.number().int(),
  status: z.string(), // online | stopped | errored | ...
  cwd: z.string().nullable(),
  script: z.string().nullable(),
  nodeVersion: z.string().nullable(),
  restarts: z.number().int(),
  uptimeSeconds: z.number().nullable(),
  memoryBytes: z.number(),
  cpuPercent: z.number(),
  /** PORT from the process env when pm2 exposes it. */
  port: z.number().int().nullable(),
  user: z.string().nullable(),
  /** Run by pm2 for Windows on the machine the agent's WSL runs on (agents from 0.14.0); only read, never acted on. */
  windows: z.boolean().optional(),
})
export type Pm2Process = z.infer<typeof Pm2Process>

/** One `server { }` block from an enabled nginx site. Agents from 0.39.0 don't list them: Inventory.nginx is always empty. */
export const NginxSite = z.object({
  file: z.string(),
  serverNames: z.array(z.string()),
  listen: z.array(z.string()),
  ssl: z.boolean(),
  root: z.string().nullable(),
  proxyPass: z.string().nullable(),
})
export type NginxSite = z.infer<typeof NginxSite>

/**
 * The standard setup of a server, in the order it runs. The scripts are built into the agent, so the control plane
 * can only ask for a step by name, never send its own commands.
 *   updates  stops Ubuntu's automatic updates from restarting Docker or containerd (updates still install)
 *   swap   a 2 GB swap file, so a deploy on a 2 GB droplet doesn't get killed for memory
 *   docker Docker Engine + compose from Docker's apt repository, log rotation, the `deployer` network and /opt/deployer
 *   caddy  Caddy in Docker on ports 80/443, serving TLS for every deployment
 *   caddy-local  Caddy on a local machine's own network, on 127.0.0.1:8090 behind the tunnel
 *   wsl-mirrored  WSL's mirrored networking, on a machine whose agent runs in WSL
 *   postgres-local  a PostgreSQL of the machine's own, for apps that keep their database there
 * Agents before 0.39.0 also had print (print-service libraries) and meilisearch / meilisearch-local (VEC's search).
 */
export const SetupStep = z.enum(['updates', 'swap', 'docker', 'caddy', 'caddy-local', 'wsl-mirrored', 'postgres-local'])
export type SetupStep = z.infer<typeof SetupStep>

/** Steps agents before 0.39.0 still report (VEC's print libraries and Meilisearch): accepted, then ignored. */
export const RetiredSetupStep = z.enum(['print', 'meilisearch', 'meilisearch-local'])

export const SetupCheck = z.object({
  step: z.union([SetupStep, RetiredSetupStep]),
  /** done: in place. missing: can be installed. blocked: can't be installed yet; `detail` says why. */
  state: z.enum(['done', 'missing', 'blocked']),
  detail: z.string().nullable(),
})
export type SetupCheck = z.infer<typeof SetupCheck>

/**
 * One release of a deployment's component on the server: a container the agent started (found by its labels), or
 * for a static frontend, a release folder (`container` is then the folder name and `state` is "files").
 */
export const DeployedContainer = z.object({
  code: z.string(), // deployment codename
  component: z.string(), // component key, e.g. backend
  container: z.string(),
  image: z.string(),
  version: z.string(),
  state: z.string(), // docker state: running | exited | created | ..., or "files" for a frontend release
  /** docker health: healthy | unhealthy | starting, or null without a health check. */
  health: z.string().nullable(),
  startedAt: z.string().nullable(),
  /** The container Caddy sends this component's traffic to. Older ones are kept stopped for a rollback. */
  live: z.boolean(),
  /** A running container's memory use (agents from 0.17.0). */
  memoryBytes: z.number().optional(),
})
export type DeployedContainer = z.infer<typeof DeployedContainer>

export const Inventory = z.object({
  type: z.literal('inventory'),
  collectedAt: z.string(), // ISO time on the agent
  /** Always empty (and pm2Error null) from 0.39.0: the agent no longer reads pm2. */
  pm2: z.array(Pm2Process),
  /** Set when pm2 couldn't be read (not installed, permission error). */
  pm2Error: z.string().nullable(),
  /** Always empty (and nginxError null) from 0.39.0. */
  nginx: z.array(NginxSite),
  nginxError: z.string().nullable(),
  docker: z.object({available: z.boolean(), version: z.string().nullable()}),
  /** Always {running: false, version: null} from 0.39.0: Meilisearch is no longer set up. */
  meilisearch: z.object({running: z.boolean(), version: z.string().nullable()}),
  /** How far the server is through the standard setup. Missing from agents older than 0.2.0. */
  setup: z.array(SetupCheck).optional(),
  /** Containers of deployments run by the agent. Missing from agents older than 0.3.0. */
  deployments: z.array(DeployedContainer).optional(),
  /** The frp tunnel the agent runs (deployer-tunnel) and any older tunnels found on the machine. From 0.10.0. */
  tunnel: z.lazy(() => TunnelStatus).optional(),
  /** The Cloudflare Tunnel the agent runs (deployer-cloudflared), when it's installed. From 0.35.1. */
  cloudflared: z.lazy(() => CloudflaredStatus).optional(),
  /**
   * Databases named in the local machine's deployments' settings (DATABASE_URL or DB2_*), with the dumps kept on the
   * machine. From 0.11.0; until 0.39.0 also those in pm2 apps' .env files.
   */
  databases: z.array(z.lazy(() => LocalDatabase)).nullable().optional(),
  /** The pg_dump local backups would use ("pg_dump (PostgreSQL) 16.4"), or null when none is installed. From 0.11.0. */
  pgDump: z.string().nullable().optional(),
  /**
   * Disk each client's own files take, measured at most hourly (agents from 0.17.0): `clients` by deployment codename
   * (/opt/deployer/deployments and /opt/deployer/frontends). `pm2` (by pm2 app name) is always empty from 0.39.0.
   */
  usage: z.object({measuredAt: z.string(), clients: z.record(z.string(), z.number()), pm2: z.record(z.string(), z.number())}).optional(),
  /** The machine's private IPv4 addresses on its network cards, for local network access. From 0.18.0. */
  lanAddresses: z.array(z.string()).optional(),
  /** The machine's hostname, and whether <hostname>.local is answered on its network (avahi runs). From 0.19.0. */
  localName: z.object({hostname: z.string(), mdns: z.boolean()}).optional(),
})
export type Inventory = z.infer<typeof Inventory>

/**
 * A database a local server's deployments use, from their settings. `onMachine`: its host is the server itself (a
 * local server's own Postgres); only then is its size asked for (hourly). `dumps` are the backups kept on the server's
 * disk.
 */
export const LocalDatabase = z.object({
  /** Always empty from 0.39.0 (pm2 apps aren't read). */
  pm2Names: z.array(z.string()),
  host: z.string(),
  port: z.number().int(),
  database: z.string(),
  username: z.string(),
  onMachine: z.boolean(),
  /** Served by Windows' own Postgres (agent in WSL, from 0.14.1): backed up with Windows' own pg_dump; not restored from here. */
  windows: z.boolean().optional(),
  /** Dashboard clients in containers on the machine whose settings name it (agents from 0.15.0). */
  deployments: z.array(z.string()).optional(),
  sizeBytes: z.number().nullable(),
  sizeError: z.string().nullable(),
  dumps: z.array(z.object({file: z.string(), sizeBytes: z.number(), createdAt: z.string()})),
})
export type LocalDatabase = z.infer<typeof LocalDatabase>

/**
 * The tunnel on a local server. `proxies` comes from frpc's own status page (127.0.0.1 only): one entry per published
 * name, `running` once frps has accepted it.
 */
export const TunnelStatus = z.object({
  frpcVersion: z.string().nullable(),
  /** deployer-tunnel is installed and its service is active. */
  active: z.boolean(),
  error: z.string().nullable(),
  proxies: z.array(
    z.object({name: z.string(), status: z.string(), error: z.string(), localAddr: z.string(), remoteAddr: z.string()}),
  ),
})
export type TunnelStatus = z.infer<typeof TunnelStatus>

/**
 * deployer-cloudflared on a local server. `connections`: how many connections to Cloudflare's edge cloudflared has
 * open (from its own metrics, on 127.0.0.1 only); 0 while it's running means it can't reach Cloudflare.
 */
export const CloudflaredStatus = z.object({
  version: z.string().nullable(),
  active: z.boolean(),
  connections: z.number().int(),
  error: z.string().nullable(),
})
export type CloudflaredStatus = z.infer<typeof CloudflaredStatus>

/** Output from a running command, sent in chunks as it is produced. */
export const CommandOutput = z.object({
  type: z.literal('commandOutput'),
  id: z.string(),
  chunk: z.string(),
})

export const CommandResult = z.object({
  type: z.literal('commandResult'),
  id: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
  /** What a command hands back besides success, e.g. localBackup's file and size. Never logged. */
  data: z.record(z.string(), z.string()).nullable().optional(),
})

export const AgentMessage = z.discriminatedUnion('type', [Hello, Heartbeat, Inventory, CommandOutput, CommandResult])
export type AgentMessage = z.infer<typeof AgentMessage>

// ---- control plane -> agent -------------------------------------------------------------------------------------

export const Welcome = z.object({
  type: z.literal('welcome'),
  serverId: z.string(),
  heartbeatSeconds: z.number().int(),
  inventorySeconds: z.number().int(),
})

/** The complete list of things the agent will do when asked. */
export const CommandName = z.enum([
  'refreshInventory',
  'runSetup',
  'updateAgent',
  'deploy',
  'componentAction',
  'removeDeployment',
  'backupDatabase',
  'restoreDatabase',
  'packFiles',
  'unpackFiles',
  'readErrorLogs',
  'listImages',
  'setControlUrls',
  'readRequestStats',
  'applyTunnel',
  'applyCloudflared',
  'applyVirtualDirs',
  'localBackup',
  'uploadLocalBackup',
  'readLiveLog',
  'removeComponent',
  'localDatabase',
  'lanAccess',
  'readTableSizes',
  'setLocalName',
  'moveDatabase',
  'deleteLocalDump',
  'readPostgres',
  'readDiskUsage',
  'pruneImages',
  'deploySite',
  'removeSite',
])
export type CommandName = z.infer<typeof CommandName>

/**
 * A GHCR image without its tag: ghcr.io/<owner>/<name>, the owner being a GitHub user or organization (lowercase, as
 * GHCR names them). Which images a server can pull is up to the pull token (Settings → Deploy). Any owner from agent
 * 0.34.0; older agents only took ghcr.io/varion-technologies/*.
 */
export const GhcrImage = z.string().regex(/^ghcr\.io\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/, 'a GHCR image such as ghcr.io/owner/my-app, without a tag')

export const Codename = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, 'lowercase letters, digits and dashes, starting with a letter')
const ComponentKey = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/)

/**
 * deploy: run one component of a deployment at a version. For an API component the agent pulls the image, writes the
 * env file (mode 600), runs migrations and seeders in one-off containers, starts the new container next to the old
 * one, waits for /healthz to report the expected version, points Caddy at it, and stops the old one after the drain
 * time. The old container is kept, stopped, for a rollback.
 *
 * For a static frontend (kind `spa`) the image only carries files in /site: the agent copies them to
 * /opt/deployer/frontends/<code>/<component>/<release>/, writes `siteConfig` there as config.json, and points Caddy's
 * route at the new folder. The previous folder is kept for a rollback.
 */
export const DeploySpec = z.object({
  code: Codename,
  component: ComponentKey,
  /**
   * api and spa: VEC's backend and frontends. service and worker (agents from 0.31.0): any other app's containers, run
   * as `port`, `healthPath`, `volumes` and `migrateCommand` say. A service is routed by its hostnames and also gets a
   * fixed internal address (a Caddy listener that follows the live container), which other components' env values
   * reach as {{internal:<component>}}. A worker has no port or route; on a deploy its old container stops first.
   */
  kind: z.enum(['api', 'spa', 'service', 'worker']),
  /** Image without the tag (see GhcrImage). */
  image: GhcrImage,
  version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  /** At least one for api and spa; none for a worker; a service without any is reached only internally. */
  hostnames: z.array(z.string().regex(/^[a-z0-9.-]+$/)),
  /** service: the port it listens on (PORT is set to it; on site machines to a free port instead). */
  port: z.number().int().min(1).max(65535).optional(),
  /** service: answers 200 once ready; a JSON {version} or {commit} must then equal `version` when present. */
  healthPath: z.string().regex(/^\/[A-Za-z0-9._~\/-]{0,200}$/).optional(),
  /** service, worker: folders in the container kept across deploys (under the deployment's folder, owned by uid 1000). */
  volumes: z.array(z.string().regex(/^\/[A-Za-z0-9._\/-]{1,200}$/)).max(10).optional(),
  /**
   * Folders already on the server, mounted read-only (agent 0.36.0): host under /srv, /var/www, /mnt or /media, which
   * the agent checks again on the server (symlinks followed).
   */
  serverFolders: z
    .array(z.object({host: z.string().regex(/^\/[A-Za-z0-9._\/ -]{1,200}$/), path: z.string().regex(/^\/[A-Za-z0-9._\/ -]{1,200}$/)}))
    .max(10)
    .optional(),
  /** service: run in a one-off container of the new image (with the same env) before it starts; must exit 0. */
  migrateCommand: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
  /** The container's environment. Values travel only over the agent's TLS connection and land in a 600 file. */
  env: z.record(z.string(), z.string()),
  /** Pull credentials, used for this pull only and not kept on the server. */
  registry: z.object({server: z.literal('ghcr.io'), username: z.string(), password: z.string()}).nullable(),
  migrate: z.boolean(),
  /** How long the old container keeps serving open connections after traffic moves. */
  drainSeconds: z.number().int().min(0).max(600),
  /** spa only: written as config.json next to index.html (API address, titles). Not secret: browsers read it. */
  siteConfig: z.record(z.string(), z.string()).nullable(),
})
export type DeploySpec = z.infer<typeof DeploySpec>

export const ComponentAction = z.object({
  code: Codename,
  component: ComponentKey,
  action: z.enum(['restart', 'stop', 'start']),
})
export type ComponentAction = z.infer<typeof ComponentAction>

/** Stops and removes a deployment's containers and Caddy routes; deleteFiles also drops its folder. */
export const RemoveDeployment = z.object({
  code: Codename,
  deleteFiles: z.boolean(),
  /**
   * Agents from 0.31.0: only these components (another app's deployment for the same client), leaving the rest of the
   * client's containers, routes and folders. Without it, everything of the client goes.
   */
  components: z.array(ComponentKey).min(1).optional(),
})
export type RemoveDeployment = z.infer<typeof RemoveDeployment>

/**
 * backupDatabase: runs pg_dump (custom format) in a throwaway postgres container on the server and streams the dump
 * straight into the backup bucket, one part per pre-signed URL, so nothing is written to the server's disk and the
 * bucket's keys never reach the server. The control plane completes the upload once the agent reports success.
 */
export const BackupDatabase = z.object({
  code: Codename,
  host: z.string().regex(/^[A-Za-z0-9.-]+$/),
  port: z.number().int().min(1).max(65535),
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  username: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/),
  /** Travels only over the agent's TLS connection; given to pg_dump through its environment. */
  password: z.string(),
  ssl: z.boolean(),
  partSize: z.number().int().min(5 * 1024 * 1024).max(512 * 1024 * 1024),
  /** Pre-signed PUT URLs for parts 1..n of the upload, on DigitalOcean Spaces only. */
  partUrls: z.array(z.string().url().regex(/^https:\/\/[a-z0-9.-]+\.digitaloceanspaces\.com\//)).min(1).max(2000),
  /** Agents from 0.18.0: tables whose rows are left out ("schema.table"), for a light staging copy only. */
  excludeTableData: z.array(z.lazy(() => TableName)).max(25).optional(),
})
export type BackupDatabase = z.infer<typeof BackupDatabase>

/**
 * restoreDatabase: streams a backup from the bucket (one pre-signed GET URL) into pg_restore, run in a throwaway
 * postgres container, into the given database. The control plane points it at an empty copy, never the live one.
 */
export const RestoreDatabase = z.object({
  code: Codename,
  host: z.string().regex(/^[A-Za-z0-9.-]+$/),
  port: z.number().int().min(1).max(65535),
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  username: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/),
  /** Travels only over the agent's TLS connection; given to pg_restore through its environment. */
  password: z.string(),
  ssl: z.boolean(),
  /** Pre-signed GET URL of the dump, on DigitalOcean Spaces only. */
  url: z.string().url().regex(/^https:\/\/[a-z0-9.-]+\.digitaloceanspaces\.com\//),
})
export type RestoreDatabase = z.infer<typeof RestoreDatabase>

/** A pm2 process name, as `pm2 jlist` reported it. Only still in commands for wire compatibility; agents from 0.39.0 ignore it. */
const Pm2Name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)

const SpacesUrl = z.string().url().regex(/^https:\/\/[a-z0-9.-]+\.digitaloceanspaces\.com\//)

/** packFiles (agents from 0.8.0): a deployed backend's client folders (public, views, sketches, expenses) as one tar.gz, in parts to pre-signed PUT URLs, to move the client to another server. Only reads. */
export const PackFiles = z.object({
  code: Codename,
  component: ComponentKey,
  partSize: z.number().int().min(5 * 1024 * 1024).max(512 * 1024 * 1024),
  partUrls: z.array(SpacesUrl).min(1).max(2000),
})

/** unpackFiles: replaces a backend component's client folders with those in a tar.gz (one pre-signed GET URL). */
export const UnpackFiles = z.object({code: Codename, component: ComponentKey, url: SpacesUrl})
export type UnpackFiles = z.infer<typeof UnpackFiles>

/**
 * readErrorLogs (agents from 0.8.0): what client backends wrote to their error output since `cursor` (what the last
 * call returned; empty the first time): the stderr of a container the agent started (pm2 apps' error logs until
 * 0.39.0). Only reads. The result's data has one key, `logs`: a JSON array of LogChunk.
 */
export const ReadErrorLogs = z.object({
  sources: z
    .array(z.object({kind: z.enum(['container']), name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/), cursor: z.string().max(100)}))
    .max(100),
})
export type ReadErrorLogs = z.infer<typeof ReadErrorLogs>
export const LogChunk = z.object({
  kind: z.enum(['container']),
  name: z.string(),
  cursor: z.string(),
  text: z.string(),
  /** More was written than one call returns, so some lines in between weren't read. */
  skipped: z.boolean(),
  error: z.string().optional(),
})
export type LogChunk = z.infer<typeof LogChunk>

/**
 * listImages (agents from 0.8.0): every Docker image on the server with its size and the containers made from it, for
 * the cleanup report. Only reads. The result's data has one key, `images`: a JSON array of DockerImage.
 */
export const DockerImage = z.object({
  id: z.string(),
  tags: z.array(z.string()),
  sizeBytes: z.number(),
  created: z.string(),
  containers: z.array(z.object({name: z.string(), state: z.string()})),
})
export type DockerImage = z.infer<typeof DockerImage>

/**
 * pruneImages (agents from 0.42.0): a task that removes the Docker images no container uses (running or stopped). No
 * arguments. Its output is Docker's own, ending with "Total reclaimed space".
 */

/**
 * readRequestStats (agents from 0.9.0): per-minute request counts per hostname from Caddy's and nginx's access logs
 * since `cursors` (what the last call returned, per log path), plus the server's network byte counters. Only counts
 * leave the server. The result's data has one key, `stats`: a JSON RequestStats.
 */
export const ReadRequestStats = z.object({cursors: z.record(z.string(), z.string().max(100))})
export const RequestStats = z.object({
  buckets: z.array(
    z.object({
      minute: z.number(),
      host: z.string(),
      source: z.enum(['caddy', 'nginx']),
      n: z.number(),
      s3: z.number(),
      s4: z.number(),
      s5: z.number(),
      bytes: z.number(),
      msSum: z.number(),
      msMax: z.number(),
      timed: z.number(),
    }),
  ),
  cursors: z.record(z.string(), z.string()),
  sources: z.array(
    z.object({
      kind: z.enum(['caddy', 'nginx']),
      path: z.string(),
      hosts: z.array(z.string()).nullable(),
      hasHost: z.boolean(),
      hasTime: z.boolean(),
      skipped: z.boolean(),
      error: z.string().optional(),
    }),
  ),
  netRx: z.number(),
  netTx: z.number(),
})
export type RequestStats = z.infer<typeof RequestStats>

/**
 * applyTunnel (agents from 0.10.0): makes deployer-tunnel publish exactly these proxies. Installs frpc first if it isn't
 * there or is another version: frp's release archive from GitHub, which must match `sha256` (frp's published checksum
 * for this server's architecture). No proxies: deployer-tunnel is stopped and removed.
 */
export const TunnelName = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$/)
export const ApplyTunnel = z.object({
  frpcVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  server: z.string().regex(/^[a-z0-9.-]+$/),
  serverPort: z.number().int().min(1).max(65535),
  token: z.string().min(1).max(200),
  proxies: z.array(
    z.object({
      name: z.string().regex(/^[a-z0-9-]{1,70}$/),
      subdomain: z.string().regex(/^[a-z0-9-]{1,63}$/),
      localPort: z.number().int().min(1).max(65535),
    }),
  ),
})
export type ApplyTunnel = z.infer<typeof ApplyTunnel>

/**
 * applyCloudflared (agents from 0.35.1): runs Cloudflare Tunnel on a local server as deployer-cloudflared, with the
 * tunnel's token. Which hostname goes where is set at Cloudflare by the dashboard, not here. Installs cloudflared first
 * if it isn't there or is another version: the release's Linux binary from GitHub, which must match `sha256`. A null
 * token stops and removes the service.
 */
export const ApplyCloudflared = z.object({
  version: z.string().regex(/^\d{4}\.\d{1,2}\.\d{1,3}$/),
  url: z.string().regex(/^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/download\/[0-9.]+\/cloudflared-linux-(amd64|arm64)$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  token: z.string().min(20).max(4000).regex(/^[A-Za-z0-9+/=_-]+$/).nullable(),
})
export type ApplyCloudflared = z.infer<typeof ApplyCloudflared>

/**
 * applyVirtualDirs (agents from 0.37.0): URL paths of a component's hostnames served by the server's Caddy straight
 * from folders on the server (under /srv, /var/www, /mnt or /media, read-only), ahead of the app. Sets the whole list;
 * an empty one removes them. The app's container isn't touched.
 */
export const ApplyVirtualDirs = z.object({
  code: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  component: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  hostnames: z.array(z.string().regex(/^[a-z0-9.-]+$/)).max(20),
  dirs: z
    .array(
      z.object({
        path: z.string().regex(/^(\/[A-Za-z0-9._~-]+)+$/).max(200),
        folder: z.string().regex(/^\/(srv|var\/www|mnt|media)\/[A-Za-z0-9._\/ -]{1,190}$/),
        listing: z.boolean(),
      }),
    )
    .max(20),
})
export type ApplyVirtualDirs = z.infer<typeof ApplyVirtualDirs>

/**
 * localBackup (agents from 0.11.0): dumps the database a deployment's settings name (DATABASE_URL or DB2_*) with the
 * machine's own pg_dump, to /var/backups/deployer-agent on the server, then deletes dumps there older than keepDays.
 * The password is read from the env file on the server and never sent. The result's data: file, sizeBytes, database,
 * port, host.
 */
export const LocalBackup = z.object({
  /** The deployment whose env file names the database. Required by agents from 0.39.0 (before, a pm2 app's .env could be used instead). */
  code: z.string().optional(),
  component: z.string().optional(),
  /** Ignored by agents from 0.39.0. */
  pm2Name: Pm2Name,
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  reason: z.enum(['nightly', 'manual', 'pre-restore']),
  keepDays: z.number().int().min(1).max(365),
})
export type LocalBackup = z.infer<typeof LocalBackup>

/** uploadLocalBackup (agents from 0.11.0): uploads a dump made by localBackup to the bucket, one part per URL. */
export const UploadLocalBackup = z.object({
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  port: z.number().int().min(1).max(65535),
  file: z.string().regex(/^[a-z_][a-z0-9_]{0,62}-\d{8}-\d{6}-(nightly|manual)\.dump$/),
  partSize: z.number().int().min(5 * 1024 * 1024).max(512 * 1024 * 1024),
  partUrls: z.array(SpacesUrl).min(1).max(10000),
})
export type UploadLocalBackup = z.infer<typeof UploadLocalBackup>

/**
 * deleteLocalDump (agents from 0.30.0): deletes one dump localBackup made, when its backup is deleted on the Backups
 * page. Answers {deleted: 'true' | 'false'} (false: it was already gone).
 */
export const DeleteLocalDump = z.object({
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  port: z.number().int().min(1).max(65535),
  file: z.string().regex(/^[a-z_][a-z0-9_]{0,62}-\d{8}-\d{6}-(nightly|manual|pre-restore)\.dump$/),
})
export type DeleteLocalDump = z.infer<typeof DeleteLocalDump>

/**
 * readLiveLog (agents from 0.12.0): what a container the agent started wrote (output and errors) since `cursor` (what
 * the last call returned; empty the first time, which gives the last few hundred lines). pm2 apps until 0.39.0. Only
 * reads. The result's data has one key, `log`: a JSON LiveLog.
 */
export const ReadLiveLog = z.object({
  kind: z.enum(['container']),
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  cursor: z.string().max(200),
})
export const LiveLog = z.object({
  cursor: z.string(),
  /** s: out | err. ts: when docker took the line (containers only). */
  lines: z.array(z.object({s: z.enum(['out', 'err']), ts: z.string().optional(), t: z.string()})),
  /** More was written than one call returns, so some lines in between weren't read. */
  skipped: z.boolean(),
})
export type LiveLog = z.infer<typeof LiveLog>

/** removeComponent (agents from 0.12.0): removes one component of a deployment: its containers, Caddy route and files. */
export const RemoveComponent = z.object({code: Codename, component: ComponentKey})

/**
 * localDatabase (agents from 0.13.0): staging copies (clone makes <database>_staging on the machine's Postgres, a full
 * copy of the database the deployment's settings name, dropping an older copy first; drop removes it) and restores
 * (restore from file or url, swap, cleanup); see the agent's localdb.go.
 */
export const LocalDatabaseCmd = z.object({
  action: z.enum(['clone', 'drop', 'restore', 'swap', 'cleanup']),
  /** The deployment whose env file names the database. Required by agents from 0.39.0. */
  code: z.string().optional(),
  component: z.string().optional(),
  /** Ignored by agents from 0.39.0. */
  pm2Name: Pm2Name,
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,47}$/),
  file: z.string().optional(),
  url: z.string().optional(),
  /** clone, agents from 0.18.0: tables whose rows a light staging copy leaves out ("schema.table"). */
  excludeTableData: z.array(z.lazy(() => TableName)).max(25).optional(),
})

/** "schema.table", as readTableSizes reports it. */
export const TableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}\.[A-Za-z_][A-Za-z0-9_$]{0,62}$/)

/**
 * readTableSizes (agents from 0.18.0): the biggest tables of a local database, for choosing what a light staging copy
 * leaves out. Answers "schema.table" -> "<bytes> <rows> <1 if another table has a foreign key to it, else 0>".
 */
export const ReadTableSizes = z.object({
  /** Ignored by agents from 0.39.0: the database is found from code and component. */
  pm2Name: Pm2Name,
  code: z.string().optional(),
  component: z.string().optional(),
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
})

/**
 * lanAccess (agents from 0.18.0): on a machine at a client's site, Caddy serves components on ports of the machine's
 * own network (the admin on 1000, the backend on 3015), taking them over from the nginx sites that had them (kept,
 * and put back by `disable`). Deploys keep those ports on the live release. siteConfig is the admin's config.json there.
 */
export const LanAccess = z.object({
  code: Codename,
  action: z.enum(['enable', 'disable']),
  /** From 0.31.0: another app's deployment of the client keeps its ports under <code>.<app>, apart from VEC's. */
  key: z.string().regex(/^[a-z][a-z0-9-]{1,30}\.[a-z][a-z0-9-]{1,20}$/).optional(),
  ports: z.record(ComponentKey, z.number().int().min(1).max(65535)).optional(),
  siteConfig: z.record(z.string(), z.string()).optional(),
})
export type LanAccess = z.infer<typeof LanAccess>

/**
 * readPostgres (agents from 0.40.0): a read-only look at the machine's own Postgres, as the postgres user. Answers
 * `postgres` (PostgresInfo as JSON) and, where pg_stat_statements is installed, `statements` (PostgresStatement[] as
 * JSON) or `statementsError`.
 */
export const ReadPostgres = z.object({
  port: z.number().int().min(1).max(65535),
  /** Queries running longer than this are listed in `running`. */
  slowMs: z.number().int().min(100).max(3_600_000),
})

export const PostgresInfo = z.object({
  version: z.string(),
  maxConnections: z.number(),
  /** max_connections less the slots reserved for superusers: what apps can have. */
  usable: z.number(),
  /** Client connections open now (idle ones included), and of those the busy ones. */
  used: z.number(),
  active: z.number(),
  databases: z.array(z.object({name: z.string(), owner: z.string(), sizeBytes: z.number(), connections: z.number()})),
  running: z.array(
    z.object({pid: z.number(), database: z.string(), startedAt: z.string(), ms: z.number(), query: z.string(), wait: z.string().nullable()}),
  ),
  statements: z.boolean(),
})
export type PostgresInfo = z.infer<typeof PostgresInfo>

export const PostgresStatement = z.object({id: z.string(), database: z.string(), calls: z.number(), totalMs: z.number(), query: z.string()})
export type PostgresStatement = z.infer<typeof PostgresStatement>

/**
 * readDiskUsage (agents from 0.41.0): how full the machine's disks are and what takes the space. Only reads. Answers
 * `filesystems` (DiskFilesystem[] as JSON), `docker` (`docker system df` rows as JSON) or `dockerError`, and, given a
 * filesystem's mount point in `path`, `scan` (DiskScan as JSON): that filesystem walked (never into another one),
 * as a tree of its big folders plus its biggest files. A scan takes up to 4 minutes and only one runs at a time.
 */
export const ReadDiskUsage = z.object({path: z.string().max(4096).optional()})

export const DiskFilesystem = z.object({
  mount: z.string(),
  device: z.string(),
  type: z.string(),
  size: z.number(),
  used: z.number(),
  free: z.number(),
  inodes: z.number(),
  inodesUsed: z.number(),
})
export type DiskFilesystem = z.infer<typeof DiskFilesystem>

/** A folder: `s` its size, `f` files under it, `h` what sits directly in it, `o`/`on` the smaller folders folded in. */
export type DiskNode = {n: string; s: number; f: number; h?: number; o?: number; on?: number; k?: DiskNode[]}
export const DiskNode: z.ZodType<DiskNode> = z.lazy(() =>
  z.object({
    n: z.string(),
    s: z.number(),
    f: z.number(),
    h: z.number().optional(),
    o: z.number().optional(),
    on: z.number().optional(),
    k: z.array(DiskNode).optional(),
  }),
)

export const DiskScan = z.object({
  path: z.string(),
  tree: DiskNode,
  biggest: z.array(z.object({path: z.string(), size: z.number(), modified: z.number()})).nullable(),
  ms: z.number(),
  /** Folders or files it wasn't allowed to read. */
  unread: z.number(),
  /** Other filesystems mounted inside it, left out. */
  mounts: z.array(z.string()).nullable(),
  /** It ran out of time: the figures are what it read so far. */
  stopped: z.boolean(),
  scannedAt: z.string(),
})
export type DiskScan = z.infer<typeof DiskScan>

export const DockerDiskRow = z.object({Type: z.string(), TotalCount: z.coerce.string(), Active: z.coerce.string(), Size: z.string(), Reclaimable: z.string()})

/**
 * deploySite (agents from 0.43.1): a task that serves an uploaded static site with Caddy from a new release (`url`:
 * the zip's path on this agent's own control plane, checked against `sha256` and `size`; only `root`'s files are taken) or,
 * without `url`, from a release still on the machine (going back). `entry` is the file "/" serves, at the top of
 * `root`. With `spa`, paths that aren't files get `entry` (a built single-page app's own routes); without, they try
 * <path>/ and <path>.html. Keeps the last two releases.
 */
const SitePath = z.string().regex(/^[A-Za-z0-9._ ()@+-]+(\/[A-Za-z0-9._ ()@+-]+)*$/)
export const DeploySite = z.object({
  code: Codename,
  release: z.string().regex(/^r[0-9]{1,6}$/),
  /** From 0.43.1, a path on the control plane (/agent/site-zip/…), fetched from the address the agent is connected through. */
  url: z.string().startsWith('/agent/site-zip/').optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  size: z.number().int().positive().optional(),
  root: z.union([SitePath, z.literal('')]),
  entry: z.string().regex(/^[A-Za-z0-9._ ()@+-]+$/),
  spa: z.boolean(),
  hostnames: z.array(z.string()).min(1),
})
export type DeploySite = z.infer<typeof DeploySite>
/** removeSite (agents from 0.43.0): a task that takes a site's route and files away. */
export const RemoveSite = z.object({code: Codename})

export const CommandArgs = z.object({
  /** runSetup: the steps to run, in order; it stops at the first failure. */
  steps: z.array(SetupStep).optional(),
  /** updateAgent: the agent downloads its binary from its own control plane and checks it against this hash. */
  version: z.string().optional(),
  sha256: z.string().optional(),
  deploy: DeploySpec.optional(),
  componentAction: ComponentAction.optional(),
  removeDeployment: RemoveDeployment.optional(),
  backupDatabase: BackupDatabase.optional(),
  restoreDatabase: RestoreDatabase.optional(),
  packFiles: PackFiles.optional(),
  readRequestStats: ReadRequestStats.optional(),
  unpackFiles: UnpackFiles.optional(),
  readErrorLogs: ReadErrorLogs.optional(),
  applyTunnel: ApplyTunnel.optional(),
  applyCloudflared: ApplyCloudflared.optional(),
  applyVirtualDirs: ApplyVirtualDirs.optional(),
  /**
   * moveDatabase (agents from 0.21.0): on a local machine, makes a login and an empty database on its own Postgres for a
   * database move to fill (create), marks them in use once the move has switched to them (commit), or drops them after
   * a failed move (drop: only ones still marked as being filled, so nothing else can be removed this way).
   */
  moveDatabase: z
    .object({
      action: z.enum(['create', 'commit', 'drop']),
      database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
      username: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
      /** create only. Travels only over the agent's TLS connection; given to psql on its input, never a command line. */
      password: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional(),
      port: z.number().int().min(1).max(65535),
    })
    .optional(),
  localBackup: LocalBackup.optional(),
  uploadLocalBackup: UploadLocalBackup.optional(),
  readLiveLog: ReadLiveLog.optional(),
  removeComponent: RemoveComponent.optional(),
  localDatabase: LocalDatabaseCmd.optional(),
  lanAccess: LanAccess.optional(),
  readTableSizes: ReadTableSizes.optional(),
  deleteLocalDump: DeleteLocalDump.optional(),
  readPostgres: ReadPostgres.optional(),
  readDiskUsage: ReadDiskUsage.optional(),
  deploySite: DeploySite.optional(),
  removeSite: RemoveSite.optional(),
  /**
   * setLocalName (agents from 0.19.0): renames the machine if the name differs and makes sure avahi answers
   * <name>.local on its network (installs it if needed, lets mDNS through ufw). Not on WSL: Windows' name counts there.
   */
  setLocalName: z.object({name: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)}).optional(),
  /**
   * setControlUrls (agents from 0.8.0): the control plane's addresses, tried in order at each reconnect. Used before
   * the dashboard moves to a new address: the new one first, the current one after it.
   */
  controlUrls: z.array(z.string().regex(/^wss?:\/\/[^\s]+\/agent\/ws$/)).min(1).max(5).optional(),
})
export type CommandArgs = z.infer<typeof CommandArgs>

export const Command = z.object({
  type: z.literal('command'),
  id: z.string(),
  name: CommandName,
  args: CommandArgs.optional(),
})

export const ServerMessage = z.discriminatedUnion('type', [Welcome, Command])
export type ServerMessage = z.infer<typeof ServerMessage>

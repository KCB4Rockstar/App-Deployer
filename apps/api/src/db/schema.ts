// Control-plane tables. Phase 1 (read-only fleet view) uses providers, servers, db_clusters, dns_zones, components
// and audit_log. clients / deployments / deployment_components are created now so import (Phase 3) has a home;
// releases, jobs and rollouts arrive with the deploy pipeline in Phase 2.
import {sql} from 'drizzle-orm'
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import type {CommandArgs, HostFacts, Heartbeat, Inventory} from '@deployer/shared'

const id = () => uuid('id').primaryKey().defaultRandom()
const createdAt = () => timestamp('created_at', {withTimezone: true}).notNull().defaultNow()

export const providerKind = pgEnum('provider_kind', ['digitalocean', 'cloudflare', 'aws', 'manual'])

/** A cloud or DNS account (DigitalOcean, or Cloudflare for DNS). `credentials_enc` holds the API token, encrypted. */
export const providers = pgTable('providers', {
  id: id(),
  kind: providerKind('kind').notNull(),
  name: text('name').notNull(),
  credentialsEnc: text('credentials_enc'),
  createdAt: createdAt(),
})

export const agentStatus = pgEnum('agent_status', ['never_connected', 'online', 'offline'])

export const servers = pgTable(
  'servers',
  {
    id: id(),
    name: text('name').notNull(),
    /**
     * droplet: a cloud server with a public IP; its sites are reached through DNS A records.
     * local: a machine at a client's site, behind their router. Reached only through the frp tunnel (tunnels).
     */
    kind: text('kind', {enum: ['droplet', 'local']}).notNull().default('droplet'),
    /** For a local server: where it is (the client's premises), free text. */
    location: text('location'),
    /** Local servers: its databases are backed up every night (when nightly backups are on in Settings). */
    backupNightly: boolean('backup_nightly').notNull().default(true),
    /** Local servers: each backup is also uploaded to the backup bucket. Off for a site whose internet can't take it. */
    backupOffsite: boolean('backup_offsite').notNull().default(true),
    providerId: uuid('provider_id').references(() => providers.id, {onDelete: 'set null'}),
    externalId: text('external_id'), // droplet id etc.
    region: text('region'),
    publicIp: text('public_ip'),
    agentTokenHash: text('agent_token_hash').notNull(),
    agentStatus: agentStatus('agent_status').notNull().default('never_connected'),
    agentVersion: text('agent_version'),
    facts: jsonb('facts').$type<HostFacts>(),
    heartbeat: jsonb('heartbeat').$type<Omit<Heartbeat, 'type'>>(),
    inventory: jsonb('inventory').$type<Omit<Inventory, 'type'>>(),
    inventoryAt: timestamp('inventory_at', {withTimezone: true}),
    lastSeenAt: timestamp('last_seen_at', {withTimezone: true}),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('servers_name').on(t.name), uniqueIndex('servers_agent_token_hash').on(t.agentTokenHash)],
)

/** A Postgres cluster shared by many clients (Realm 1, Realm 2). Independent of which server a client runs on. */
export const dbClusters = pgTable(
  'db_clusters',
  {
    id: id(),
    name: text('name').notNull(),
    providerId: uuid('provider_id').references(() => providers.id, {onDelete: 'set null'}),
    externalId: text('external_id'),
    host: text('host').notNull(),
    port: integer('port').notNull().default(25060),
    database: text('database').notNull().default('defaultdb'),
    adminUser: text('admin_user').notNull(),
    adminPasswordEnc: text('admin_password_enc').notNull(),
    sslMode: text('ssl_mode', {enum: ['require', 'verify-full', 'disable']}).notNull().default('require'),
    caCert: text('ca_cert'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('db_clusters_name').on(t.name)],
)

/** DNS zones the dashboard may read and write. `role = base` is the main domain every deployment gets its hostnames under; `custom` is another domain. */
export const dnsZones = pgTable(
  'dns_zones',
  {
    id: id(),
    domain: text('domain').notNull(),
    role: text('role', {enum: ['base', 'custom']}).notNull(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, {onDelete: 'restrict'}),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('dns_zones_domain').on(t.domain)],
)

/**
 * A product the dashboard deploys for clients: VEC (key `vec`, which every feature built for vec-core belongs to) and
 * other apps. A client has at most one deployment of each app per name.
 */
export const apps = pgTable(
  'apps',
  {
    id: id(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    notes: text('notes'),
    sort: integer('sort').notNull().default(100),
    /** The GitHub repo (owner/name) it was made deployable from (Settings → Apps); its deployer.json describes it. */
    repo: text('repo'),
    /** Its deployer.json as last read (components, declared settings); see deploy/manifest.ts. */
    manifest: jsonb('manifest').$type<import('../deploy/manifest.ts').Manifest>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('apps_key').on(t.key), uniqueIndex('apps_repo').on(t.repo)],
)

/** The key of the VEC app, which the backups, moves, report seeds, migrations from pm2 and so on are built for. */
export const VEC_APP_KEY = 'vec'

/**
 * Component kinds. api and spa are VEC's (the vec-core backend, with its migrations, search and report seeds, and its
 * static frontends). service and worker are any other app's containers: a service answers HTTP on `port` (routed by
 * hostname, health checked on `healthPath`), a worker has no port and runs next to them.
 */
export const COMPONENT_KINDS = ['api', 'spa', 'service', 'worker'] as const
export type ComponentKind = (typeof COMPONENT_KINDS)[number]

/** Repos the dashboard can deploy, each in one app. VEC's backend and admin are required; the rest are optional. */
export const components = pgTable(
  'components',
  {
    id: id(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, {onDelete: 'restrict'}),
    key: text('key').notNull(),
    name: text('name').notNull(),
    repo: text('repo').notNull(),
    kind: text('kind', {enum: COMPONENT_KINDS}).notNull(),
    defaultPrefix: text('default_prefix').notNull(),
    /** Container image without the tag, for components that ship as one (the backend today). */
    image: text('image'),
    required: boolean('required').notNull().default(false),
    sort: integer('sort').notNull().default(100),
    /** service: the port the container listens on (the platform sets PORT to it, or to a free port on site machines). */
    port: integer('port'),
    /** service: the health check path, answered with 200 once ready (JSON {version} or {commit} is checked if present). */
    healthPath: text('health_path'),
    /** service, worker: folders in the container that outlive it (kept under the deployment's folder). */
    volumes: text('volumes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * service, worker: folders already on the server the container reads, mounted read-only (agent 0.36.0). The host
     * folder must be under /srv, /var/www, /mnt or /media.
     */
    serverFolders: jsonb('server_folders').$type<{host: string; path: string}[]>().notNull().default([]),
    /** service: a command run in a one-off container of the new image before it starts, e.g. node src/migrate.js. */
    migrateCommand: text('migrate_command').array(),
    /** service, worker: gets DATABASE_URL for the deployment's Postgres database. */
    needsDatabase: boolean('needs_database').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('components_key').on(t.key)],
)

export const clients = pgTable(
  'clients',
  {
    id: id(),
    codename: text('codename').notNull(),
    displayName: text('display_name').notNull(),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('clients_codename').on(t.codename)],
)

export const deploymentStatus = pgEnum('deployment_status', [
  'legacy', // still run by pm2/nginx, discovered but not imported
  'provisioning',
  'healthy',
  'degraded',
  'deploying',
  'failed',
  'stopped',
])

export type LanAccessSettings = {ports: Record<string, number>; addresses: string[]}

export const deployments = pgTable(
  'deployments',
  {
    id: id(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id, {onDelete: 'cascade'}),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, {onDelete: 'restrict'}),
    name: text('name').notNull().default('prod'),
    serverId: uuid('server_id').references(() => servers.id, {onDelete: 'restrict'}),
    dbClusterId: uuid('db_cluster_id').references(() => dbClusters.id, {onDelete: 'restrict'}),
    databaseName: text('database_name'),
    /** An app deployment's main name: its hostnames are <main>.<zone> and <main>-<prefix>.<zone>. Null: VEC, or older. */
    mainName: text('main_name'),
    /**
     * Hostnames the user agreed to take over when deploying (see deploy/hostnames.ts): their existing A/AAAA/CNAME
     * records are replaced by the tunnel's. Any other name with records of its own is never changed.
     */
    takeOver: text('take_over')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: deploymentStatus('status').notNull().default('legacy'),
    pinned: boolean('pinned').notNull().default(false),
    /** The rollout wave this client goes in. Null: from its codename (test and demo clients first). */
    rolloutWave: integer('rollout_wave'),
    /** Included in the nightly backups (when they're on in Settings). Off for a client whose site can't take it. */
    autoBackup: boolean('auto_backup').notNull().default(true),
    /**
     * A client on a machine at its site: the ports of the machine's own network its components are served on (the
     * admin on 1000, the backend on 3015, as nginx and pm2 had them), and the machine's addresses people use. Null:
     * only through the tunnel. Applied once the client runs in containers (after a migration's switch-over).
     */
    lanAccess: jsonb('lan_access').$type<LanAccessSettings>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('deployments_client_app_name').on(t.clientId, t.appId, t.name)],
)

export const deploymentComponents = pgTable(
  'deployment_components',
  {
    deploymentId: uuid('deployment_id')
      .notNull()
      .references(() => deployments.id, {onDelete: 'cascade'}),
    componentId: uuid('component_id')
      .notNull()
      .references(() => components.id, {onDelete: 'restrict'}),
    hostnames: text('hostnames')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The version running now, set when a deploy succeeds. */
    version: text('version'),
    /** The version it ran before the last change of version: what a rollback goes back to. */
    previousVersion: text('previous_version'),
    deployedAt: timestamp('deployed_at', {withTimezone: true}),
    /**
     * Virtual directories (agent 0.37.0): URL paths of its hostnames the server's Caddy serves from folders on the
     * server, read-only, ahead of the app. As last applied on the server (see deploy/virtualDirs.ts).
     */
    virtualDirs: jsonb('virtual_dirs').$type<{path: string; folder: string; listing: boolean}[]>().notNull().default([]),
  },
  (t) => [primaryKey({columns: [t.deploymentId, t.componentId]})],
)

/**
 * Settings shared by every deployment, typed in on the Settings page. scope `env` values are added to each backend's
 * environment (IMAGE_CDN_*, OPENAI_API_KEY, DEV1_PWD...); scope `registry` holds the GHCR pull credentials.
 */
export const sharedSettings = pgTable(
  'shared_settings',
  {
    scope: text('scope', {enum: ['env', 'registry', 'backup', 'alerts', 'tunnel']}).notNull(),
    key: text('key').notNull(),
    valueEnc: text('value_enc').notNull(),
    secret: boolean('secret').notNull().default(true),
    updatedBy: text('updated_by'),
    updatedAt: timestamp('updated_at', {withTimezone: true}).notNull().defaultNow(),
  },
  (t) => [primaryKey({columns: [t.scope, t.key]})],
)

/**
 * One deployment's own environment values (database password, token secret, overrides of shared values). Encrypted;
 * shown masked, and reading a secret is audited.
 */
export const deploymentSettings = pgTable(
  'deployment_settings',
  {
    deploymentId: uuid('deployment_id')
      .notNull()
      .references(() => deployments.id, {onDelete: 'cascade'}),
    key: text('key').notNull(),
    valueEnc: text('value_enc').notNull(),
    secret: boolean('secret').notNull().default(true),
    updatedBy: text('updated_by'),
    updatedAt: timestamp('updated_at', {withTimezone: true}).notNull().defaultNow(),
  },
  (t) => [primaryKey({columns: [t.deploymentId, t.key]})],
)

export const auditLog = pgTable('audit_log', {
  id: id(),
  actorId: text('actor_id'), // user id, or null for the system
  actorLabel: text('actor_label').notNull(),
  action: text('action').notNull(), // e.g. server.register
  target: text('target'), // e.g. server:<id>
  details: jsonb('details').$type<Record<string, unknown>>(), // never contains secret values
  ip: text('ip'),
  at: timestamp('at', {withTimezone: true}).notNull().defaultNow(),
})

export const taskStatus = pgEnum('task_status', ['running', 'succeeded', 'failed'])

/**
 * Something the dashboard asked a server's agent to do that takes a while (setup steps, agent update), with its
 * output as it streams in. The task id is the command id sent to the agent.
 */
export const serverTasks = pgTable('server_tasks', {
  id: id(),
  serverId: uuid('server_id')
    .notNull()
    .references(() => servers.id, {onDelete: 'cascade'}),
  /** Set for tasks that belong to a deployment (provision, deploy, restart...). */
  deploymentId: uuid('deployment_id').references(() => deployments.id, {onDelete: 'set null'}),
  kind: text('kind').notNull(), // setup | agentUpdate | provision | deploy | componentAction | removeDeployment
  /** What was asked, with secret values removed. */
  args: jsonb('args').$type<CommandArgs>(),
  status: taskStatus('status').notNull().default('running'),
  output: text('output').notNull().default(''),
  error: text('error'),
  requestedBy: text('requested_by'),
  createdAt: createdAt(),
  finishedAt: timestamp('finished_at', {withTimezone: true}),
})

export const backupStatus = pgEnum('backup_status', ['running', 'succeeded', 'failed'])

/**
 * A database backup (pg_dump custom format) stored in the backup bucket from Settings → Deploy. Kept when its
 * deployment is deleted, so the codename and database name are copied in. A backup of a cluster database that no
 * client uses (made from the DB clusters page) has no codename.
 */
export const backups = pgTable('backups', {
  id: id(),
  deploymentId: uuid('deployment_id').references(() => deployments.id, {onDelete: 'set null'}),
  codename: text('codename'),
  databaseName: text('database_name').notNull(),
  /** The cluster the database was on, and its name copied in (null for backups made before this was recorded). */
  dbClusterId: uuid('db_cluster_id').references(() => dbClusters.id, {onDelete: 'set null'}),
  clusterName: text('cluster_name'),
  reason: text('reason', {enum: ['manual', 'pre-delete', 'pre-restore', 'pre-staging', 'pre-cutover', 'pre-update', 'pre-move', 'nightly']}).notNull(),
  /** Why it was made: typed by whoever asked for a manual backup, written by the dashboard for automatic ones. */
  description: text('description'),
  /** For a pre-restore backup: the backup that was being restored. */
  restoreOf: uuid('restore_of').references((): AnyPgColumn => backups.id, {onDelete: 'set null'}),
  bucket: text('bucket').notNull(),
  objectKey: text('object_key').notNull(),
  sizeBytes: bigint('size_bytes', {mode: 'number'}),
  status: backupStatus('status').notNull().default('running'),
  error: text('error'),
  taskId: uuid('task_id').references(() => serverTasks.id, {onDelete: 'set null'}),
  requestedBy: text('requested_by'),
  createdAt: createdAt(),
  finishedAt: timestamp('finished_at', {withTimezone: true}),
})

/** Where a client's database is: a cluster, or the Postgres of the machine at its site it runs on. */
export type DatabasePlace = {kind: 'cluster'; clusterId: string; clusterName: string; database: string} | {kind: 'local'; serverId: string; serverName: string; port: number; database: string}

/**
 * Moving a client's database to another cluster, or between a cluster and its own machine's Postgres. The old
 * database is kept as it was (`from`); `previousSettings` holds the deployment's database settings before the move
 * (encrypted), so they can be put back.
 */
export const dbMoves = pgTable('db_moves', {
  id: id(),
  deploymentId: uuid('deployment_id').references(() => deployments.id, {onDelete: 'set null'}),
  codename: text('codename').notNull(),
  from: jsonb('from').$type<DatabasePlace>().notNull(),
  to: jsonb('to').$type<DatabasePlace>().notNull(),
  status: backupStatus('status').notNull().default('running'),
  error: text('error'),
  previousSettingsEnc: text('previous_settings_enc'),
  taskId: uuid('task_id').references(() => serverTasks.id, {onDelete: 'set null'}),
  requestedBy: text('requested_by'),
  createdAt: createdAt(),
  finishedAt: timestamp('finished_at', {withTimezone: true}),
})

// ---- local servers: databases on the machine itself, found in the pm2 apps' .env files

/**
 * A database on a local server that the dashboard backs up. Added by ticking it among the databases the agent
 * found; `pm2Name` is the app whose .env the agent reads the connection (and password) from at each backup.
 */
export const localDatabases = pgTable(
  'local_databases',
  {
    id: id(),
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    pm2Name: text('pm2_name').notNull(),
    host: text('host').notNull(),
    port: integer('port').notNull(),
    database: text('database').notNull(),
    /**
     * The dashboard client that uses it now, once it has moved off pm2 into containers on the machine: its backups and
     * restores read the deployment's settings and stop its containers instead of the pm2 app.
     */
    deploymentId: uuid('deployment_id').references(() => deployments.id, {onDelete: 'set null'}),
    /** Who it belongs to, typed in (a local server's pm2 apps aren't clients on the dashboard). */
    label: text('label'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('local_databases_server_db').on(t.serverId, t.host, t.port, t.database)],
)

/** One backup of a local database: a dump on the server's disk, and its upload to the bucket if any. */
export const localBackups = pgTable('local_backups', {
  id: id(),
  localDatabaseId: uuid('local_database_id').references(() => localDatabases.id, {onDelete: 'set null'}),
  serverId: uuid('server_id').references(() => servers.id, {onDelete: 'set null'}),
  /** Copied in, so the list still reads after the database or server is removed. */
  serverName: text('server_name').notNull(),
  databaseName: text('database_name').notNull(),
  port: integer('port').notNull(),
  reason: text('reason', {enum: ['nightly', 'manual', 'pre-restore']}).notNull(),
  /** The dump's file name in /var/backups/deployer-agent/<database>-<port>/ on the server. */
  file: text('file'),
  sizeBytes: bigint('size_bytes', {mode: 'number'}),
  status: backupStatus('status').notNull().default('running'),
  error: text('error'),
  /** off: not uploaded (off for its server). waiting/uploading/uploaded/failed: the copy in the bucket. */
  offsite: text('offsite', {enum: ['off', 'waiting', 'uploading', 'uploaded', 'failed']}).notNull().default('off'),
  offsiteError: text('offsite_error'),
  bucket: text('bucket'),
  objectKey: text('object_key'),
  uploadedAt: timestamp('uploaded_at', {withTimezone: true}),
  taskId: uuid('task_id').references(() => serverTasks.id, {onDelete: 'set null'}),
  requestedBy: text('requested_by'),
  createdAt: createdAt(),
  finishedAt: timestamp('finished_at', {withTimezone: true}),
})

// ---- migrations: moving a client off pm2 on an old server onto a deployment the dashboard runs

export const migrationStage = pgEnum('migration_stage', [
  'review', // the old .env has been read; nothing deployed yet
  'staging', // running on the staging hostnames against a copy of the database; the old backend still serves
  'verified', // staging was checked by a person; the switch-over can run
  'live', // the new deployment serves the real hostnames and database; the old pm2 app is stopped
])

/** One line of the settings review: what happened to each key of the old .env. */
export type MigrationSetting = {
  key: string
  /** known: carried over. extra: not one the dashboard knows, carried over anyway. dropped: belongs to the old
   *  server. shared: same as the shared value, so it's inherited. added: missing from the old .env, generated. */
  kind: 'known' | 'extra' | 'dropped' | 'shared' | 'added'
  secret: boolean
  note: string | null
}

export const migrations = pgTable('migrations', {
  id: id(),
  deploymentId: uuid('deployment_id')
    .notNull()
    .references(() => deployments.id, {onDelete: 'cascade'}),
  sourceServerId: uuid('source_server_id').references(() => servers.id, {onDelete: 'set null'}),
  pm2Name: text('pm2_name').notNull(),
  stage: migrationStage('stage').notNull().default('review'),
  /** component key -> the hostnames it had on the old server, taken over at the switch. */
  liveHostnames: jsonb('live_hostnames').$type<Record<string, string[]>>().notNull(),
  /** component key -> the temporary hostnames used while testing. */
  stagingHostnames: jsonb('staging_hostnames').$type<Record<string, string[]>>().notNull(),
  liveDatabase: text('live_database').notNull(),
  stagingDatabase: text('staging_database').notNull(),
  /** Settings that differ between staging and live, as they were on the old server (put back at the switch). */
  liveSettings: jsonb('live_settings').$type<Record<string, string>>().notNull(),
  settingsReview: jsonb('settings_review').$type<MigrationSetting[]>().notNull(),
  /**
   * A local server's client moving to containers on the same machine: the tunnel that publishes it. At the switch it
   * goes to the local Caddy instead of DNS moving. Null for a move between cloud servers.
   */
  tunnelId: uuid('tunnel_id').references(() => tunnels.id, {onDelete: 'set null'}),
  /** The old pm2 Meilisearch apps stopped after this switch-over (nobody used them any more); switching back starts them. */
  stoppedSearch: text('stopped_search').array(),
  /** How staging was made: a full copy, a light one (lightTables' rows left out), or skipped. Null before staging. */
  stagingMode: text('staging_mode').$type<'full' | 'light' | 'skip'>(),
  /** When the server cleanup removed the old pm2 app (archived its folder): switching back is no longer possible. */
  sourceCleanedAt: timestamp('source_cleaned_at', {withTimezone: true}),
  /** Tables whose rows the light staging copy left out ("schema.table"). */
  lightTables: text('light_tables').array(),
  /** Staging skipped: the versions chosen for the switch-over, since nothing was deployed yet. */
  stagingVersions: jsonb('staging_versions').$type<Record<string, string>>(),
  verifiedBy: text('verified_by'),
  verifiedAt: timestamp('verified_at', {withTimezone: true}),
  switchedAt: timestamp('switched_at', {withTimezone: true}),
  /** Set once someone dismissed the finished migration: its card moves to the bottom of the client's page. */
  dismissedAt: timestamp('dismissed_at', {withTimezone: true}),
  createdBy: text('created_by'),
  createdAt: createdAt(),
})

// ---- custom domains: a client's own hostname served next to its base-domain one

export type DomainCheck = {
  at: string
  ok: boolean
  /** How the name reaches the server: a CNAME to the base-domain name (follows server moves) or an A record. */
  via: 'cname' | 'a' | null
  message: string
}

/**
 * A client's own hostname (admin.clientdomain.com) for one of its components. The base-domain hostname stays the
 * canonical one; once the alias's DNS points at the server it's added to the component's hostnames ("active") and
 * Caddy gets its certificate.
 */
export const domainAliases = pgTable(
  'domain_aliases',
  {
    id: id(),
    deploymentId: uuid('deployment_id')
      .notNull()
      .references(() => deployments.id, {onDelete: 'cascade'}),
    componentId: uuid('component_id')
      .notNull()
      .references(() => components.id, {onDelete: 'restrict'}),
    hostname: text('hostname').notNull(),
    status: text('status', {enum: ['pending', 'active']}).notNull().default('pending'),
    lastCheck: jsonb('last_check').$type<DomainCheck>(),
    activatedAt: timestamp('activated_at', {withTimezone: true}),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('domain_aliases_hostname').on(t.hostname)],
)

// ---- rollouts: one component updated to one version across many clients, in waves

export const rollouts = pgTable('rollouts', {
  id: id(),
  componentId: uuid('component_id')
    .notNull()
    .references(() => components.id, {onDelete: 'restrict'}),
  version: text('version').notNull(),
  /** running: working through the waves. paused: stopped by a restart of the dashboard or by hand; can resume. */
  status: text('status', {enum: ['running', 'paused', 'succeeded', 'failed', 'cancelled']}).notNull().default('running'),
  error: text('error'),
  createdBy: text('created_by'),
  createdAt: createdAt(),
  finishedAt: timestamp('finished_at', {withTimezone: true}),
})

export const rolloutTargets = pgTable(
  'rollout_targets',
  {
    rolloutId: uuid('rollout_id')
      .notNull()
      .references(() => rollouts.id, {onDelete: 'cascade'}),
    deploymentId: uuid('deployment_id')
      .notNull()
      .references(() => deployments.id, {onDelete: 'cascade'}),
    wave: integer('wave').notNull(),
    status: text('status', {enum: ['pending', 'running', 'succeeded', 'failed', 'skipped']}).notNull().default('pending'),
    fromVersion: text('from_version'),
    taskId: uuid('task_id').references(() => serverTasks.id, {onDelete: 'set null'}),
    error: text('error'),
    finishedAt: timestamp('finished_at', {withTimezone: true}),
  },
  (t) => [primaryKey({columns: [t.rolloutId, t.deploymentId]})],
)

export type AlertDelivery = {channel: 'discord' | 'telegram' | 'email' | 'browser'; ok: boolean; error: string | null}

/**
 * Alerts sent to the team. A condition (client down, disk full, server offline) is one row while it lasts: it's
 * sent when it starts and again when it clears. A one-off event (a task failed) is a row with status 'event'.
 */
export const alerts = pgTable('alerts', {
  id: id(),
  /** What the alert is about, e.g. disk:<serverId>:/ ; a condition with the same key isn't raised twice. */
  key: text('key').notNull(),
  kind: text('kind', {enum: ['client_down', 'disk', 'server_offline', 'task_failed', 'crash_loop', 'new_error', 'test']}).notNull(),
  status: text('status', {enum: ['firing', 'resolved', 'event']}).notNull(),
  title: text('title').notNull(),
  detail: text('detail'),
  /** Dashboard path to look at it, e.g. /servers/<id>. */
  link: text('link'),
  deliveries: jsonb('deliveries').$type<AlertDelivery[]>().notNull().default([]),
  startedAt: timestamp('started_at', {withTimezone: true}).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', {withTimezone: true}),
  /** Who closed it by hand, when someone did (e.g. a pm2 app stopped on purpose). */
  dismissedBy: text('dismissed_by'),
  /**
   * Closed by hand while the problem was still there: it isn't raised again until the check has seen it fixed once, so
   * a condition left that way on purpose stays quiet.
   */
  muted: boolean('muted').notNull().default(false),
})


/** A server's memory and disk use, every 5 minutes while the dashboard runs, for the graphs. Kept 30 days. */
export const serverSamples = pgTable(
  'server_samples',
  {
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    at: timestamp('at', {withTimezone: true}).notNull(),
    memUsedBytes: bigint('mem_used_bytes', {mode: 'number'}).notNull(),
    memTotalBytes: bigint('mem_total_bytes', {mode: 'number'}).notNull(),
    /** The root filesystem (or the first disk the agent reports). */
    diskUsedBytes: bigint('disk_used_bytes', {mode: 'number'}).notNull(),
    diskTotalBytes: bigint('disk_total_bytes', {mode: 'number'}).notNull(),
  },
  (t) => [primaryKey({columns: [t.serverId, t.at]})],
)

/**
 * Requests each hostname got, in 5-minute buckets, counted by the agent from Caddy's and nginx's access logs (agents
 * from 0.9.0). `host` is '' when the log doesn't say which site a request was for. Kept 30 days.
 */
export const requestSamples = pgTable(
  'request_samples',
  {
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    host: text('host').notNull(),
    bucket: timestamp('bucket', {withTimezone: true}).notNull(),
    requests: integer('requests').notNull().default(0),
    s3: integer('s3').notNull().default(0),
    s4: integer('s4').notNull().default(0),
    s5: integer('s5').notNull().default(0),
    bytes: bigint('bytes', {mode: 'number'}).notNull().default(0),
    /** Response times, for the requests whose log line has one. */
    timed: integer('timed').notNull().default(0),
    msSum: doublePrecision('ms_sum').notNull().default(0),
    msMax: doublePrecision('ms_max').notNull().default(0),
    /** The busiest minute in the bucket. */
    peakMinute: integer('peak_minute').notNull().default(0),
  },
  (t) => [primaryKey({columns: [t.serverId, t.host, t.bucket]}), index('request_samples_bucket').on(t.bucket)],
)

/** Bytes in and out of each server's network interfaces (all traffic), in 5-minute buckets. Kept 30 days. */
export const serverTraffic = pgTable(
  'server_traffic',
  {
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    bucket: timestamp('bucket', {withTimezone: true}).notNull(),
    rxBytes: bigint('rx_bytes', {mode: 'number'}).notNull().default(0),
    txBytes: bigint('tx_bytes', {mode: 'number'}).notNull().default(0),
  },
  (t) => [primaryKey({columns: [t.serverId, t.bucket]})],
)

/**
 * What each client on a server takes, every 5 minutes while the dashboard runs, for the Analytics page's Clients
 * table. A client is its codename (containers) or its pm2 app's name (pm2) on that server; a client that moves to
 * another server starts a new series there. Figures the agent doesn't report are null. Kept 30 days.
 */
export const clientSamples = pgTable(
  'client_samples',
  {
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    kind: text('kind', {enum: ['containers', 'pm2']}).notNull(),
    name: text('name').notNull(),
    at: timestamp('at', {withTimezone: true}).notNull(),
    memoryBytes: bigint('memory_bytes', {mode: 'number'}),
    diskBytes: bigint('disk_bytes', {mode: 'number'}),
    databaseBytes: bigint('database_bytes', {mode: 'number'}),
  },
  (t) => [primaryKey({columns: [t.serverId, t.kind, t.name, t.at]}), index('client_samples_at').on(t.at)],
)

/** A database cluster's size and connections, every 5 minutes while the dashboard runs. Kept 30 days. */
export const clusterSamples = pgTable(
  'cluster_samples',
  {
    clusterId: uuid('cluster_id')
      .notNull()
      .references(() => dbClusters.id, {onDelete: 'cascade'}),
    at: timestamp('at', {withTimezone: true}).notNull(),
    databases: integer('databases').notNull(),
    sizeBytes: bigint('size_bytes', {mode: 'number'}).notNull(),
    connections: integer('connections').notNull(),
    maxConnections: integer('max_connections').notNull(),
  },
  (t) => [primaryKey({columns: [t.clusterId, t.at]})],
)

/**
 * What went wrong in a client's backend: crashes and restarts (from what the agent reports anyway), errors from the
 * backend's own log (agents from 0.8.0), and queries that ran long (from the database cluster). The same problem
 * repeating is one row with a count while it keeps happening within an hour. Kept 30 days.
 */
export const backendEvents = pgTable(
  'backend_events',
  {
    id: id(),
    kind: text('kind', {enum: ['crash', 'restart', 'unhealthy', 'error', 'syntax', 'db_error', 'unhandled', 'slow_query']}).notNull(),
    /** Where it was seen: a pm2 app, a container, or a database. */
    source: text('source', {enum: ['pm2', 'container', 'database']}).notNull(),
    /** The pm2 app, container or database name. */
    sourceName: text('source_name').notNull(),
    serverId: uuid('server_id').references(() => servers.id, {onDelete: 'cascade'}),
    clusterId: uuid('cluster_id').references(() => dbClusters.id, {onDelete: 'cascade'}),
    /** The client's codename, when it's known. */
    client: text('client'),
    title: text('title').notNull(),
    detail: text('detail'),
    /** Same problem, same place: repeats within the hour add to `count` instead of a new row. */
    fingerprint: text('fingerprint').notNull(),
    count: integer('count').notNull().default(1),
    /** For a slow query: the longest it ran, in milliseconds. */
    durationMs: integer('duration_ms'),
    firstAt: timestamp('first_at', {withTimezone: true}).notNull().defaultNow(),
    lastAt: timestamp('last_at', {withTimezone: true}).notNull().defaultNow(),
  },
  (t) => [index('backend_events_last_at').on(t.lastAt), index('backend_events_fingerprint').on(t.fingerprint, t.lastAt)],
)

/**
 * What a person decided about a kind of error (all events with one fingerprint). Resolved: hidden until it happens
 * again after `at`, then it's back in the list as having come back. Muted: hidden until unmuted, and never alerted.
 */
export const errorMarks = pgTable('error_marks', {
  fingerprint: text('fingerprint').primaryKey(),
  state: text('state', {enum: ['resolved', 'muted']}).notNull(),
  note: text('note'),
  by: text('by'),
  at: timestamp('at', {withTimezone: true}).notNull().defaultNow(),
})

/** How far each backend log has been read, so a log line is only taken once. */
export const logCursors = pgTable(
  'log_cursors',
  {
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    /** pm2:<name> or container:<name> */
    key: text('key').notNull(),
    cursor: text('cursor').notNull(),
    updatedAt: timestamp('updated_at', {withTimezone: true}).notNull().defaultNow(),
  },
  (t) => [primaryKey({columns: [t.serverId, t.key]})],
)

/**
 * A name published through the frp tunnel from a local server: https://<name>.<tunnel domain> goes to the front end on
 * frontendPort and https://<name>api.<tunnel domain> to the backend on backendPort. Names are global (frps refuses
 * a second client with the same one). Several tunnels can share a server, one per client there, each with its own
 * ports. The server's agent runs one frpc with every tunnel of its server.
 */
export const tunnels = pgTable(
  'tunnels',
  {
    id: id(),
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    name: text('name').notNull(),
    clientId: uuid('client_id').references(() => clients.id, {onDelete: 'set null'}),
    frontendPort: integer('frontend_port').notNull(),
    backendPort: integer('backend_port').notNull(),
    /**
     * Both names go to the machine's local Caddy (127.0.0.1:8090), which serves the client's containers, instead of
     * the ports above (the pm2 app and nginx). Set when a client switches to containers; the ports are kept so it can
     * switch back.
     */
    viaCaddy: boolean('via_caddy').notNull().default(false),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('tunnels_name').on(t.name), index('tunnels_server').on(t.serverId)],
)

/**
 * A local server's Cloudflare Tunnel (remotely managed: its ingress rules are set through the API). One per server.
 * The tunnel stays at Cloudflare if the server row is deleted; delete it there by hand.
 */
export const cloudflareTunnels = pgTable(
  'cloudflare_tunnels',
  {
    id: id(),
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, {onDelete: 'cascade'}),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, {onDelete: 'restrict'}),
    accountId: text('account_id').notNull(),
    tunnelId: text('tunnel_id').notNull(),
    name: text('name').notNull(),
    /** The token cloudflared runs with, encrypted. */
    tokenEnc: text('token_enc').notNull(),
    /** The hostnames last published (ingress rules and CNAMEs), so ones that go away can be taken off. */
    hostnames: text('hostnames')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    appliedAt: timestamp('applied_at', {withTimezone: true}),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('cloudflare_tunnels_server').on(t.serverId)],
)

/**
 * Browsers that asked for alert notifications (Web Push). One row per browser; a person can have several. The keys
 * only let the dashboard encrypt notifications for that browser; the push service relays them.
 */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: id(),
    userId: text('user_id').notNull(),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    /** Which browser, from its user agent, to tell them apart in the list. */
    device: text('device'),
    createdAt: createdAt(),
    lastSentAt: timestamp('last_sent_at', {withTimezone: true}),
  },
  (t) => [uniqueIndex('push_subscriptions_endpoint').on(t.endpoint)],
)

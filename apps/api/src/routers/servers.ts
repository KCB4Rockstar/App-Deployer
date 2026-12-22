import {z} from 'zod'
import {and, desc, eq, inArray, sql} from 'drizzle-orm'
import {SetupStep, type CommandArgs, type CommandName, type Inventory} from '@deployer/shared'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {serverClients} from '../deploy/usage.ts'
import {POSTGRES_AGENT_SINCE, postgresBlocker, readServerPostgres} from '../deploy/serverPostgres.ts'
import {DISK_AGENT_SINCE, PRUNE_AGENT_SINCE, diskBlocker, readServerDisk, startDiskScan} from '../deploy/serverDisk.ts'
import {db, schema} from '../db/index.ts'
import {hashToken, newAgentToken} from '../crypto.ts'
import {audit} from '../audit.ts'
import {env} from '../env.ts'
import {isConnected, runCommand, sendCommand} from '../agent/hub.ts'
import {randomUUID} from 'node:crypto'
import {startAgentTask} from '../agent/tasks.ts'
import {agentRelease, compareVersions} from '../agent/release.ts'
import {AGENT_CHANGES} from '../agent/changelog.ts'

/** Missing setup steps that can run now. Null when the agent is too old to report setup. */
/** Local servers are reached through the tunnel, so they get the local Caddy (127.0.0.1:8090, behind the tunnel) instead of the cloud servers' Caddy on ports 80/443. */
const LOCAL_STEPS = new Set(['updates', 'swap', 'docker', 'caddy-local', 'wsl-mirrored', 'postgres-local'])
/** On local servers Docker waits until clients run there in containers, so it doesn't count as missing setup. */
const LOCAL_AUTO_STEPS = new Set(['updates', 'swap'])
/** Only for local servers (the agent reports them everywhere): a cloud server has its own Caddy. */
const LOCAL_ONLY_STEPS = new Set(['caddy-local', 'wsl-mirrored'])
/** Installed when wanted (for apps with a database), so never counted as missing. */
const ON_REQUEST_STEPS = new Set(['postgres-local'])

/** Steps of VEC's that agents before 0.39.0 still report (print libraries, Meilisearch). Never needed here. */
const RETIRED_STEPS = new Set(['print', 'meilisearch', 'meilisearch-local'])

export function pendingSetup(inventory: Omit<Inventory, 'type'> | null, kind: 'droplet' | 'local' = 'droplet') {
  if (!inventory?.setup) return null
  return inventory.setup
    .filter((c) => c.state === 'missing' && (kind === 'droplet' ? !LOCAL_ONLY_STEPS.has(c.step) && !ON_REQUEST_STEPS.has(c.step) : LOCAL_AUTO_STEPS.has(c.step)))
    .map((c) => c.step)
    .filter((st): st is SetupStep => !RETIRED_STEPS.has(st))
}

/** Agents from 0.2.0 can replace themselves when asked; older ones need the install command run once. */
const SELF_UPDATE_SINCE = '0.2.0'
/** Agents from 0.8.0 can be given the dashboard's new address before it moves. */
const CONTROL_URLS_SINCE = '0.8.0'
/** Agents from 0.19.0 report the machine's name and can give it a .local name. */
export const LOCAL_NAME_SINCE = '0.19.0'
const canSelfUpdate = (v: string | null) => !!v && compareVersions(v, SELF_UPDATE_SINCE) >= 0

function updateAvailable(current: string | null, latest: string | null) {
  return !!current && !!latest && compareVersions(latest, current) > 0
}

/** Records a long-running task and sends it to the agent. One task per server at a time. */
async function startTask(
  ctx: {user: {id: string; email: string; label: string}; ip: string},
  serverId: string,
  kind: 'setup' | 'agentUpdate',
  command: CommandName,
  args: CommandArgs,
) {
  const {taskId} = await startAgentTask({serverId, kind, command, args, requestedBy: ctx.user.label})
  await audit(ctx.user, `server.${kind === 'setup' ? 'setup' : 'agent_update'}`, `server:${serverId}`, {task: taskId, ...args, sha256: undefined}, ctx.ip)
  return {taskId}
}

/** Sends a server the latest agent, after checking it can take it. */
async function startAgentUpdate(ctx: Parameters<typeof startTask>[0], id: string) {
  const [row] = await db
    .select({facts: schema.servers.facts, agentVersion: schema.servers.agentVersion})
    .from(schema.servers)
    .where(eq(schema.servers.id, id))
  if (!row) throw new TRPCError({code: 'NOT_FOUND'})
  const release = await agentRelease()
  if (!release) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'No agent build found. Run build.ps1 in apps/agent.'})
  const arch = row.facts?.arch as keyof typeof release.sha256 | undefined
  const sha256 = arch ? release.sha256[arch] : undefined
  if (!sha256) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `No agent build for ${row.facts?.arch ?? 'this architecture'}`})
  if (!canSelfUpdate(row.agentVersion))
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Agents older than ${SELF_UPDATE_SINCE} can't update themselves. Run the install command on the server once.`})
  if (row.agentVersion && compareVersions(release.version, row.agentVersion) < 0)
    throw new TRPCError({code: 'BAD_REQUEST', message: `The server runs ${row.agentVersion}, newer than ${release.version}`})
  return startTask(ctx, id, 'agentUpdate', 'updateAgent', {version: release.version, sha256})
}

// ---- bulk agent update: kept here, not in the browser, so it carries on when the page is left

type BulkItem = {serverId: string; name: string; state: 'waiting' | 'starting' | 'updating' | 'done' | 'failed'; taskId?: string; error?: string}
type BulkRun = {running: boolean; version: string; startedBy: string; startedAt: string; items: BulkItem[]}
let bulk: BulkRun | null = null

async function runBulk(ctx: Parameters<typeof startTask>[0], run: BulkRun) {
  // One at a time, to the end: every server downloads the new agent through the dashboard's own connection, and
  // several downloads at once can choke it enough to drop every agent's connection.
  for (const item of run.items) {
    item.state = 'starting'
    try {
      const {taskId} = await startAgentUpdate(ctx, item.serverId)
      Object.assign(item, {state: 'updating', taskId})
      // A server on a slow link (a client's site) can take a quarter of an hour or more to download the agent.
      const until = Date.now() + 125 * 60_000
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000))
        const [t] = await db.select({status: schema.serverTasks.status, error: schema.serverTasks.error}).from(schema.serverTasks).where(eq(schema.serverTasks.id, taskId))
        if (t && t.status !== 'running') {
          Object.assign(item, t.status === 'succeeded' ? {state: 'done'} : {state: 'failed', error: t.error ?? 'Failed'})
          break
        }
        if (Date.now() > until) {
          Object.assign(item, {state: 'failed', error: 'Still running after 2 hours; check the server page.'})
          break
        }
      }
    } catch (e) {
      Object.assign(item, {state: 'failed', error: (e as Error).message})
    }
  }
  run.running = false
}

/** What to paste on the server. The token is shown once and only its hash is stored. */
function installCommand(token: string) {
  return `curl -fsSL ${agentBase()}/agent/install.sh | sudo bash -s -- --token ${token}`
}

/**
 * For a Windows machine at a client's site: run in PowerShell as Administrator. It sets up WSL with its own Ubuntu
 * (vec) and installs the same agent inside it.
 */
function windowsInstallCommand(token: string) {
  return `& ([scriptblock]::Create((irm ${agentBase()}/agent/install.ps1))) -Token ${token}`
}

/** The agent endpoint also serves the install script and binary, so a new server only needs to reach one host. */
function agentBase() {
  return env.AGENT_PUBLIC_URL.replace(/^ws/, 'http').replace(/\/agent\/ws$/, '')
}

const serverColumns = {
  id: schema.servers.id,
  name: schema.servers.name,
  kind: schema.servers.kind,
  location: schema.servers.location,
  providerId: schema.servers.providerId,
  externalId: schema.servers.externalId,
  region: schema.servers.region,
  publicIp: schema.servers.publicIp,
  agentStatus: schema.servers.agentStatus,
  agentVersion: schema.servers.agentVersion,
  facts: schema.servers.facts,
  heartbeat: schema.servers.heartbeat,
  lastSeenAt: schema.servers.lastSeenAt,
  inventoryAt: schema.servers.inventoryAt,
  createdAt: schema.servers.createdAt,
}

export const serversRouter = router({
  list: protectedProcedure.query(async () => {
    const latest = (await agentRelease())?.version ?? null
    const rows = await db
      .select({...serverColumns, inventory: schema.servers.inventory})
      .from(schema.servers)
      .orderBy(schema.servers.name)
    // The list page only needs counts, not the full inventory.
    return rows.map(({inventory, ...r}) => ({
      ...r,
      pm2Count: inventory?.pm2.length ?? null,
      pm2Unhealthy: inventory?.pm2.filter((p) => p.status !== 'online').length ?? null,
      siteCount: inventory?.nginx.length ?? null,
      setupPending: pendingSetup(inventory, r.kind)?.length ?? null,
      agentUpdateAvailable: updateAvailable(r.agentVersion, latest),
    }))
  }),

  /** Every client on the server (the dashboard's and pm2's) with the memory, disk and database each takes. */
  clients: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.id))
    if (!server) throw new TRPCError({code: 'NOT_FOUND', message: 'Server not found'})
    return {
      rows: await serverClients(server),
      measuredAt: server.inventory?.usage?.measuredAt ?? null,
      reported: !!server.inventory?.usage,
    }
  }),

  get: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [row] = await db
      .select({...serverColumns, inventory: schema.servers.inventory})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.id))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    const latest = (await agentRelease())?.version ?? null
    return {
      ...row,
      connected: isConnected(row.id),
      latestAgentVersion: latest,
      agentUpdateAvailable: updateAvailable(row.agentVersion, latest),
      agentCanSelfUpdate: canSelfUpdate(row.agentVersion),
      /** Updates an installed agent in place, keeping its token. For agents too old to update themselves. */
      manualUpdateCommand: `curl -fsSL ${agentBase()}/agent/install.sh | sudo bash`,
    }
  }),

  /** Runs setup steps on the server: the ones given, or every missing one. Blocked steps are refused. */
  /**
   * The server's own Postgres, read now through its agent: version, connections against the limit, every database
   * with its size, owner and connections, which deployment uses it, and its local backups. Read-only.
   */
  postgres: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.id))
    if (!s) throw new TRPCError({code: 'NOT_FOUND'})
    const blocked = postgresBlocker(s)
    if (blocked) return {blocked, since: POSTGRES_AGENT_SINCE, error: null, pg: null}
    const owners = await db
      .select({database: schema.deployments.databaseName, codename: schema.deployments.codename, appName: schema.apps.name})
      .from(schema.deployments)
      .innerJoin(schema.apps, eq(schema.apps.id, schema.deployments.appId))
      .where(eq(schema.deployments.serverId, s.id))
    const lb = schema.localBackups
    const backups = await db
      .select({database: lb.databaseName, n: sql<number>`count(*)::int`, last: sql<string | null>`max(${lb.createdAt})`})
      .from(lb)
      .where(and(eq(lb.serverId, s.id), eq(lb.status, 'succeeded')))
      .groupBy(lb.databaseName)
    let pg
    try {
      pg = await readServerPostgres(s)
    } catch (e) {
      return {blocked: null, since: POSTGRES_AGENT_SINCE, error: (e as Error).message, pg: null}
    }
    return {
      blocked: null,
      since: POSTGRES_AGENT_SINCE,
      error: null,
      pg: {
        version: pg.info.version,
        port: pg.port,
        connections: {used: pg.info.used, active: pg.info.active, usable: pg.info.usable, max: pg.info.maxConnections},
        statements: pg.info.statements,
        running: pg.info.running.map((r) => ({database: r.database, ms: r.ms, query: r.query.replace(/\s+/g, ' ').trim().slice(0, 300)})),
        databases: pg.info.databases.map((d) => {
          const o = owners.find((x) => x.database === d.name)
          const b = backups.find((x) => x.database === d.name)
          return {...d, deployment: o ? {codename: o.codename, app: o.appName} : null, backups: b?.n ?? 0, lastBackup: b?.last ?? null}
        }),
      },
    }
  }),

  /**
   * The server's disks, read now through its agent: each filesystem's size, used and free, what Docker takes, and the
   * last scan of a filesystem (its biggest folders and files), or the one running now. Read-only.
   */
  disk: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.id))
    if (!s) throw new TRPCError({code: 'NOT_FOUND'})
    const blocked = diskBlocker(s)
    if (blocked) return {blocked, since: DISK_AGENT_SINCE, error: null, disk: null}
    try {
      return {blocked: null, since: DISK_AGENT_SINCE, error: null, disk: await readServerDisk(s)}
    } catch (e) {
      return {blocked: null, since: DISK_AGENT_SINCE, error: (e as Error).message, disk: null}
    }
  }),

  /** Starts a scan of one of the server's filesystems (only reads; up to 4 minutes). `disk` shows it when done. */
  scanDisk: protectedProcedure.input(z.object({id: z.string().uuid(), path: z.string().min(1).max(4096)})).mutation(async ({input}) => {
    const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.id))
    if (!s) throw new TRPCError({code: 'NOT_FOUND'})
    const blocked = diskBlocker(s)
    if (blocked) throw new TRPCError({code: 'PRECONDITION_FAILED', message: blocked})
    try {
      const st = startDiskScan(s, input.path)
      return {path: st.path, startedAt: st.startedAt}
    } catch (e) {
      throw new TRPCError({code: 'CONFLICT', message: (e as Error).message})
    }
  }),

  /**
   * Removes the Docker images no container uses (running or stopped) as a task, so it never runs beside a deploy.
   * Each deployment's current image and its previous release's (kept, stopped, for going back) stay.
   */
  pruneImages: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.id))
    if (!s) throw new TRPCError({code: 'NOT_FOUND'})
    if (compareVersions(s.agentVersion ?? '0', PRUNE_AGENT_SINCE) < 0)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Removing images needs agent ${PRUNE_AGENT_SINCE} or later on ${s.name}.`})
    const {taskId} = await startAgentTask({serverId: s.id, kind: 'pruneImages', command: 'pruneImages', args: {}, requestedBy: ctx.user.label})
    await audit(ctx.user, 'server.prune_images', `server:${s.id}`, {task: taskId}, ctx.ip)
    return {taskId}
  }),

  runSetup: protectedProcedure
    .input(z.object({id: z.string().uuid(), steps: z.array(SetupStep).min(1).optional()}))
    .mutation(async ({ctx, input}) => {
      const [row] = await db
        .select({inventory: schema.servers.inventory, kind: schema.servers.kind})
        .from(schema.servers)
        .where(eq(schema.servers.id, input.id))
      if (!row) throw new TRPCError({code: 'NOT_FOUND'})
      const checks = row.inventory?.setup
      if (!checks)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This agent is too old to run setup. Update the agent first.'})
      const steps = input.steps ?? pendingSetup(row.inventory, row.kind)!
      if (row.kind === 'local' && steps.some((st) => !LOCAL_STEPS.has(st)))
        throw new TRPCError({code: 'BAD_REQUEST', message: "That's the cloud-server version; local servers get the local Caddy"})
      if (row.kind !== 'local' && steps.some((st) => LOCAL_ONLY_STEPS.has(st)))
        throw new TRPCError({code: 'BAD_REQUEST', message: "That's the local-server version; cloud servers get their own Caddy"})
      if (!steps.length) throw new TRPCError({code: 'BAD_REQUEST', message: 'Nothing to set up'})
      for (const step of steps) {
        const c = checks.find((x) => x.step === step)
        if (c?.state === 'blocked') throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${step}: ${c.detail}`})
      }
      return startTask(ctx, input.id, 'setup', 'runSetup', {steps})
    }),

  /**
   * A local server's name on its site's network: renames the machine (when the name differs) and installs avahi so
   * people there reach it at <name>.local, for sites without a fixed address. Not on WSL, where it's Windows' name.
   */
  setLocalName: protectedProcedure
    .input(z.object({id: z.string().uuid(), name: z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, 'letters, digits and dashes, such as homeserver')}))
    .mutation(async ({ctx, input}) => {
      const [row] = await db
        .select({kind: schema.servers.kind, facts: schema.servers.facts, agentVersion: schema.servers.agentVersion})
        .from(schema.servers)
        .where(eq(schema.servers.id, input.id))
      if (!row) throw new TRPCError({code: 'NOT_FOUND'})
      if (row.kind !== 'local') throw new TRPCError({code: 'BAD_REQUEST', message: 'Only local servers get a .local name'})
      if (row.facts?.wsl)
        throw new TRPCError({code: 'BAD_REQUEST', message: "On WSL the machine's name is Windows' computer name; rename it in Windows instead"})
      if (compareVersions(row.agentVersion ?? '0', LOCAL_NAME_SINCE) < 0)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Needs agent ${LOCAL_NAME_SINCE} or later. Update the agent first.`})
      return startTask(ctx, input.id, 'setup', 'setLocalName', {setLocalName: {name: input.name}})
    }),

  /**
   * Every server's agent: its version, what updating to the latest would add, and whether now is a safe time to
   * update it (connected, no task running on it). Updating only restarts deployer-agent; pm2 apps and
   * containers keep running.
   */
  agents: protectedProcedure.query(async () => {
    const release = await agentRelease()
    const rows = await db.select({id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind, agentVersion: schema.servers.agentVersion, facts: schema.servers.facts}).from(schema.servers).orderBy(schema.servers.name)
    const running = await db.select({serverId: schema.serverTasks.serverId, kind: schema.serverTasks.kind}).from(schema.serverTasks).where(eq(schema.serverTasks.status, 'running'))
    const latest = release?.version ?? null
    return {
      latest,
      changes: AGENT_CHANGES,
      /** The current or last bulk update, if not cleared. */
      bulk,
      servers: rows.map((s) => {
        const behind = updateAvailable(s.agentVersion, latest)
        const busy = running.filter((t) => t.serverId === s.id)
        const blockers = [
          !isConnected(s.id) && "The agent isn't connected.",
          !canSelfUpdate(s.agentVersion) && `Agents older than ${SELF_UPDATE_SINCE} can't update themselves; run the install command on the server once.`,
          busy.length > 0 && `A ${busy.map((b) => b.kind).join(', ')} task is running on it.`,
        ].filter((x): x is string => !!x)
        return {
          id: s.id,
          name: s.name,
          kind: s.kind,
          os: s.facts?.os ?? null,
          wsl: !!s.facts?.wsl,
          agentVersion: s.agentVersion,
          behind,
          /** What the server gets by updating: every change after its version, up to the latest. */
          gains: behind ? AGENT_CHANGES.filter((c) => compareVersions(c.version, s.agentVersion ?? '0') > 0 && compareVersions(c.version, latest!) <= 0) : [],
          safeNow: behind && blockers.length === 0,
          blockers,
        }
      }),
    }
  }),

  /** Where this dashboard is reached, and which agents can be pointed at a new address before it moves. */
  hosting: protectedProcedure.query(async () => {
    const rows = await db.select({id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind, agentVersion: schema.servers.agentVersion}).from(schema.servers).orderBy(schema.servers.name)
    return {
      webOrigin: env.WEB_ORIGIN,
      agentUrl: env.AGENT_PUBLIC_URL,
      since: CONTROL_URLS_SINCE,
      servers: rows.map((s) => ({
        ...s,
        connected: isConnected(s.id),
        canFollow: compareVersions(s.agentVersion ?? '0', CONTROL_URLS_SINCE) >= 0,
      })),
    }
  }),

  /**
   * Before the dashboard moves: tells every connected agent to try `url` first from its next reconnect, and this
   * dashboard's current address after it. Nothing reconnects now; once this dashboard stops, agents find the new one.
   */
  pointAgentsTo: protectedProcedure
    .input(z.object({url: z.string().regex(/^wss:\/\/[a-z0-9.-]+(:\d+)?\/agent\/ws$/i, 'Use the form wss://host/agent/ws')}))
    .mutation(async ({ctx, input}) => {
      const rows = await db.select({id: schema.servers.id, name: schema.servers.name, agentVersion: schema.servers.agentVersion}).from(schema.servers)
      const urls = [...new Set([input.url, env.AGENT_PUBLIC_URL])]
      const results = await Promise.all(
        rows.map(async (s) => {
          if (compareVersions(s.agentVersion ?? '0', CONTROL_URLS_SINCE) < 0) return {name: s.name, ok: false, error: `Needs agent ${CONTROL_URLS_SINCE} or later`}
          const r = await runCommand(s.id, randomUUID(), 'setControlUrls', {controlUrls: urls}, 30_000)
          return {name: s.name, ok: r.ok, error: r.error}
        }),
      )
      await audit(ctx.user, 'server.point_agents', 'servers', {url: input.url, results}, ctx.ip)
      return results
    }),

  /** Has the agent replace itself with the version this control plane serves, then restart. */
  updateAgent: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(({ctx, input}) => startAgentUpdate(ctx, input.id)),

  /**
   * Updates the agent on several servers, one after another, run by the dashboard itself: leaving the page doesn't
   * stop it, and `agents` reports how far it got. One run at a time. A restart of the dashboard ends the run (the
   * update already sent to a server still finishes there).
   */
  bulkUpdate: protectedProcedure.input(z.object({ids: z.array(z.string().uuid()).min(1).max(200)})).mutation(async ({ctx, input}) => {
    if (bulk?.running) throw new TRPCError({code: 'CONFLICT', message: 'A bulk update is already running'})
    const release = await agentRelease()
    if (!release) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'No agent build found. Run build.ps1 in apps/agent.'})
    const rows = await db.select({id: schema.servers.id, name: schema.servers.name}).from(schema.servers).where(inArray(schema.servers.id, input.ids))
    const run: BulkRun = {
      running: true,
      version: release.version,
      startedBy: ctx.user.label,
      startedAt: new Date().toISOString(),
      items: input.ids.flatMap((id) => {
        const r = rows.find((r) => r.id === id)
        return r ? [{serverId: r.id, name: r.name, state: 'waiting' as const}] : []
      }),
    }
    bulk = run
    await audit(ctx.user, 'server.agent_bulk_update', null, {version: release.version, servers: run.items.map((i) => i.name)}, ctx.ip)
    void runBulk(ctx, run)
    return {ok: true}
  }),

  /** Hides a finished bulk run's results. */
  bulkClear: protectedProcedure.mutation(() => {
    if (bulk && !bulk.running) bulk = null
  }),

  /** Recent tasks, without their output, with the client each was for (null for the server's own tasks). */
  tasks: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) => {
    const t = schema.serverTasks
    return db
      .select({
        id: t.id,
        kind: t.kind,
        args: t.args,
        status: t.status,
        error: t.error,
        requestedBy: t.requestedBy,
        createdAt: t.createdAt,
        finishedAt: t.finishedAt,
        client: schema.deployments.codename,
      })
      .from(t)
      .leftJoin(schema.deployments, eq(schema.deployments.id, t.deploymentId))
      .where(eq(t.serverId, input.id))
      .orderBy(desc(t.createdAt))
      .limit(15)
  }),

  task: protectedProcedure.input(z.object({taskId: z.string().uuid()})).query(async ({input}) => {
    const [row] = await db.select().from(schema.serverTasks).where(eq(schema.serverTasks.id, input.taskId))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    return row
  }),

  register: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(64),
        /** local: a machine at a client's site, reached through the tunnel (no public IP, no DNS records). */
        kind: z.enum(['droplet', 'local']).default('droplet'),
        location: z.string().max(200).optional(),
        publicIp: z.union([z.ipv4(), z.literal('')]).optional(),
        providerId: z.string().uuid().optional(),
        externalId: z.string().optional(),
        region: z.string().optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const token = newAgentToken()
      const [row] = await db
        .insert(schema.servers)
        .values({...input, location: input.location || null, publicIp: input.kind === 'local' ? null : input.publicIp || null, agentTokenHash: hashToken(token)})
        .returning({id: schema.servers.id})
        .catch((e) => {
          if (String(e?.cause?.code ?? e?.code) === '23505')
            throw new TRPCError({code: 'CONFLICT', message: `A server named ${input.name} already exists`})
          throw e
        })
      await audit(ctx.user, 'server.register', `server:${row!.id}`, {name: input.name, kind: input.kind}, ctx.ip)
      return {id: row!.id, token, installCommand: installCommand(token), windowsInstallCommand: windowsInstallCommand(token)}
    }),

  /** Issues a new agent token. The old one stops working immediately and its live connection is dropped. */
  rotateToken: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const token = newAgentToken()
    await db.update(schema.servers).set({agentTokenHash: hashToken(token)}).where(eq(schema.servers.id, input.id))
    await audit(ctx.user, 'server.rotate_token', `server:${input.id}`, null, ctx.ip)
    return {token, installCommand: installCommand(token), windowsInstallCommand: windowsInstallCommand(token)}
  }),

  /** The name is only a label (everything refers to a server by its id), so renaming changes nothing on the server. */
  rename: protectedProcedure
    .input(z.object({id: z.string().uuid(), name: z.string().trim().min(1).max(64), location: z.string().trim().max(120).nullish()}))
    .mutation(async ({ctx, input}) => {
      const [old] = await db.select({name: schema.servers.name, location: schema.servers.location}).from(schema.servers).where(eq(schema.servers.id, input.id))
      if (!old) throw new TRPCError({code: 'NOT_FOUND'})
      const [clash] = await db.select({id: schema.servers.id}).from(schema.servers).where(eq(schema.servers.name, input.name))
      if (clash && clash.id !== input.id) throw new TRPCError({code: 'CONFLICT', message: `Another server is already called ${input.name}.`})
      const location = input.location === undefined ? old.location : input.location || null
      await db.update(schema.servers).set({name: input.name, location}).where(eq(schema.servers.id, input.id))
      await audit(ctx.user, 'server.rename', `server:${input.id}`, {from: old.name, to: input.name, location}, ctx.ip)
      return {ok: true}
    }),

  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [row] = await db.delete(schema.servers).where(eq(schema.servers.id, input.id)).returning({name: schema.servers.name})
    await audit(ctx.user, 'server.remove', `server:${input.id}`, {name: row?.name}, ctx.ip)
  }),

  refreshInventory: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(({input}) => {
    if (!sendCommand(input.id, 'refreshInventory'))
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The agent is not connected'})
    return {sent: true}
  }),

  recentActivity: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) =>
    db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.target, `server:${input.id}`))
      .orderBy(desc(schema.auditLog.at))
      .limit(20),
  ),
})

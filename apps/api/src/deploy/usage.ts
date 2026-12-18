// What each client takes (memory, disk, database), and whether a server and a database cluster have room for one
// more. Memory and disk come from the agent's inventory (agents from 0.17.0 measure containers and folders), database
// sizes from the cluster itself (or, for a local server's own Postgres, from the agent).
import {eq, inArray} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {connect, readSlots} from '../routers/clusters.ts'
import {providerToken} from '../routers/providers.ts'
import {digitalocean} from '../providers/digitalocean.ts'
import {sharedEnv} from './settings.ts'

type Server = typeof schema.servers.$inferSelect

/** Agent version from which containers' memory and clients' folder sizes are reported. */
export const USAGE_AGENT_SINCE = '0.17.0'

// ---- database clusters

type ClusterStats = {
  sizes: Map<string, number>
  totalBytes: number
  /** The cluster's disk, when it's a DigitalOcean cluster the dashboard knows the id of. */
  storageBytes: number | null
}
const clusterCache = new Map<string, {at: number; stats: Promise<ClusterStats>}>()

/** Sizes of every database on a cluster and its disk. Cached for 5 minutes (connections are read live, see liveSlots). */
export function clusterStats(clusterId: string): Promise<ClusterStats> {
  const hit = clusterCache.get(clusterId)
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.stats
  const stats = readClusterStats(clusterId)
  clusterCache.set(clusterId, {at: Date.now(), stats})
  stats.catch(() => clusterCache.delete(clusterId))
  return stats
}

async function readClusterStats(clusterId: string): Promise<ClusterStats> {
  const [cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  const storage = (async () => {
    if (!cluster?.providerId || !cluster.externalId) return null
    try {
      const {token} = await providerToken(cluster.providerId)
      const c = await digitalocean.database(token, cluster.externalId)
      return c.storage_size_mib ? c.storage_size_mib * 1024 * 1024 : null
    } catch {
      return null
    }
  })()
  const client = await connect(clusterId)
  try {
    const sizes = await client.query<{name: string; size: string}>(
      "select datname as name, pg_database_size(datname) as size from pg_database where not datistemplate and datname not in ('_dodb')",
    )
    const map = new Map(sizes.rows.map((r) => [r.name, Number(r.size)]))
    return {
      sizes: map,
      totalBytes: [...map.values()].reduce((a, b) => a + b, 0),
      storageBytes: await storage,
    }
  } finally {
    await client.end().catch(() => {})
  }
}

/** A cluster's connection slots right now, read from the cluster each time (they change by the second). */
async function liveSlots(clusterId: string) {
  const client = await connect(clusterId)
  try {
    return await readSlots(client)
  } finally {
    await client.end().catch(() => {})
  }
}

// ---- per client

export type ClientUsage = {
  /** Memory of its running containers or its pm2 app; null when the agent doesn't report it. */
  memoryBytes: number | null
  /** Its own files on the server (not the shared app image or code). */
  diskBytes: number | null
  databaseBytes: number | null
  /** Why a figure is missing, when it is. */
  note: string | null
}

const sum = (ns: (number | undefined | null)[]) => {
  const xs = ns.filter((n): n is number => typeof n === 'number')
  return xs.length ? xs.reduce((a, b) => a + b, 0) : null
}

/** A local server's own database, from the agent's list (sized hourly). */
function localDatabaseSize(server: Server, name: string) {
  return server.inventory?.databases?.find((d) => d.database === name && d.onMachine)?.sizeBytes ?? null
}

async function databaseSize(server: Server, clusterId: string | null, name: string | null) {
  if (!name) return null
  if (!clusterId) return localDatabaseSize(server, name)
  try {
    return (await clusterStats(clusterId)).sizes.get(name) ?? null
  } catch {
    return null
  }
}

function containerUsage(server: Server, code: string) {
  const inv = server.inventory
  const running = (inv?.deployments ?? []).filter((c) => c.code === code && c.state === 'running')
  return {
    memoryBytes: running.length ? sum(running.map((c) => c.memoryBytes)) : 0,
    diskBytes: inv?.usage ? (inv.usage.clients[code] ?? 0) : null,
    reported: !!inv?.usage,
  }
}

/** What one of the dashboard's clients takes on its server. */
export async function deploymentUsage(deploymentId: string): Promise<ClientUsage & {server: string}> {
  const [row] = await db
    .select({d: schema.deployments, client: schema.clients, server: schema.servers})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .innerJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
    .where(eq(schema.deployments.id, deploymentId))
  if (!row) return {memoryBytes: null, diskBytes: null, databaseBytes: null, note: 'No server', server: ''}
  const c = containerUsage(row.server, row.client.codename)
  return {
    server: row.server.name,
    memoryBytes: c.reported ? c.memoryBytes : null,
    diskBytes: c.diskBytes,
    databaseBytes: await databaseSize(row.server, row.d.dbClusterId, row.d.databaseName),
    note: c.reported ? null : `Memory and disk show once ${row.server.name}'s agent is on ${USAGE_AGENT_SINCE} or later.`,
  }
}

export type ServerClientRow = ClientUsage & {
  /** The client's codename, when it's one the dashboard knows (its page link). */
  codename: string | null
  displayName: string
  /** containers: run by the dashboard; pm2: an app pm2 runs here. */
  kind: 'containers' | 'pm2'
  pm2Name: string | null
  windows: boolean
  status: string
  /** The database cluster its database is on; null for the server's own Postgres or when it isn't known. */
  clusterId: string | null
  /** Its database is the server's own Postgres. */
  localDatabase: boolean
}

/** Every client on a server, the dashboard's and pm2's, with what each takes. */
export async function serverClients(server: Server): Promise<ServerClientRow[]> {
  const inv = server.inventory
  const deps = await db
    .select({d: schema.deployments, client: schema.clients})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(eq(schema.deployments.serverId, server.id))
  const rows: ServerClientRow[] = []
  // Deployments still on review/staging are reached through their pm2 app below; staging's containers count here.
  for (const {d, client} of deps) {
    const c = containerUsage(server, client.codename)
    rows.push({
      codename: client.codename,
      displayName: client.displayName,
      kind: 'containers',
      pm2Name: null,
      windows: false,
      status: d.status,
      clusterId: d.dbClusterId,
      localDatabase: !d.dbClusterId && !!d.databaseName,
      memoryBytes: c.reported ? c.memoryBytes : null,
      diskBytes: c.diskBytes,
      databaseBytes: await databaseSize(server, d.dbClusterId, d.databaseName),
      note: null,
    })
  }

  // pm2 apps: their database from their .env (as the agent found it), sized on the cluster with that host, or by the
  // agent when it's the machine's own Postgres.
  const migrations = await db
    .select({pm2Name: schema.migrations.pm2Name, deploymentId: schema.migrations.deploymentId, stage: schema.migrations.stage})
    .from(schema.migrations)
    .where(eq(schema.migrations.sourceServerId, server.id))
  const migratedIds = migrations.map((m) => m.deploymentId)
  const migratedClients = migratedIds.length
    ? await db
        .select({id: schema.deployments.id, codename: schema.clients.codename})
        .from(schema.deployments)
        .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
        .where(inArray(schema.deployments.id, migratedIds))
    : []
  const clusters = await db.select({id: schema.dbClusters.id, host: schema.dbClusters.host}).from(schema.dbClusters)
  for (const p of inv?.pm2 ?? []) {
    if (/^meil/i.test(p.name) || p.port === 7700 || /[\\/]pm2[\\/]lib[\\/]API[\\/]Serve\.js$/.test(p.script ?? '')) continue
    const dbInfo = inv?.databases?.find((d) => d.pm2Names.includes(p.name))
    let databaseBytes: number | null = null
    let clusterId: string | null = null
    if (dbInfo?.onMachine) databaseBytes = dbInfo.sizeBytes
    else if (dbInfo) {
      const cluster = clusters.find((c) => c.host === dbInfo.host)
      clusterId = cluster?.id ?? null
      if (cluster) databaseBytes = await databaseSize(server, cluster.id, dbInfo.database)
    }
    const m = migrations.find((x) => x.pm2Name === p.name)
    const codename = m ? (migratedClients.find((c) => c.id === m.deploymentId)?.codename ?? null) : null
    rows.push({
      codename,
      displayName: p.name,
      kind: 'pm2',
      pm2Name: p.name,
      windows: !!p.windows,
      clusterId,
      localDatabase: !!dbInfo?.onMachine,
      status: m?.stage === 'live' ? `${p.status} · moved to containers` : p.status,
      memoryBytes: p.status === 'online' ? p.memoryBytes : 0,
      diskBytes: inv?.usage ? (inv.usage.pm2[p.name] ?? null) : null,
      databaseBytes,
      note: p.windows && inv?.usage ? "Windows apps' folders aren't measured" : null,
    })
  }
  return rows
}

// ---- capacity

export type CapacityCheck = {key: string; label: string; state: 'ok' | 'warn' | 'bad' | 'unknown'; detail: string}

const GB = 1024 ** 3
const MB = 1024 ** 2
const fmt = (n: number) => (n >= GB ? `${(n / GB).toFixed(1)} GB` : `${Math.round(n / MB)} MB`)

/** The memory a backend container typically takes, from those running anywhere (median), or 450 MB. */
export async function typicalBackendMemory() {
  const servers = await db.select({inventory: schema.servers.inventory}).from(schema.servers)
  const xs = servers
    .flatMap((s) => s.inventory?.deployments ?? [])
    .filter((c) => c.component === 'backend' && c.live && typeof c.memoryBytes === 'number')
    .map((c) => c.memoryBytes!)
    .sort((a, b) => a - b)
  return xs.length ? xs[Math.floor(xs.length / 2)]! : 450 * MB
}

/**
 * Whether a server (and the database cluster, or the server's own Postgres when clusterId is null) has room for what
 * a new client needs. `bad` means it doesn't fit; `warn` means it fits but leaves little room.
 */
export async function capacityChecks(
  server: Server,
  clusterId: string | null,
  need: {memoryBytes: number; diskBytes: number; databaseBytes: number; connections: number; what: string},
): Promise<CapacityCheck[]> {
  const checks: CapacityCheck[] = []
  const total = server.facts?.memTotalBytes
  const used = server.heartbeat?.memUsedBytes
  if (!total || used === undefined) checks.push({key: 'memory', label: 'Memory', state: 'unknown', detail: `${server.name} hasn't reported its memory yet.`})
  else {
    const after = used + need.memoryBytes
    const share = after / total
    checks.push({
      key: 'memory',
      label: 'Memory',
      state: share > 0.95 ? 'bad' : share > 0.85 ? 'warn' : 'ok',
      detail: `${fmt(used)} of ${fmt(total)} in use; ${need.what} needs about ${fmt(need.memoryBytes)}, which makes ${Math.round(share * 100)}%.${share > 0.95 ? ' It would run out of memory and lean on swap, slowing every client here.' : ''}`,
    })
  }

  // Docker, the client's files and (on the server's own Postgres) its database all live on /.
  const root = server.heartbeat?.disks.find((d) => d.mount === '/')
  const onDisk = need.diskBytes + (clusterId ? 0 : need.databaseBytes)
  if (!root) checks.push({key: 'disk', label: 'Disk', state: 'unknown', detail: `${server.name} hasn't reported its disk yet.`})
  else {
    const free = root.totalBytes - root.usedBytes
    const freeAfter = free - onDisk
    const share = (root.usedBytes + onDisk) / root.totalBytes
    checks.push({
      key: 'disk',
      label: 'Disk',
      state: freeAfter < 2 * GB ? 'bad' : freeAfter < 5 * GB || share > 0.85 ? 'warn' : 'ok',
      detail: `${fmt(free)} free of ${fmt(root.totalBytes)} on /; ${need.what} needs about ${fmt(onDisk)}${clusterId ? '' : ' (its database included, on this machine)'}, leaving ${fmt(Math.max(0, freeAfter))}.`,
    })
    if (!clusterId && server.facts?.wsl)
      checks.push({
        key: 'disk-windows',
        label: 'Disk (Windows)',
        state: 'unknown',
        detail: "A database on Windows' own Postgres is on its C: drive, which isn't checked here. Check its free space on the machine.",
      })
  }

  if (clusterId) {
    try {
      const [st, slots] = await Promise.all([clusterStats(clusterId), liveSlots(clusterId)])
      const after = slots.used + need.connections
      checks.push({
        key: 'connections',
        label: 'Database connections',
        state: after > slots.usable ? 'bad' : after > slots.usable * 0.8 ? 'warn' : 'ok',
        detail: `${slots.used} of the ${slots.usable} connections deployments can have are open now (${slots.active} busy); ${need.what} adds up to ${need.connections} at its busiest, which makes ${after}.`,
      })
      if (st.storageBytes) {
        const share = (st.totalBytes + need.databaseBytes) / st.storageBytes
        checks.push({
          key: 'db-disk',
          label: 'Database disk',
          state: share > 0.9 ? 'bad' : share > 0.8 ? 'warn' : 'ok',
          detail: `The databases take ${fmt(st.totalBytes)} of the cluster's ${fmt(st.storageBytes)}; ${need.what} adds about ${fmt(need.databaseBytes)}, which makes ${Math.round(share * 100)}% (logs and indexes need room too).`,
        })
      } else
        checks.push({
          key: 'db-disk',
          label: 'Database disk',
          state: 'unknown',
          detail: `The databases take ${fmt(st.totalBytes)}; the cluster's disk size isn't known (it isn't linked to its DigitalOcean cluster); ${need.what} adds about ${fmt(need.databaseBytes)}.`,
        })
    } catch (e) {
      checks.push({key: 'connections', label: 'Database cluster', state: 'unknown', detail: `Couldn't read the cluster: ${(e as Error).message}`})
    }
  }
  return checks
}

/** The checks that say it doesn't fit, as one message, for refusing a request. */
export function capacityProblem(checks: CapacityCheck[]) {
  const bad = checks.filter((c) => c.state === 'bad')
  return bad.length ? `Not enough room: ${bad.map((c) => `${c.label.toLowerCase()} (${c.detail})`).join('; ')}` : null
}

/** The backend's pool size: SEQUELIZE_MAX_CONNECTIONS in the shared settings, else the backend's default of 3. */
async function poolSize() {
  return Number((await sharedEnv()).SEQUELIZE_MAX_CONNECTIONS) || 3
}

/** The image is pulled once per server; later clients share its layers. */
const imageBytes = (server: Server) =>
  (server.inventory?.deployments ?? []).some((c) => c.component === 'backend') ? 300 * MB : 1.5 * GB

/** What a new client on a server needs. */
export async function newClientChecks(server: Server, clusterId: string | null) {
  return capacityChecks(server, clusterId, {
    memoryBytes: await typicalBackendMemory(),
    diskBytes: imageBytes(server) + 50 * MB,
    databaseBytes: 100 * MB,
    connections: await poolSize(),
    what: 'a new deployment',
  })
}

/**
 * What staging a migration needs on its new server: a backend like the pm2 one (both run until the switch), its files,
 * and a copy of the live database beside it.
 */
export async function migrationChecks(migrationId: string) {
  const [m] = await db.select().from(schema.migrations).where(eq(schema.migrations.id, migrationId))
  if (!m) return []
  const [d] = await db.select().from(schema.deployments).where(eq(schema.deployments.id, m.deploymentId))
  const [target] = d?.serverId ? await db.select().from(schema.servers).where(eq(schema.servers.id, d.serverId)) : []
  const [source] = m.sourceServerId ? await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId)) : []
  if (!d || !target) return []
  const app = source?.inventory?.pm2.find((p) => p.name === m.pm2Name)
  const files = source?.inventory?.usage?.pm2[m.pm2Name] ?? 0
  const live = (await databaseSize(source ?? target, d.dbClusterId, m.liveDatabase)) ?? 0
  return capacityChecks(target, d.dbClusterId, {
    memoryBytes: Math.max(app?.memoryBytes ?? 0, await typicalBackendMemory()),
    diskBytes: imageBytes(target) + files,
    databaseBytes: live,
    connections: await poolSize(),
    what: `${m.pm2Name}'s staging`,
  })
}

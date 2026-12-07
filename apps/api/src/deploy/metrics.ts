// Usage: what each server and database cluster uses now, and a light history of it for the graphs.
//
// Every 5 minutes (only while the dashboard runs) one row per server is taken from its latest heartbeat (no extra
// work on the server), one per client on it from the agent's inventory and the database sizes (as the server's
// Clients card shows them), and one per cluster from a single small query. Rows older than KEEP_DAYS are deleted, so the
// tables stay small: about 290 rows per server or cluster a day.
import {and, eq, gte, lt} from 'drizzle-orm'
import {serverClients} from './usage.ts'
import {db, schema} from '../db/index.ts'
import {connect, readSlots} from '../routers/clusters.ts'
import {providerToken} from '../routers/providers.ts'
import {digitalocean} from '../providers/digitalocean.ts'

const EVERY_MS = 5 * 60_000
const KEEP_DAYS = 30
/** A heartbeat older than this is from a server that's gone quiet; it isn't recorded again. */
const FRESH_MS = 2 * 60_000

export type ClusterStats = {databases: number; sizeBytes: number; connections: number; maxConnections: number}
/** The clients' databases, leaving out the ones the cluster itself comes with. */
const SYSTEM_DBS = ['_dodb', 'defaultdb', 'postgres']
const statsCache = new Map<string, {at: number; v: ClusterStats | {error: string}}>()

async function readClusterStats(id: string): Promise<ClusterStats | {error: string}> {
  let client
  let v: ClusterStats | {error: string}
  try {
    client = await connect(id)
    const [{rows}, slots] = await Promise.all([
      client.query<{databases: number; size: string}>(
        `select (select count(*) from pg_database where not datistemplate and datname <> all($1))::int as databases,
                (select coalesce(sum(pg_database_size(datname)), 0) from pg_database where not datistemplate)::bigint as size`,
        [SYSTEM_DBS],
      ),
      readSlots(client),
    ])
    const r = rows[0]!
    // Connections are the slots clients hold, against the slots clients can have (the reserved ones left out).
    v = {databases: r.databases, sizeBytes: Number(r.size), connections: slots.used, maxConnections: slots.usable}
  } catch (e) {
    v = {error: (e as Error).message}
  } finally {
    await client?.end().catch(() => {})
  }
  statsCache.set(id, {at: Date.now(), v})
  return v
}

/** A cluster's databases, total size and connections now. Kept a minute, as the Overview polls. */
export async function clusterNow(id: string) {
  const hit = statsCache.get(id)
  return hit && Date.now() - hit.at < 60_000 ? hit.v : readClusterStats(id)
}

let storageCache: {at: number; v: Map<string, number>} | null = null
/** Each cluster's storage from DigitalOcean (by id, or by host for clusters added by hand). Kept ten minutes. */
export async function clusterStorage() {
  if (storageCache && Date.now() - storageCache.at < 600_000) return storageCache.v
  const clusters = await db.select({id: schema.dbClusters.id, host: schema.dbClusters.host, externalId: schema.dbClusters.externalId}).from(schema.dbClusters)
  const out = new Map<string, number>()
  for (const p of await db.select({id: schema.providers.id}).from(schema.providers).where(eq(schema.providers.kind, 'digitalocean'))) {
    try {
      const {token} = await providerToken(p.id)
      const dbs = (await digitalocean.databases(token)) as (Awaited<ReturnType<typeof digitalocean.databases>>[number] & {storage_size_mib?: number})[]
      for (const c of clusters) {
        const d = dbs.find((x) => x.id === c.externalId || x.connection.host === c.host || x.private_connection?.host === c.host)
        if (d?.storage_size_mib) out.set(c.id, d.storage_size_mib * 1024 * 1024)
      }
    } catch {
      // An account the token can't read databases for just gives no storage size.
    }
  }
  storageCache = {at: Date.now(), v: out}
  return out
}

async function sampleServers(at: Date) {
  for (const s of await db.select().from(schema.servers)) {
    const hb = s.heartbeat
    if (!hb || !s.lastSeenAt || at.getTime() - s.lastSeenAt.getTime() > FRESH_MS || !s.facts?.memTotalBytes) continue
    const disk = hb.disks.find((d) => d.mount === '/') ?? hb.disks[0]
    if (!disk) continue
    await db
      .insert(schema.serverSamples)
      .values({serverId: s.id, at, memUsedBytes: hb.memUsedBytes, memTotalBytes: s.facts.memTotalBytes, diskUsedBytes: disk.usedBytes, diskTotalBytes: disk.totalBytes})
      .onConflictDoNothing()
  }
}

async function sampleClients(at: Date) {
  for (const s of await db.select().from(schema.servers)) {
    if (!s.lastSeenAt || at.getTime() - s.lastSeenAt.getTime() > FRESH_MS || !s.inventory) continue
    try {
      const rows = await serverClients(s)
      const values = rows.map((r) => ({
        serverId: s.id,
        kind: r.kind,
        name: (r.kind === 'pm2' ? r.pm2Name : r.codename) ?? r.displayName,
        at,
        memoryBytes: r.memoryBytes,
        diskBytes: r.diskBytes,
        databaseBytes: r.databaseBytes,
      }))
      if (values.length) await db.insert(schema.clientSamples).values(values).onConflictDoNothing()
    } catch (e) {
      console.error(`couldn't record what ${s.name}'s clients use:`, (e as Error).message)
    }
  }
}

async function sampleClusters(at: Date) {
  for (const c of await db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters)) {
    const v = await readClusterStats(c.id)
    if ('error' in v) {
      console.error(`couldn't read ${c.name}'s size and connections:`, v.error)
      continue
    }
    await db.insert(schema.clusterSamples).values({clusterId: c.id, at, ...v}).onConflictDoNothing()
  }
}

let running = false
async function tick() {
  if (running) return
  running = true
  try {
    const at = new Date()
    await sampleServers(at)
    await sampleClients(at)
    await sampleClusters(at)
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400_000)
    await db.delete(schema.serverSamples).where(lt(schema.serverSamples.at, cutoff))
    await db.delete(schema.clusterSamples).where(lt(schema.clusterSamples.at, cutoff))
    await db.delete(schema.clientSamples).where(lt(schema.clientSamples.at, cutoff))
  } catch (e) {
    console.error('usage sample failed', e)
  } finally {
    running = false
  }
}

export function startMetrics() {
  setTimeout(() => void tick(), 15_000)
  setInterval(() => void tick(), EVERY_MS)
}

/** At most this many points per graph; longer ranges keep every nth sample. */
const MAX_POINTS = 300
const thin = <T>(rows: T[], max = MAX_POINTS) => {
  const step = Math.ceil(rows.length / max)
  return step <= 1 ? rows : rows.filter((_, i) => i % step === 0 || i === rows.length - 1)
}

export const serverHistory = async (serverId: string, since: Date) =>
  thin(
    await db
      .select({at: schema.serverSamples.at, memUsedBytes: schema.serverSamples.memUsedBytes, memTotalBytes: schema.serverSamples.memTotalBytes, diskUsedBytes: schema.serverSamples.diskUsedBytes, diskTotalBytes: schema.serverSamples.diskTotalBytes})
      .from(schema.serverSamples)
      .where(and(eq(schema.serverSamples.serverId, serverId), gte(schema.serverSamples.at, since)))
      .orderBy(schema.serverSamples.at),
  )

export const clusterHistory = async (clusterId: string, since: Date) =>
  thin(
    await db
      .select({at: schema.clusterSamples.at, databases: schema.clusterSamples.databases, sizeBytes: schema.clusterSamples.sizeBytes, connections: schema.clusterSamples.connections, maxConnections: schema.clusterSamples.maxConnections})
      .from(schema.clusterSamples)
      .where(and(eq(schema.clusterSamples.clusterId, clusterId), gte(schema.clusterSamples.at, since)))
      .orderBy(schema.clusterSamples.at),
  )

export type ClientPoint = {at: Date; memoryBytes: number | null; diskBytes: number | null; databaseBytes: number | null}

/** Every client's samples since a time, by `${serverId}|${kind}|${name}`, at most `max` points each. */
export async function clientHistories(since: Date, max = 150) {
  const rows = await db
    .select()
    .from(schema.clientSamples)
    .where(gte(schema.clientSamples.at, since))
    .orderBy(schema.clientSamples.at)
  const by = new Map<string, ClientPoint[]>()
  for (const r of rows) {
    const k = `${r.serverId}|${r.kind}|${r.name}`
    let list = by.get(k)
    if (!list) by.set(k, (list = []))
    list.push({at: r.at, memoryBytes: r.memoryBytes, diskBytes: r.diskBytes, databaseBytes: r.databaseBytes})
  }
  for (const [k, list] of by) by.set(k, thin(list, max))
  return by
}

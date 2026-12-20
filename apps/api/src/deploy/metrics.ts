// Usage: what each server uses now, and a light history of it for the graphs.
//
// Every 5 minutes (only while the dashboard runs) one row per server is taken from its latest heartbeat (no extra
// work on the server), and one per deployment on it from the agent's inventory and the database sizes (as the
// server's Deployments card shows them). Rows older than KEEP_DAYS are deleted, so the tables stay small: about 290
// rows per server a day.
import {and, eq, gte, lt} from 'drizzle-orm'
import {serverClients} from './usage.ts'
import {db, schema} from '../db/index.ts'

const EVERY_MS = 5 * 60_000
const KEEP_DAYS = 30
/** A heartbeat older than this is from a server that's gone quiet; it isn't recorded again. */
const FRESH_MS = 2 * 60_000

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

let running = false
async function tick() {
  if (running) return
  running = true
  try {
    const at = new Date()
    await sampleServers(at)
    await sampleClients(at)
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400_000)
    await db.delete(schema.serverSamples).where(lt(schema.serverSamples.at, cutoff))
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

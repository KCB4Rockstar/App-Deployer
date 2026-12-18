// Backend error history: what went wrong in the client backends, kept 30 days.
//
//  - Crashes and restarts, from the inventory every agent already sends each minute: a pm2 app's restart count going
//    up or its status turning "errored", a container restarting, stopping on its own or turning unhealthy. Changes
//    while the dashboard is running a task on that server (deploys, restarts, migrations) aren't counted.
//  - Errors the backend wrote to its error output (stack traces, database errors, syntax errors, crashes), read every
//    2 minutes with the agent's readErrorLogs command (agents from 0.8.0, so a server shows these once its agent
//    is updated).
//  - Slow queries: every minute, any query on a cluster that has been running longer than SLOW_RUNNING_MS. Where the
//    cluster has pg_stat_statements, also statements whose average time since the last minute was over SLOW_AVG_MS.
import {createHash, randomUUID} from 'node:crypto'
import {and, desc, eq, gte, lt, or, sql} from 'drizzle-orm'
import {z} from 'zod'
import {LogChunk, type Inventory} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {connect} from '../routers/clusters.ts'
import {discoverClients} from '../routers/dns.ts'
import {normalise, parseErrorLog} from './logparse.ts'

export const LOGS_AGENT_SINCE = '0.8.0'
const KEEP_DAYS = 30
const GROUP_MS = 3600_000
const LOGS_EVERY_MS = 2 * 60_000
const SLOW_RUNNING_MS = 5_000
const SLOW_AVG_MS = 1_000
/** Changes within this long of a dashboard task on the server are the task's doing. */
const TASK_GRACE_MS = 5 * 60_000
const SYSTEM_DBS = ['_dodb', 'defaultdb', 'postgres']
const PM2_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

type Kind = (typeof schema.backendEvents.$inferInsert)['kind']
type NewEvent = {
  kind: Kind
  source: 'pm2' | 'container' | 'database'
  sourceName: string
  serverId?: string | null
  clusterId?: string | null
  client?: string | null
  title: string
  detail?: string | null
  durationMs?: number | null
  at?: Date
  /** What makes two events the same problem; defaults to the kind and the title without its numbers and ids. */
  same?: string
}

/** Records an event, or adds to the same problem's row if it was last seen within the hour. */
export async function recordEvent(e: NewEvent) {
  const at = e.at ?? new Date()
  if (at.getTime() < Date.now() - KEEP_DAYS * 86400_000) return
  const be = schema.backendEvents
  const fingerprint = createHash('sha1')
    .update(`${e.source}|${e.serverId ?? e.clusterId ?? ''}|${e.sourceName}|${e.same ?? `${e.kind}:${normalise(e.title)}`}`)
    .digest('hex')
  const [hit] = await db
    .select({id: be.id})
    .from(be)
    .where(and(eq(be.fingerprint, fingerprint), gte(be.lastAt, new Date(at.getTime() - GROUP_MS))))
    .orderBy(desc(be.lastAt))
    .limit(1)
  if (hit) {
    await db
      .update(be)
      .set({
        count: sql`${be.count} + 1`,
        lastAt: sql`greatest(${be.lastAt}, ${at.toISOString()}::timestamptz)`,
        ...(e.detail ? {detail: e.detail} : {}),
        ...(e.durationMs ? {durationMs: sql`greatest(coalesce(${be.durationMs}, 0), ${e.durationMs})`} : {}),
      })
      .where(eq(be.id, hit.id))
    return
  }
  await db.insert(be).values({
    kind: e.kind,
    source: e.source,
    sourceName: e.sourceName,
    serverId: e.serverId ?? null,
    clusterId: e.clusterId ?? null,
    client: e.client ?? null,
    title: e.title.slice(0, 300),
    detail: e.detail ?? null,
    fingerprint,
    durationMs: e.durationMs ?? null,
    firstAt: at,
    lastAt: at,
  })
}

// ---- which client a pm2 app or database belongs to ---------------------------------------------------------------

let names: {at: number; pm2: Map<string, string>; dbs: Map<string, string>; codes: Set<string>} | null = null

async function clientNames() {
  if (names && Date.now() - names.at < 10 * 60_000) return names
  const pm2 = new Map<string, string>()
  try {
    const {result} = await discoverClients(false)
    for (const c of result?.clients ?? []) for (const h of c.hostnames) if (h.serverId && h.pm2) pm2.set(`${h.serverId}:${h.pm2.name}`, c.codename)
  } catch {
    // DNS unreadable: events are still kept, just without the client.
  }
  const dbs = new Map<string, string>()
  const rows = await db
    .select({clusterId: schema.deployments.dbClusterId, database: schema.deployments.databaseName, codename: schema.clients.codename})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
  for (const r of rows) if (r.clusterId && r.database) dbs.set(`${r.clusterId}:${r.database}`, r.codename)
  const codes = new Set((await db.select({c: schema.clients.codename}).from(schema.clients)).map((r) => r.c))
  names = {at: Date.now(), pm2, dbs, codes}
  return names
}

/** A database's client: its deployment's, or a client whose codename is the database name. */
function dbClient(n: Awaited<ReturnType<typeof clientNames>>, clusterId: string, database: string) {
  return n.dbs.get(`${clusterId}:${database}`) ?? (n.codes.has(database.replace(/_/g, '-')) ? database.replace(/_/g, '-') : null)
}

// ---- crashes and restarts from the inventory ---------------------------------------------------------------------

async function busy(serverId: string) {
  const t = schema.serverTasks
  const [row] = await db
    .select({id: t.id})
    .from(t)
    .where(and(eq(t.serverId, serverId), or(eq(t.status, 'running'), gte(t.createdAt, new Date(Date.now() - TASK_GRACE_MS)), gte(t.finishedAt, new Date(Date.now() - TASK_GRACE_MS)))))
    .limit(1)
  return !!row
}

/** Compares a server's new inventory with the one before it. Called by the agent hub as each inventory arrives. */
export async function observeInventory(serverId: string, prev: Omit<Inventory, 'type'> | null, next: Omit<Inventory, 'type'>) {
  if (!prev) return
  const changes: NewEvent[] = []
  for (const p of next.pm2) {
    const old = prev.pm2.find((o) => o.name === p.name && o.pmId === p.pmId && o.user === p.user)
    if (!old) continue
    const base = {source: 'pm2' as const, sourceName: p.name, serverId}
    if (p.status === 'errored' && old.status !== 'errored')
      changes.push({...base, kind: 'crash', title: 'Crashed and stopped (pm2 gave up restarting it)', detail: `pm2 status is now "errored" after ${p.restarts} restarts.`})
    else if (p.restarts > old.restarts) {
      const n = p.restarts - old.restarts
      changes.push({
        ...base,
        kind: 'restart',
        title: 'Restarted',
        detail: `pm2 restarted it ${n === 1 ? 'once' : `${n} times`} in the last minute (${p.restarts} restarts in all). pm2 restarts an app when it crashes, goes over its memory limit, or someone runs pm2 restart.`,
      })
    } else if (p.status === 'stopped' && old.status === 'online')
      changes.push({...base, kind: 'crash', title: 'Stopped', detail: 'pm2 reports it stopped. Either it was stopped by hand or it exited and pm2 did not restart it.'})
  }
  for (const c of next.deployments ?? []) {
    if (c.state === 'files') continue
    const old = prev.deployments?.find((o) => o.container === c.container)
    if (!old) continue
    const base = {source: 'container' as const, sourceName: c.container, serverId, client: c.code}
    if (c.live && old.state === 'running' && c.state !== 'running')
      changes.push({...base, kind: 'crash', title: `Stopped on its own (${c.state})`, detail: `The live ${c.component} container went from running to ${c.state}.`})
    else if (c.state === 'running' && old.startedAt && c.startedAt && c.startedAt !== old.startedAt)
      changes.push({...base, kind: 'restart', title: 'Restarted', detail: `Docker restarted the ${c.component} container (started again at ${c.startedAt}). Docker restarts it when the process exits.`})
    if (c.health === 'unhealthy' && old.health !== 'unhealthy')
      changes.push({...base, kind: 'unhealthy', title: 'Turned unhealthy', detail: `The ${c.component} container's health check (/healthz) started failing.`})
  }
  if (!changes.length || (await busy(serverId))) return
  const n = await clientNames()
  for (const e of changes) await recordEvent({...e, client: e.client ?? n.pm2.get(`${serverId}:${e.sourceName}`) ?? null})
  // The crash's stack trace is in the log now; read it rather than wait for the next round.
  void collectServerLogs(serverId)
}

// ---- errors from the backends' error output ----------------------------------------------------------------------

const collecting = new Set<string>()

/** Reads new lines from every client backend's error output on one server and records the errors in them. */
export async function collectServerLogs(serverId: string) {
  if (collecting.has(serverId) || !isConnected(serverId)) return
  collecting.add(serverId)
  try {
    const [s] = await db.select({agentVersion: schema.servers.agentVersion, inventory: schema.servers.inventory}).from(schema.servers).where(eq(schema.servers.id, serverId))
    if (!s?.inventory || compareVersions(s.agentVersion ?? '0', LOGS_AGENT_SINCE) < 0) return
    const codeOf = new Map<string, string>()
    const sources: {kind: 'pm2' | 'container'; name: string; cursor: string}[] = []
    for (const p of s.inventory.pm2) if (PM2_NAME.test(p.name) && !p.name.startsWith('pm2-')) sources.push({kind: 'pm2', name: p.name, cursor: ''})
    for (const c of s.inventory.deployments ?? [])
      if (c.state !== 'files' && (c.live || c.state === 'running')) {
        sources.push({kind: 'container', name: c.container, cursor: ''})
        codeOf.set(c.container, c.code)
      }
    if (!sources.length) return
    const lc = schema.logCursors
    const cursors = new Map((await db.select().from(lc).where(eq(lc.serverId, serverId))).map((r) => [r.key, r.cursor]))
    for (const src of sources) src.cursor = cursors.get(`${src.kind}:${src.name}`) ?? ''
    const r = await runCommand(serverId, randomUUID(), 'readErrorLogs', {readErrorLogs: {sources: sources.slice(0, 100)}}, 60_000)
    if (!r.ok || !r.data?.logs) return
    const chunks = z.array(LogChunk).parse(JSON.parse(r.data.logs))
    const n = await clientNames()
    for (const ch of chunks) {
      if (ch.error) continue
      const key = `${ch.kind}:${ch.name}`
      const first = !cursors.has(key)
      const client = ch.kind === 'container' ? (codeOf.get(ch.name) ?? null) : (n.pm2.get(`${serverId}:${ch.name}`) ?? null)
      for (const e of parseErrorLog(ch.text, ch.kind === 'container' ? 'docker' : 'pm2')) {
        await recordEvent({
          kind: e.kind,
          source: ch.kind,
          sourceName: ch.name,
          serverId,
          client,
          title: e.title,
          detail: first && !e.at ? `Read from the log when collection started; the log doesn't say when it happened.\n\n${e.detail}` : e.detail,
          at: e.at ?? undefined,
          same: e.fingerprint,
        })
      }
      await db
        .insert(lc)
        .values({serverId, key, cursor: ch.cursor})
        .onConflictDoUpdate({target: [lc.serverId, lc.key], set: {cursor: ch.cursor, updatedAt: new Date()}})
    }
  } catch (e) {
    console.error('reading backend error logs failed', e)
  } finally {
    collecting.delete(serverId)
  }
}

async function collectAllLogs() {
  const servers = await db.select({id: schema.servers.id, v: schema.servers.agentVersion}).from(schema.servers)
  for (const s of servers) if (compareVersions(s.v ?? '0', LOGS_AGENT_SINCE) >= 0) await collectServerLogs(s.id)
}

// ---- slow queries ------------------------------------------------------------------------------------------------

/** What each cluster allows: whether query text is visible and whether pg_stat_statements is there. */
export const clusterQueryAccess = new Map<string, {statements: boolean; hiddenText: boolean; error: string | null; at: Date}>()
/** Running queries already recorded, so one long query is one event that grows, not one a minute. */
const seenRunning = new Map<string, {at: number}>()
/** pg_stat_statements totals at the last look, per cluster. */
const statements = new Map<string, Map<string, {calls: number; total: number}>>()

async function checkCluster(clusterId: string) {
  let client
  try {
    client = await connect(clusterId)
    const n = await clientNames()
    const {rows} = await client.query<{pid: number; datname: string; started: Date; ms: number; query: string; wait: string | null}>(
      `select pid, datname, query_start as started, (extract(epoch from now() - query_start) * 1000)::int as ms,
              left(query, 4000) as query, wait_event_type as wait
         from pg_stat_activity
        where state = 'active' and backend_type = 'client backend' and pid <> pg_backend_pid()
          and datname <> all($1) and query_start < now() - make_interval(secs => $2::float / 1000)`,
      [SYSTEM_DBS, SLOW_RUNNING_MS],
    )
    let hiddenText = false
    for (const r of rows) {
      const hidden = r.query === '<insufficient privilege>'
      hiddenText ||= hidden
      const key = `${clusterId}:${r.pid}:${new Date(r.started).toISOString()}`
      const seen = seenRunning.has(key)
      seenRunning.set(key, {at: Date.now()})
      const e = {
        kind: 'slow_query' as const,
        source: 'database' as const,
        sourceName: r.datname,
        clusterId,
        client: dbClient(n, clusterId, r.datname),
        title: hidden ? 'A query ran long (its text is hidden from the dashboard\'s database user)' : r.query.replace(/\s+/g, ' ').trim().slice(0, 300),
        detail: `${hidden ? '' : `${r.query}\n\n`}Still running after ${(r.ms / 1000).toFixed(1)} s${r.wait ? `, waiting on ${r.wait}` : ''}.`,
        durationMs: r.ms,
        at: new Date(r.started),
        same: `running:${hidden ? r.pid : normalise(r.query)}`,
      }
      if (!seen) await recordEvent(e)
      else {
        // Same query still running: only its duration grows.
        const be = schema.backendEvents
        await db
          .update(be)
          .set({durationMs: sql`greatest(coalesce(${be.durationMs}, 0), ${r.ms})`, detail: e.detail})
          .where(and(eq(be.clusterId, clusterId), eq(be.kind, 'slow_query'), eq(be.sourceName, r.datname), gte(be.lastAt, new Date(Date.now() - GROUP_MS)), eq(be.title, e.title)))
      }
    }
    for (const [k, v] of seenRunning) if (Date.now() - v.at > 10 * 60_000) seenRunning.delete(k)

    const ext = await client.query(`select 1 from pg_extension where extname = 'pg_stat_statements'`)
    const hasStatements = ext.rowCount === 1
    if (hasStatements) {
      const st = await client.query<{id: string; datname: string; calls: string; total: number; query: string}>(
        `select s.queryid::text || ':' || s.dbid as id, d.datname, s.calls::text, s.total_exec_time as total, left(s.query, 4000) as query
           from pg_stat_statements s join pg_database d on d.oid = s.dbid
          where d.datname <> all($1)`,
        [SYSTEM_DBS],
      )
      const before = statements.get(clusterId)
      const now = new Map<string, {calls: number; total: number}>()
      for (const r of st.rows) {
        const cur = {calls: Number(r.calls), total: r.total}
        now.set(r.id, cur)
        const old = before?.get(r.id)
        if (!old || cur.calls <= old.calls) continue
        const calls = cur.calls - old.calls
        const avg = (cur.total - old.total) / calls
        if (avg < SLOW_AVG_MS) continue
        await recordEvent({
          kind: 'slow_query',
          source: 'database',
          sourceName: r.datname,
          clusterId,
          client: dbClient(n, clusterId, r.datname),
          title: r.query.replace(/\s+/g, ' ').trim().slice(0, 300),
          detail: `${r.query}\n\nRan ${calls === 1 ? 'once' : `${calls} times`} in the last minute, ${(avg / 1000).toFixed(1)} s on average.`,
          durationMs: Math.round(avg),
          same: `statement:${r.id}`,
        })
      }
      statements.set(clusterId, now)
    }
    clusterQueryAccess.set(clusterId, {statements: hasStatements, hiddenText, error: null, at: new Date()})
  } catch (e) {
    clusterQueryAccess.set(clusterId, {statements: false, hiddenText: false, error: (e as Error).message, at: new Date()})
  } finally {
    await client?.end().catch(() => {})
  }
}

export async function checkAllClusters() {
  for (const c of await db.select({id: schema.dbClusters.id}).from(schema.dbClusters)) await checkCluster(c.id)
}

// ---- schedule ----------------------------------------------------------------------------------------------------

function every(ms: number, firstAfter: number, fn: () => Promise<unknown>) {
  let running = false
  const go = async () => {
    if (running) return
    running = true
    try {
      await fn()
    } catch (e) {
      console.error('backend events', e)
    } finally {
      running = false
    }
  }
  setTimeout(() => {
    void go()
    setInterval(() => void go(), ms).unref()
  }, firstAfter).unref()
}

export function startBackendEvents() {
  every(60_000, 20_000, checkAllClusters)
  every(LOGS_EVERY_MS, 30_000, collectAllLogs)
  every(3600_000, 60_000, () => db.delete(schema.backendEvents).where(lt(schema.backendEvents.lastAt, new Date(Date.now() - KEEP_DAYS * 86400_000))))
}

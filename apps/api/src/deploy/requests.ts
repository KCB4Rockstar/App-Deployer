// Request analytics: every 2 minutes, each server's agent (0.9.0+) counts what its access logs gained since the last
// read (Caddy on dashboard servers, nginx on the old pm2 ones) and its network byte counters. Stored in 5-minute
// buckets per hostname, kept 30 days. Only counts are stored, never log lines.
import {randomUUID} from 'node:crypto'
import {and, eq, gte, inArray, like, lt, sql} from 'drizzle-orm'
import {parseManagedHostname, RequestStats} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'

export const REQUESTS_AGENT_SINCE = '0.9.0'
const EVERY_MS = 2 * 60_000
const BUCKET_MS = 5 * 60_000
const KEEP_DAYS = 30

/** What each server's last read found: its logs and whether they say which site a request was for. */
export const requestSources = new Map<string, {at: Date; error: string | null; sources: RequestStats['sources']}>()

const bucketOf = (ms: number) => new Date(Math.floor(ms / BUCKET_MS) * BUCKET_MS)

async function collect(serverId: string) {
  const cursorRows = await db
    .select()
    .from(schema.logCursors)
    .where(and(eq(schema.logCursors.serverId, serverId), like(schema.logCursors.key, 'access:%')))
  const cursors = Object.fromEntries(cursorRows.map((r) => [r.key.slice('access:'.length), r.cursor]))
  const r = await runCommand(serverId, randomUUID(), 'readRequestStats', {readRequestStats: {cursors}}, 60_000)
  if (!r.ok || !r.data?.stats) {
    requestSources.set(serverId, {at: new Date(), error: r.error ?? 'No answer from the agent', sources: requestSources.get(serverId)?.sources ?? []})
    return
  }
  const stats = RequestStats.parse(JSON.parse(r.data.stats))
  requestSources.set(serverId, {at: new Date(), error: null, sources: stats.sources})

  // Minutes into 5-minute buckets per host; the busiest minute is kept as the peak.
  const groups = new Map<string, {host: string; bucket: Date; requests: number; s3: number; s4: number; s5: number; bytes: number; timed: number; msSum: number; msMax: number; minutes: Map<number, number>}>()
  for (const b of stats.buckets) {
    const bucket = bucketOf(b.minute * 1000)
    const key = `${b.host}|${bucket.getTime()}`
    let g = groups.get(key)
    if (!g) {
      g = {host: b.host, bucket, requests: 0, s3: 0, s4: 0, s5: 0, bytes: 0, timed: 0, msSum: 0, msMax: 0, minutes: new Map()}
      groups.set(key, g)
    }
    g.requests += b.n
    g.s3 += b.s3
    g.s4 += b.s4
    g.s5 += b.s5
    g.bytes += b.bytes
    g.timed += b.timed
    g.msSum += b.msSum
    g.msMax = Math.max(g.msMax, b.msMax)
    g.minutes.set(b.minute, (g.minutes.get(b.minute) ?? 0) + b.n)
  }
  const rs = schema.requestSamples
  for (const g of groups.values()) {
    if (g.bucket.getTime() < Date.now() - KEEP_DAYS * 86400_000) continue
    const peak = Math.max(...g.minutes.values())
    const {minutes: _m, ...row} = g
    await db
      .insert(rs)
      .values({serverId, ...row, peakMinute: peak})
      .onConflictDoUpdate({
        target: [rs.serverId, rs.host, rs.bucket],
        set: {
          requests: sql`${rs.requests} + ${g.requests}`,
          s3: sql`${rs.s3} + ${g.s3}`,
          s4: sql`${rs.s4} + ${g.s4}`,
          s5: sql`${rs.s5} + ${g.s5}`,
          bytes: sql`${rs.bytes} + ${g.bytes}`,
          timed: sql`${rs.timed} + ${g.timed}`,
          msSum: sql`${rs.msSum} + ${g.msSum}`,
          msMax: sql`greatest(${rs.msMax}, ${g.msMax})`,
          peakMinute: sql`greatest(${rs.peakMinute}, ${peak})`,
        },
      })
  }

  // Network counters: the difference since the last read goes into the current bucket. A smaller number means the
  // server restarted (counters start again), so that read only sets the new starting point.
  const [prev] = await db.select().from(schema.logCursors).where(and(eq(schema.logCursors.serverId, serverId), eq(schema.logCursors.key, 'net')))
  if (prev) {
    const [rx, tx] = prev.cursor.split(':').map(Number) as [number, number]
    const dRx = stats.netRx - rx
    const dTx = stats.netTx - tx
    if (dRx >= 0 && dTx >= 0 && Date.now() - prev.updatedAt.getTime() < 15 * 60_000) {
      const st = schema.serverTraffic
      await db
        .insert(st)
        .values({serverId, bucket: bucketOf(Date.now()), rxBytes: dRx, txBytes: dTx})
        .onConflictDoUpdate({target: [st.serverId, st.bucket], set: {rxBytes: sql`${st.rxBytes} + ${dRx}`, txBytes: sql`${st.txBytes} + ${dTx}`}})
    }
  }
  const save = [...Object.entries(stats.cursors).map(([path, cursor]) => ({key: `access:${path}`, cursor})), {key: 'net', cursor: `${stats.netRx}:${stats.netTx}`}]
  for (const c of save)
    await db
      .insert(schema.logCursors)
      .values({serverId, key: c.key, cursor: c.cursor, updatedAt: new Date()})
      .onConflictDoUpdate({target: [schema.logCursors.serverId, schema.logCursors.key], set: {cursor: c.cursor, updatedAt: new Date()}})
}

let running = false
async function tick() {
  if (running) return
  running = true
  try {
    const servers = await db.select({id: schema.servers.id, agentVersion: schema.servers.agentVersion}).from(schema.servers)
    await Promise.all(
      servers
        .filter((s) => isConnected(s.id) && compareVersions(s.agentVersion ?? '0', REQUESTS_AGENT_SINCE) >= 0)
        .map((s) => collect(s.id).catch((e) => console.error('request stats failed', s.id, e))),
    )
  } finally {
    running = false
  }
}

export function startRequestStats() {
  setTimeout(() => void tick(), 20_000)
  setInterval(() => void tick(), EVERY_MS)
  setInterval(
    () => {
      const cutoff = new Date(Date.now() - KEEP_DAYS * 86400_000)
      void db.delete(schema.requestSamples).where(lt(schema.requestSamples.bucket, cutoff)).catch(() => {})
      void db.delete(schema.serverTraffic).where(lt(schema.serverTraffic.bucket, cutoff)).catch(() => {})
    },
    3600_000,
  )
}

// ---- the report the Analytics page shows

/** hostname -> the client (and component) it belongs to: dashboard deployments, the old nginx sites, own domains. */
async function hostOwners() {
  const owners = new Map<string, {codename: string; component: string | null}>()
  const [{discoverClients}, zone] = await Promise.all([
    import('../routers/dns.ts'),
    db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base')).then((r) => r[0]),
  ])
  const discovery = await discoverClients(false).catch(() => null)
  for (const c of discovery?.result?.clients ?? [])
    for (const h of c.hostnames) owners.set(h.hostname.toLowerCase(), {codename: c.codename, component: h.componentKey})
  const aliases = await db
    .select({hostname: schema.domainAliases.hostname, codename: schema.clients.codename, component: schema.components.key})
    .from(schema.domainAliases)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.domainAliases.deploymentId))
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .innerJoin(schema.components, eq(schema.components.id, schema.domainAliases.componentId))
  for (const a of aliases) owners.set(a.hostname.toLowerCase(), {codename: a.codename, component: a.component})
  // Local servers: <name>.<tunnel domain> and <name>api.<tunnel domain> belong to the tunnel's client.
  const {tunnelSettings, tunnelHosts} = await import('./tunnels.ts')
  const tunnelDomain = (await tunnelSettings()).domain
  const tunnelRows = await db
    .select({name: schema.tunnels.name, codename: schema.clients.codename})
    .from(schema.tunnels)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.tunnels.clientId))
  for (const t of tunnelDomain ? tunnelRows : []) {
    const h = tunnelHosts(t.name, tunnelDomain)
    owners.set(h.front, {codename: t.codename, component: null})
    owners.set(h.api, {codename: t.codename, component: null})
  }
  return (host: string) => {
    const h = host.toLowerCase()
    const known = owners.get(h)
    if (known) return known
    const parsed = zone ? parseManagedHostname(h, zone.domain) : null
    return parsed ? {codename: parsed.codename, component: null} : null
  }
}

/** The clients whose database is on a cluster: dashboard deployments, and old pm2 clients by database name. */
const clusterCache = new Map<string, {at: number; codes: Set<string>}>()
async function clusterClients(clusterId: string) {
  const hit = clusterCache.get(clusterId)
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.codes
  const codes = new Set(
    (
      await db
        .select({codename: schema.clients.codename})
        .from(schema.deployments)
        .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
        .where(eq(schema.deployments.dbClusterId, clusterId))
    ).map((r) => r.codename),
  )
  const [{discoverClients}, {connect}] = await Promise.all([import('../routers/dns.ts'), import('../routers/clusters.ts')])
  const known = new Set(((await discoverClients(false).catch(() => null))?.result?.clients ?? []).map((c) => c.codename))
  let client
  try {
    client = await connect(clusterId)
    const r = await client.query<{name: string}>(`select datname as name from pg_database where not datistemplate`)
    // Old databases are usually named after the client, often with "db" on the end (athdb).
    for (const d of r.rows) {
      const code = [d.name, d.name.replace(/_?db$/i, '')].map((n) => n.toLowerCase().replace(/_/g, '-')).find((n) => known.has(n))
      if (code) codes.add(code)
    }
  } catch {
    // Unreachable cluster: only the dashboard's own deployments are counted.
  } finally {
    await client?.end().catch(() => {})
  }
  clusterCache.set(clusterId, {at: Date.now(), codes})
  return codes
}

const median = (xs: number[]) => {
  const s = xs.filter((x) => x > 0).sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : 0
}

export async function requestReport(input: {hours: number; client?: string; serverId?: string; clusterId?: string; serverKind?: 'droplet' | 'local'}) {
  const from = new Date(Date.now() - input.hours * 3600_000)
  const step = input.hours <= 24 ? 300 : 3600
  const rs = schema.requestSamples
  const slot = sql<Date>`to_timestamp(floor(extract(epoch from ${rs.bucket}) / ${sql.raw(String(step))}) * ${sql.raw(String(step))})`
  const [owner, rows, servers] = await Promise.all([
    hostOwners(),
    db
      .select({
        serverId: rs.serverId,
        host: rs.host,
        at: slot.mapWith((v: string | Date) => new Date(v)),
        requests: sql<number>`sum(${rs.requests})::float8`,
        s4: sql<number>`sum(${rs.s4})::float8`,
        s5: sql<number>`sum(${rs.s5})::float8`,
        bytes: sql<number>`sum(${rs.bytes})::float8`,
        timed: sql<number>`sum(${rs.timed})::float8`,
        msSum: sql<number>`sum(${rs.msSum})::float8`,
        msMax: sql<number>`max(${rs.msMax})::float8`,
        peak: sql<number>`max(${rs.peakMinute})::float8`,
      })
      .from(rs)
      .where(
          and(
            gte(rs.bucket, from),
            input.serverId ? eq(rs.serverId, input.serverId) : undefined,
            // Only cloud servers or only local ones (Analytics shows each group's total).
            input.serverKind ? inArray(rs.serverId, db.select({id: schema.servers.id}).from(schema.servers).where(eq(schema.servers.kind, input.serverKind))) : undefined,
          ),
        )
      .groupBy(rs.serverId, rs.host, slot),
    db.select({id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind, agentVersion: schema.servers.agentVersion}).from(schema.servers).orderBy(schema.servers.name),
  ])

  type Row = (typeof rows)[number] & {codename: string | null; component: string | null}
  const tagged: Row[] = rows.map((r) => ({...r, ...(owner(r.host) ?? {codename: null, component: null})}))
  const only = input.client ? new Set([input.client]) : input.clusterId ? await clusterClients(input.clusterId) : null
  const picked = only ? tagged.filter((r) => r.codename && only.has(r.codename)) : tagged

  // The time series: every slot in the range, zero where nothing was logged.
  const slots = new Map<number, {at: Date; requests: number; s4: number; s5: number; timed: number; msSum: number; peak: number}>()
  const first = Math.ceil(from.getTime() / 1000 / step) * step
  for (let t = first; t * 1000 <= Date.now(); t += step) slots.set(t, {at: new Date(t * 1000), requests: 0, s4: 0, s5: 0, timed: 0, msSum: 0, peak: 0})
  for (const r of picked) {
    const s = slots.get(Math.floor(r.at.getTime() / 1000))
    if (!s) continue
    s.requests += r.requests
    s.s4 += r.s4
    s.s5 += r.s5
    s.timed += r.timed
    s.msSum += r.msSum
    s.peak = Math.max(s.peak, r.peak)
  }
  // Slots before anything was recorded (agents not yet on 0.9.0, or the range is longer than the history) are left out.
  const filled = [...slots.values()]
  const firstData = filled.findIndex((s) => s.requests > 0)
  const series = (firstData < 0 ? [] : filled.slice(firstData)).map((s) => ({
    at: s.at,
    requests: s.requests,
    perMinute: s.requests / (step / 60),
    errors4: s.s4,
    errors5: s.s5,
    avgMs: s.timed ? s.msSum / s.timed : null,
  }))
  // Spikes: a slot with more than 3x the usual (median) requests, ignoring near-silent ranges.
  const usual = median(series.map((s) => s.requests))
  const spikeAt = Math.max(usual * 3, step === 300 ? 50 : 300)
  const spikes = series.filter((s) => s.requests >= spikeAt).map((s) => ({at: s.at, requests: s.requests, times: usual ? s.requests / usual : null}))

  // Who: one row per client (or per hostname when looking at one client).
  const byKey = new Map<string, {key: string; codename: string | null; host: string | null; servers: Set<string>; requests: number; s4: number; s5: number; bytes: number; timed: number; msSum: number; msMax: number; peak: number; recent: number}>()
  const recentFrom = Date.now() - 3600_000
  for (const r of picked) {
    const key = input.client ? r.host : (r.codename ?? r.host)
    let g = byKey.get(key)
    if (!g) {
      g = {key, codename: r.codename, host: input.client || !r.codename ? r.host : null, servers: new Set(), requests: 0, s4: 0, s5: 0, bytes: 0, timed: 0, msSum: 0, msMax: 0, peak: 0, recent: 0}
      byKey.set(key, g)
    }
    g.servers.add(r.serverId)
    g.requests += r.requests
    g.s4 += r.s4
    g.s5 += r.s5
    g.bytes += r.bytes
    g.timed += r.timed
    g.msSum += r.msSum
    g.msMax = Math.max(g.msMax, r.msMax)
    g.peak = Math.max(g.peak, r.peak)
    if (r.at.getTime() >= recentFrom) g.recent += r.requests
  }
  const serverName = new Map(servers.map((s) => [s.id, s.name]))
  const total = picked.reduce((n, r) => n + r.requests, 0)
  const top = [...byKey.values()]
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 100)
    .map((g) => ({
      key: g.key,
      codename: g.codename,
      host: g.host,
      servers: [...g.servers].map((id) => serverName.get(id) ?? id),
      requests: g.requests,
      share: total ? g.requests / total : 0,
      errors4: g.s4,
      errors5: g.s5,
      bytes: g.bytes,
      avgMs: g.timed ? g.msSum / g.timed : null,
      maxMs: g.timed ? g.msMax : null,
      peakPerMinute: g.peak,
      perMinute: g.requests / (input.hours * 60),
      lastHourPerMinute: g.recent / 60,
    }))

  // Network bytes in and out of the server(s); only when not narrowed to a client (it's the whole server's traffic).
  const st = schema.serverTraffic
  const tslot = sql<Date>`to_timestamp(floor(extract(epoch from ${st.bucket}) / ${sql.raw(String(step))}) * ${sql.raw(String(step))})`
  const trafficRows = only
    ? []
    : await db
        .select({at: tslot.mapWith((v: string | Date) => new Date(v)), rx: sql<number>`sum(${st.rxBytes})::float8`, tx: sql<number>`sum(${st.txBytes})::float8`})
        .from(st)
        .where(
          and(
            gte(st.bucket, from),
            input.serverId ? eq(st.serverId, input.serverId) : undefined,
            input.serverKind ? inArray(st.serverId, db.select({id: schema.servers.id}).from(schema.servers).where(eq(schema.servers.kind, input.serverKind))) : undefined,
          ),
        )
        .groupBy(tslot)
  const tmap = new Map(trafficRows.map((r) => [r.at.getTime(), r]))
  const traffic = only ? [] : series.map((s) => ({at: s.at, inBytes: tmap.get(s.at.getTime())?.rx ?? 0, outBytes: tmap.get(s.at.getTime())?.tx ?? 0}))

  const coverage = servers
    .filter((s) => (!input.serverId || s.id === input.serverId) && (!input.serverKind || s.kind === input.serverKind))
    .map((s) => {
      const read = requestSources.get(s.id)
      const tooOld = compareVersions(s.agentVersion ?? '0', REQUESTS_AGENT_SINCE) < 0
      return {
        serverId: s.id,
        name: s.name,
        agentVersion: s.agentVersion,
        note: tooOld
          ? `Needs agent ${REQUESTS_AGENT_SINCE} or later (on ${s.agentVersion ?? 'an unknown version'})`
          : !read
            ? 'Not read yet since the dashboard started'
            : read.error,
        lastRead: read?.at ?? null,
        sources: read?.sources ?? [],
      }
    })

  return {stepSeconds: step, total, usual, spikeAt, series, spikes, top, traffic, coverage, unmatched: tagged.filter((r) => !r.codename).length > 0}
}

import {z} from 'zod'
import {and, desc, eq, gte, ilike, inArray, isNotNull, lt, or, sql} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {clusterQueryAccess, LOGS_AGENT_SINCE} from '../deploy/backendEvents.ts'

const KINDS = ['crash', 'restart', 'unhealthy', 'error', 'syntax', 'db_error', 'unhandled', 'slow_query'] as const

export const errorsRouter = router({
  /** Backend errors, crashes and slow queries, newest first, 100 at a time. */
  list: protectedProcedure
    .input(
      z.object({
        kinds: z.array(z.enum(KINDS)).default([]),
        range: z.enum(['24h', '7d', '30d']).default('7d'),
        search: z.string().trim().max(100).default(''),
        client: z.string().max(64).optional(),
        serverId: z.string().uuid().optional(),
        clusterId: z.string().uuid().optional(),
        before: z.string().datetime().optional(),
      }),
    )
    .query(async ({input}) => {
      const e = schema.backendEvents
      const hours = {'24h': 24, '7d': 168, '30d': 720}[input.range]
      // The search text is matched literally: % and _ in it aren't wildcards.
      const like = input.search ? `%${input.search.replace(/[\\%_]/g, (c) => '\\' + c)}%` : null
      const base = [
        gte(e.lastAt, new Date(Date.now() - hours * 3600_000)),
        input.client ? eq(e.client, input.client) : undefined,
        input.serverId ? eq(e.serverId, input.serverId) : undefined,
        input.clusterId ? eq(e.clusterId, input.clusterId) : undefined,
        like ? or(ilike(e.title, like), ilike(e.detail, like), ilike(e.sourceName, like)) : undefined,
      ]
      const counts = await db
        .select({kind: e.kind, rows: sql<number>`count(*)::int`, times: sql<number>`sum(${e.count})::int`})
        .from(e)
        .where(and(...base))
        .groupBy(e.kind)
      const PAGE = 100
      const rows = await db
        .select({
          id: e.id,
          kind: e.kind,
          source: e.source,
          sourceName: e.sourceName,
          client: e.client,
          title: e.title,
          detail: e.detail,
          count: e.count,
          durationMs: e.durationMs,
          firstAt: e.firstAt,
          lastAt: e.lastAt,
          serverId: e.serverId,
          serverName: schema.servers.name,
          clusterId: e.clusterId,
          clusterName: schema.dbClusters.name,
        })
        .from(e)
        .leftJoin(schema.servers, eq(schema.servers.id, e.serverId))
        .leftJoin(schema.dbClusters, eq(schema.dbClusters.id, e.clusterId))
        .where(and(...base, input.kinds.length ? inArray(e.kind, input.kinds) : undefined, input.before ? lt(e.lastAt, new Date(input.before)) : undefined))
        .orderBy(desc(e.lastAt))
        .limit(PAGE + 1)
      return {
        items: rows.slice(0, PAGE),
        hasMore: rows.length > PAGE,
        counts: Object.fromEntries(KINDS.map((k) => [k, counts.find((c) => c.kind === k)?.times ?? 0])) as Record<(typeof KINDS)[number], number>,
      }
    }),

  /** How many problems each client had in the last 7 days, for the Clients list. */
  byClient: protectedProcedure.query(async () => {
    const e = schema.backendEvents
    const rows = await db
      .select({client: e.client, times: sql<number>`sum(${e.count})::int`, crashes: sql<number>`coalesce(sum(${e.count}) filter (where ${e.kind} in ('crash', 'syntax')), 0)::int`})
      .from(e)
      .where(and(isNotNull(e.client), gte(e.lastAt, new Date(Date.now() - 7 * 86400_000))))
      .groupBy(e.client)
    return Object.fromEntries(rows.map((r) => [r.client!, {times: r.times, crashes: r.crashes}])) as Record<string, {times: number; crashes: number}>
  }),

  /** Where the history comes from, and what's missing: servers whose agent can't read logs yet, clusters without pg_stat_statements. */
  coverage: protectedProcedure.query(async () => {
    const servers = await db.select({id: schema.servers.id, name: schema.servers.name, agentVersion: schema.servers.agentVersion, inventory: schema.servers.inventory}).from(schema.servers).orderBy(schema.servers.name)
    const clusters = await db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters).orderBy(schema.dbClusters.name)
    const clients = await db.selectDistinct({client: schema.backendEvents.client}).from(schema.backendEvents).where(isNotNull(schema.backendEvents.client))
    return {
      logsSince: LOGS_AGENT_SINCE,
      servers: servers.map((s) => ({
        id: s.id,
        name: s.name,
        agentVersion: s.agentVersion,
        readsLogs: compareVersions(s.agentVersion ?? '0', LOGS_AGENT_SINCE) >= 0,
        pm2Apps: s.inventory?.pm2.filter((p) => !p.name.startsWith('pm2-')).length ?? 0,
        containers: s.inventory?.deployments?.filter((d) => d.state !== 'files' && d.live).length ?? 0,
      })),
      clusters: clusters.map((c) => ({id: c.id, name: c.name, ...(clusterQueryAccess.get(c.id) ?? {statements: false, hiddenText: false, error: null, at: null})})),
      clients: clients.map((c) => c.client!).sort(),
    }
  }),
})

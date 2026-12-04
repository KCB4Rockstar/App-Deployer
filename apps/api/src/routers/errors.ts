import {z} from 'zod'
import {and, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, or, sql} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {audit} from '../audit.ts'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {clusterQueryAccess, LOGS_AGENT_SINCE} from '../deploy/backendEvents.ts'

const KINDS = ['crash', 'restart', 'unhealthy', 'error', 'syntax', 'db_error', 'unhandled', 'slow_query'] as const
const e = schema.backendEvents
const m = schema.errorMarks

/**
 * Which events show for a status. Open: not marked, or resolved but it happened again after that. Resolved: marked
 * resolved and not seen since. Muted: muted, whenever it happened.
 */
export function statusFilter(status: 'open' | 'resolved' | 'muted' | 'all') {
  if (status === 'open') return or(isNull(m.state), and(eq(m.state, 'resolved'), gt(e.lastAt, m.at)))
  if (status === 'resolved') return and(eq(m.state, 'resolved'), lte(e.lastAt, m.at))
  if (status === 'muted') return eq(m.state, 'muted')
  return undefined
}

/** A new kind of error within this long after a deploy is pointed out as new since that version. */
const NEW_AFTER_DEPLOY_MS = 7 * 86400_000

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
        status: z.enum(['open', 'resolved', 'muted', 'all']).default('open'),
      }),
    )
    .query(async ({input}) => {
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
        .leftJoin(m, eq(m.fingerprint, e.fingerprint))
        .where(and(...base, statusFilter(input.status)))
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
          fingerprint: e.fingerprint,
          /** When this problem was first seen at all (it may be older than this row). */
          firstSeen: sql<string>`(select min(x.first_at) from ${e} x where x.fingerprint = ${e.fingerprint})`,
          mark: m.state,
          markedAt: m.at,
          markedBy: m.by,
          markNote: m.note,
          serverId: e.serverId,
          serverName: schema.servers.name,
          clusterId: e.clusterId,
          clusterName: schema.dbClusters.name,
        })
        .from(e)
        .leftJoin(schema.servers, eq(schema.servers.id, e.serverId))
        .leftJoin(schema.dbClusters, eq(schema.dbClusters.id, e.clusterId))
        .leftJoin(m, eq(m.fingerprint, e.fingerprint))
        .where(and(...base, statusFilter(input.status), input.kinds.length ? inArray(e.kind, input.kinds) : undefined, input.before ? lt(e.lastAt, new Date(input.before)) : undefined))
        .orderBy(desc(e.lastAt))
        .limit(PAGE + 1)
      // The deploys these clients had, to point out errors that first appeared after one.
      const clients = [...new Set(rows.filter((r) => r.client && r.source === 'container').map((r) => r.client!))]
      const deploys = clients.length
        ? await db
            .select({codename: schema.clients.codename, at: schema.serverTasks.finishedAt, args: schema.serverTasks.args})
            .from(schema.serverTasks)
            .innerJoin(schema.deployments, eq(schema.deployments.id, schema.serverTasks.deploymentId))
            .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
            .where(and(eq(schema.serverTasks.kind, 'deploy'), eq(schema.serverTasks.status, 'succeeded'), inArray(schema.clients.codename, clients)))
            .orderBy(desc(schema.serverTasks.finishedAt))
        : []
      const newSince = (r: (typeof rows)[number]) => {
        if (!r.client || r.source !== 'container') return null
        const first = new Date(r.firstSeen).getTime()
        const d = deploys.find((x) => x.codename === r.client && x.at && x.at.getTime() <= first)
        if (!d || first - d.at!.getTime() > NEW_AFTER_DEPLOY_MS) return null
        const a = (d.args as unknown as {deploy?: {component: string; version: string}} | null)?.deploy
        return a ? {component: a.component, version: a.version, at: d.at!} : null
      }
      return {
        items: rows.slice(0, PAGE).map((r) => ({
          ...r,
          newSince: newSince(r),
          /** Resolved before, and it happened again after that. */
          cameBack: r.mark === 'resolved' && !!r.markedAt && new Date(r.lastAt) > new Date(r.markedAt),
        })),
        hasMore: rows.length > PAGE,
        counts: Object.fromEntries(KINDS.map((k) => [k, counts.find((c) => c.kind === k)?.times ?? 0])) as Record<(typeof KINDS)[number], number>,
      }
    }),

  /** How many problems each client had in the last 7 days, for the Clients list. */
  byClient: protectedProcedure.query(async () => {
    const rows = await db
      .select({client: e.client, times: sql<number>`sum(${e.count})::int`, crashes: sql<number>`coalesce(sum(${e.count}) filter (where ${e.kind} in ('crash', 'syntax')), 0)::int`})
      .from(e)
      .leftJoin(m, eq(m.fingerprint, e.fingerprint))
      .where(and(isNotNull(e.client), gte(e.lastAt, new Date(Date.now() - 7 * 86400_000)), statusFilter('open')))
      .groupBy(e.client)
    return Object.fromEntries(rows.map((r) => [r.client!, {times: r.times, crashes: r.crashes}])) as Record<string, {times: number; crashes: number}>
  }),

  /** Resolve or mute a kind of error (every event with this fingerprint), or clear that. */
  mark: protectedProcedure
    .input(z.object({fingerprint: z.string().min(1).max(100), state: z.enum(['resolved', 'muted']).nullable(), note: z.string().trim().max(500).optional()}))
    .mutation(async ({ctx, input}) => {
      if (input.state === null) await db.delete(m).where(eq(m.fingerprint, input.fingerprint))
      else {
        const v = {state: input.state, note: input.note || null, by: ctx.user.label, at: new Date()}
        await db.insert(m).values({fingerprint: input.fingerprint, ...v}).onConflictDoUpdate({target: m.fingerprint, set: v})
      }
      await audit(ctx.user, input.state ? `error.${input.state === 'resolved' ? 'resolve' : 'mute'}` : 'error.reopen', `error:${input.fingerprint}`, {note: input.note}, ctx.ip)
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

// Usage history for the graphs: on the Analytics page, a server's page and the DB clusters page.
import {z} from 'zod'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {clientHistories, clusterHistory, clusterStorage, serverHistory} from '../deploy/metrics.ts'
import {serverClients} from '../deploy/usage.ts'
import {requestReport} from '../deploy/requests.ts'

const Hours = z.union([z.literal(6), z.literal(24), z.literal(168), z.literal(720)]).default(24)
const since = (hours: number) => new Date(Date.now() - hours * 3600_000)

export const metricsRouter = router({
  server: protectedProcedure.input(z.object({id: z.string().uuid(), hours: Hours})).query(({input}) => serverHistory(input.id, since(input.hours))),

  cluster: protectedProcedure.input(z.object({id: z.string().uuid(), hours: Hours})).query(async ({input}) => ({
    storageBytes: (await clusterStorage()).get(input.id) ?? null,
    samples: await clusterHistory(input.id, since(input.hours)),
  })),

  /** Requests per hostname from the servers' access logs, and the servers' network traffic. */
  requests: protectedProcedure
    .input(z.object({hours: Hours, client: z.string().max(64).optional(), serverId: z.string().uuid().optional(), clusterId: z.string().uuid().optional(), serverKind: z.enum(['droplet', 'local']).optional()}))
    .query(({input}) => requestReport(input)),

  /**
   * Every client on every server with what it takes now (as each server's Clients card shows it) and its recorded
   * history over the range, for the Analytics page's Clients table.
   */
  clients: protectedProcedure.input(z.object({hours: Hours})).query(async ({input}) => {
    const histories = await clientHistories(since(input.hours))
    const servers = await db.select().from(schema.servers).orderBy(schema.servers.name)
    const out = []
    for (const s of servers) {
      if (!s.inventory) continue
      for (const r of await serverClients(s)) {
        const name = (r.kind === 'pm2' ? r.pm2Name : r.codename) ?? r.displayName
        out.push({
          ...r,
          serverId: s.id,
          serverName: s.name,
          serverKind: s.kind,
          history: histories.get(`${s.id}|${r.kind}|${name}`) ?? [],
        })
      }
    }
    return out
  }),

  /** What the Analytics page lists: every server and cluster, by name. */
  resources: protectedProcedure.query(async () => ({
    servers: await db.select({id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind}).from(schema.servers).orderBy(schema.servers.name),
    clusters: await db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters).orderBy(schema.dbClusters.name),
  })),
})

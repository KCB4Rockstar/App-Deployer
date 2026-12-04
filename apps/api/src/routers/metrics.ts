// Usage history for the graphs: on the Analytics page, a server's page and the DB clusters page.
import {z} from 'zod'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {clusterHistory, clusterStorage, serverHistory} from '../deploy/metrics.ts'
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

  /** What the Analytics page lists: every server and cluster, by name. */
  resources: protectedProcedure.query(async () => ({
    servers: await db.select({id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind}).from(schema.servers).orderBy(schema.servers.name),
    clusters: await db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters).orderBy(schema.dbClusters.name),
  })),
})

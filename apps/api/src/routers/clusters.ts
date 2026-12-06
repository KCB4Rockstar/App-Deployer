import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import pg from 'pg'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {audit} from '../audit.ts'

const ClusterInput = z.object({
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).default('defaultdb'),
  adminUser: z.string().min(1),
  sslMode: z.enum(['require', 'verify-full', 'disable']).default('require'),
  caCert: z.string().optional(),
  providerId: z.string().uuid().optional(),
  externalId: z.string().optional(),
})

const publicColumns = {
  id: schema.dbClusters.id,
  name: schema.dbClusters.name,
  host: schema.dbClusters.host,
  port: schema.dbClusters.port,
  database: schema.dbClusters.database,
  adminUser: schema.dbClusters.adminUser,
  sslMode: schema.dbClusters.sslMode,
  hasCaCert: schema.dbClusters.caCert,
  providerId: schema.dbClusters.providerId,
  externalId: schema.dbClusters.externalId,
  createdAt: schema.dbClusters.createdAt,
}

/**
 * A cluster's connection slots, read from Postgres itself (pg_stat_activity), not worked out from what the dashboard
 * knows. Only client connections take one of the max_connections slots: Postgres's own processes (checkpointer, WAL
 * writer, autovacuum, replication senders, extension workers such as pg_cron) have slots of their own, so they're left
 * out. So is the connection making this check. Of max_connections, superuser_reserved_connections (and, from Postgres
 * 16, reserved_connections) are kept for the provider's admin, so `usable` is what clients can actually have.
 */
export type ConnectionSlots = {
  /** Client connections open now, idle ones included: each takes a slot until it closes. */
  used: number
  /** Of those, the ones running a query or in a transaction right now. */
  active: number
  /** Slots clients can use: max_connections less the reserved ones. */
  usable: number
  /** max_connections as set on the cluster. */
  max: number
}
export const SLOTS_SQL = `select
    count(*) filter (where backend_type = 'client backend' and pid <> pg_backend_pid())::int as used,
    count(*) filter (where backend_type = 'client backend' and pid <> pg_backend_pid() and state is distinct from 'idle')::int as active,
    current_setting('max_connections')::int as max,
    (current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
      - coalesce(nullif(current_setting('reserved_connections', true), '')::int, 0))::int as usable
  from pg_stat_activity`
export async function readSlots(client: pg.Client): Promise<ConnectionSlots> {
  const r = (await client.query<ConnectionSlots>(SLOTS_SQL)).rows[0]!
  return {used: r.used, active: r.active, usable: r.usable, max: r.max}
}

/** Connects to a cluster as its admin user, to its default database or the one given. */
export async function connect(clusterId: string, database?: string) {
  const [c] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  if (!c) throw new TRPCError({code: 'NOT_FOUND'})
  const client = new pg.Client({
    host: c.host,
    port: c.port,
    database: database ?? c.database,
    user: c.adminUser,
    password: decryptSecret(c.adminPasswordEnc),
    ssl:
      c.sslMode === 'disable'
        ? false
        : c.sslMode === 'verify-full'
          ? {ca: c.caCert ?? undefined, rejectUnauthorized: true}
          : {rejectUnauthorized: false},
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    application_name: 'vec-deploy',
  })
  await client.connect()
  return client
}

export const clustersRouter = router({
  list: protectedProcedure.query(async () =>
    (await db.select(publicColumns).from(schema.dbClusters).orderBy(schema.dbClusters.name)).map((c) => ({
      ...c,
      hasCaCert: !!c.hasCaCert,
    })),
  ),

  create: protectedProcedure
    .input(ClusterInput.extend({password: z.string().min(1)}))
    .mutation(async ({ctx, input}) => {
      const {password, ...rest} = input
      const [row] = await db
        .insert(schema.dbClusters)
        .values({...rest, adminPasswordEnc: encryptSecret(password)})
        .returning({id: schema.dbClusters.id})
      await audit(ctx.user, 'cluster.create', `cluster:${row!.id}`, {name: input.name, host: input.host}, ctx.ip)
      return row!
    }),

  update: protectedProcedure
    .input(ClusterInput.partial().extend({id: z.string().uuid(), password: z.string().optional()}))
    .mutation(async ({ctx, input}) => {
      const {id, password, ...rest} = input
      await db
        .update(schema.dbClusters)
        .set({...rest, ...(password ? {adminPasswordEnc: encryptSecret(password)} : {})})
        .where(eq(schema.dbClusters.id, id))
      await audit(ctx.user, 'cluster.update', `cluster:${id}`, {fields: Object.keys(rest), passwordChanged: !!password}, ctx.ip)
    }),

  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    await db.delete(schema.dbClusters).where(eq(schema.dbClusters.id, input.id))
    await audit(ctx.user, 'cluster.remove', `cluster:${input.id}`, null, ctx.ip)
  }),

  /** Read-only look inside the cluster: version, connection headroom, and every database with its size. */
  inspect: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    let client: pg.Client
    try {
      client = await connect(input.id)
    } catch (e) {
      if (e instanceof TRPCError) throw e
      throw new TRPCError({code: 'BAD_GATEWAY', message: `Could not connect: ${(e as Error).message}`})
    }
    try {
      const [version, slots, dbs, owners] = await Promise.all([
        client.query<{v: string}>('select version() as v'),
        readSlots(client),
        client.query<{name: string; size: string; connections: string; owner: string}>(`
          select d.datname as name, pg_database_size(d.datname) as size, pg_get_userbyid(d.datdba) as owner,
                 (select count(*) from pg_stat_activity a where a.datname = d.datname and a.backend_type = 'client backend' and a.pid <> pg_backend_pid()) as connections
          from pg_database d
          where not d.datistemplate and d.datname not in ('postgres', '_dodb')
          order by d.datname`),
        // The clients whose database the dashboard has on this cluster, so each row can say whose it is.
        db
          .select({deploymentId: schema.deployments.id, databaseName: schema.deployments.databaseName, codename: schema.clients.codename})
          .from(schema.deployments)
          .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
          .where(eq(schema.deployments.dbClusterId, input.id)),
      ])
      const byName = new Map(owners.filter((o) => o.databaseName).map((o) => [o.databaseName!, {deploymentId: o.deploymentId, codename: o.codename}]))
      return {
        version: version.rows[0]?.v ?? '',
        connections: slots,
        databases: dbs.rows.map((r) => ({
          name: r.name,
          owner: r.owner,
          sizeBytes: Number(r.size),
          connections: Number(r.connections),
          client: byName.get(r.name) ?? null,
        })),
      }
    } finally {
      await client.end().catch(() => {})
    }
  }),
})

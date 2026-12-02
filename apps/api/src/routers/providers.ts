import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {audit} from '../audit.ts'
import {digitalocean, publicIpv4} from '../providers/digitalocean.ts'

export async function providerToken(providerId: string) {
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, providerId))
  if (!p) throw new TRPCError({code: 'NOT_FOUND', message: 'Provider not found'})
  if (!p.credentialsEnc) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${p.name} has no API token`})
  if (p.kind !== 'digitalocean')
    throw new TRPCError({code: 'NOT_IMPLEMENTED', message: `${p.kind} isn't supported yet`})
  return {provider: p, token: decryptSecret(p.credentialsEnc)}
}

export const providersRouter = router({
  list: protectedProcedure.query(() =>
    db
      .select({
        id: schema.providers.id,
        kind: schema.providers.kind,
        name: schema.providers.name,
        hasToken: schema.providers.credentialsEnc,
        createdAt: schema.providers.createdAt,
      })
      .from(schema.providers)
      .orderBy(schema.providers.name)
      .then((rows) => rows.map((r) => ({...r, hasToken: !!r.hasToken}))),
  ),

  create: protectedProcedure
    .input(z.object({kind: z.enum(['digitalocean', 'manual']), name: z.string().min(1), token: z.string().optional()}))
    .mutation(async ({ctx, input}) => {
      if (input.kind === 'digitalocean') {
        if (!input.token) throw new TRPCError({code: 'BAD_REQUEST', message: 'A DigitalOcean API token is required'})
        await digitalocean.account(input.token).catch((e: Error) => {
          throw new TRPCError({code: 'BAD_REQUEST', message: `Token rejected: ${e.message}`})
        })
      }
      const [row] = await db
        .insert(schema.providers)
        .values({kind: input.kind, name: input.name, credentialsEnc: input.token ? encryptSecret(input.token) : null})
        .returning({id: schema.providers.id})
      await audit(ctx.user, 'provider.create', `provider:${row!.id}`, {kind: input.kind, name: input.name}, ctx.ip)
      return row!
    }),

  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    await db.delete(schema.providers).where(eq(schema.providers.id, input.id))
    await audit(ctx.user, 'provider.remove', `provider:${input.id}`, null, ctx.ip)
  }),

  test: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({input}) => {
    const {token} = await providerToken(input.id)
    const a = await digitalocean.account(token)
    return {email: a.email, status: a.status, team: a.team?.name ?? null}
  }),

  droplets: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const {token} = await providerToken(input.id)
    const registered = await db.select({externalId: schema.servers.externalId, ip: schema.servers.publicIp}).from(schema.servers)
    return (await digitalocean.droplets(token)).map((d) => {
      const ip = publicIpv4(d)
      return {
        id: String(d.id),
        name: d.name,
        status: d.status,
        region: d.region.slug,
        size: d.size_slug,
        publicIp: ip,
        registered: registered.some((r) => r.externalId === String(d.id) || (ip && r.ip === ip)),
      }
    })
  }),

  databases: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const {token} = await providerToken(input.id)
    const registered = await db.select({externalId: schema.dbClusters.externalId}).from(schema.dbClusters)
    return (await digitalocean.databases(token))
      .filter((d) => d.engine === 'pg')
      .map((d) => ({
        id: d.id,
        name: d.name,
        version: d.version,
        region: d.region,
        status: d.status,
        nodes: d.num_nodes,
        size: d.size,
        host: d.connection.host,
        port: d.connection.port,
        user: d.connection.user,
        database: d.connection.database,
        registered: registered.some((r) => r.externalId === d.id),
      }))
  }),

  domains: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const {token} = await providerToken(input.id)
    return (await digitalocean.domains(token)).map((d) => d.name)
  }),
})

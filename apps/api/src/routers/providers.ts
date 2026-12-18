import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {audit} from '../audit.ts'
import {digitalocean, publicIpv4} from '../providers/digitalocean.ts'
import {cloudflare} from '../providers/cloudflare.ts'
import {dnsFor} from '../providers/dns.ts'

/** A DigitalOcean account's token, for droplets, clusters and monitoring. DNS goes through providers/dns.ts instead. */
export async function providerToken(providerId: string) {
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, providerId))
  if (!p) throw new TRPCError({code: 'NOT_FOUND', message: 'Provider not found'})
  if (!p.credentialsEnc) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${p.name} has no API token`})
  if (p.kind !== 'digitalocean')
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${p.name} is a ${p.kind} account; this needs a DigitalOcean one`})
  return {provider: p, token: decryptSecret(p.credentialsEnc)}
}

const TokenKind = z.enum(['digitalocean', 'cloudflare'])

/** Checks a token against its provider before it's stored. */
async function checkToken(kind: z.infer<typeof TokenKind>, token: string) {
  try {
    if (kind === 'digitalocean') await digitalocean.account(token)
    else {
      const zones = await cloudflare.verify(token)
      if (!zones.length) throw new Error("it can't see any zones (it needs Zone → Zone → Read and Zone → DNS → Edit on your domain)")
    }
  } catch (e) {
    throw new TRPCError({code: 'BAD_REQUEST', message: `Token rejected: ${(e as Error).message}`})
  }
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
    .input(z.object({kind: z.enum(['digitalocean', 'cloudflare', 'manual']), name: z.string().min(1), token: z.string().trim().optional()}))
    .mutation(async ({ctx, input}) => {
      if (input.kind !== 'manual') {
        if (!input.token) throw new TRPCError({code: 'BAD_REQUEST', message: 'An API token is required'})
        await checkToken(input.kind, input.token)
      }
      const [row] = await db
        .insert(schema.providers)
        .values({kind: input.kind, name: input.name, credentialsEnc: input.token ? encryptSecret(input.token) : null})
        .returning({id: schema.providers.id})
      await audit(ctx.user, 'provider.create', `provider:${row!.id}`, {kind: input.kind, name: input.name}, ctx.ip)
      return row!
    }),

  /** Replaces an account's API token (e.g. with one that has more scopes) after checking the provider accepts it. */
  setToken: protectedProcedure
    .input(z.object({id: z.string().uuid(), token: z.string().min(10).max(500)}))
    .mutation(async ({ctx, input}) => {
      const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, input.id))
      if (!p) throw new TRPCError({code: 'NOT_FOUND'})
      const kind = TokenKind.safeParse(p.kind)
      if (!kind.success) throw new TRPCError({code: 'BAD_REQUEST', message: `${p.kind} accounts have no token`})
      await checkToken(kind.data, input.token)
      await db.update(schema.providers).set({credentialsEnc: encryptSecret(input.token)}).where(eq(schema.providers.id, input.id))
      await audit(ctx.user, 'provider.set_token', `provider:${input.id}`, {name: p.name}, ctx.ip)
    }),

  /** The name is only a label: everything refers to an account by its id. */
  rename: protectedProcedure
    .input(z.object({id: z.string().uuid(), name: z.string().trim().min(1).max(64)}))
    .mutation(async ({ctx, input}) => {
      const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, input.id))
      if (!p) throw new TRPCError({code: 'NOT_FOUND'})
      await db.update(schema.providers).set({name: input.name}).where(eq(schema.providers.id, input.id))
      await audit(ctx.user, 'provider.rename', `provider:${input.id}`, {from: p.name, to: input.name}, ctx.ip)
    }),

  /** What still points at an account, so the UI can say what moving or removing it affects. */
  usage: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [zones, servers, clusters] = await Promise.all([
      db.select({name: schema.dnsZones.domain}).from(schema.dnsZones).where(eq(schema.dnsZones.providerId, input.id)),
      db.select({name: schema.servers.name}).from(schema.servers).where(eq(schema.servers.providerId, input.id)),
      db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.providerId, input.id)),
    ])
    return {zones: zones.map((z) => z.name), servers: servers.map((s) => s.name), clusters: clusters.map((c) => c.name)}
  }),

  /**
   * Removes an account. Its DNS zones, servers and clusters move to `moveTo` first; a DNS zone can't be left
   * without an account, so removing one that has zones needs `moveTo`.
   */
  remove: protectedProcedure
    .input(z.object({id: z.string().uuid(), moveTo: z.string().uuid().optional()}))
    .mutation(async ({ctx, input}) => {
      if (input.moveTo === input.id) throw new TRPCError({code: 'BAD_REQUEST', message: "Can't move to the same account"})
      const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, input.id))
      if (!p) throw new TRPCError({code: 'NOT_FOUND'})
      let target: typeof p | undefined
      if (input.moveTo) {
        ;[target] = await db.select().from(schema.providers).where(eq(schema.providers.id, input.moveTo))
        if (!target) throw new TRPCError({code: 'NOT_FOUND', message: 'The account to move to was not found'})
      }
      const zones = await db.select({domain: schema.dnsZones.domain}).from(schema.dnsZones).where(eq(schema.dnsZones.providerId, input.id))
      if (zones.length && !target)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${zones.map((z) => z.domain).join(', ')} still uses ${p.name}. Pick an account to move it to.`})
      if (target && target.kind !== p.kind) {
        // A zone can move to another DNS provider; servers and clusters belong to DigitalOcean.
        const [server] = await db.select({name: schema.servers.name}).from(schema.servers).where(eq(schema.servers.providerId, input.id))
        const [cluster] = await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.providerId, input.id))
        const stuck = server?.name ?? cluster?.name
        if (stuck) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${stuck} can only move to another ${p.kind} account`})
      }
      await db.transaction(async (tx) => {
        if (target) {
          await tx.update(schema.dnsZones).set({providerId: target.id}).where(eq(schema.dnsZones.providerId, input.id))
          await tx.update(schema.servers).set({providerId: target.id}).where(eq(schema.servers.providerId, input.id))
          await tx.update(schema.dbClusters).set({providerId: target.id}).where(eq(schema.dbClusters.providerId, input.id))
        }
        await tx.delete(schema.providers).where(eq(schema.providers.id, input.id))
      })
      await audit(ctx.user, 'provider.remove', `provider:${input.id}`, {name: p.name, movedTo: target?.name ?? null}, ctx.ip)
    }),

  /** Checks the stored token still works. DigitalOcean: the account; Cloudflare: the zones it can see. */
  test: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({input}) => {
    const [p] = await db.select({kind: schema.providers.kind}).from(schema.providers).where(eq(schema.providers.id, input.id))
    if (p?.kind === 'cloudflare') {
      const zones = await (await dnsFor(input.id)).zones()
      return {email: null, status: 'active', team: null, zones}
    }
    const {token} = await providerToken(input.id)
    const a = await digitalocean.account(token)
    return {email: a.email as string | null, status: a.status, team: a.team?.name ?? null, zones: null as string[] | null}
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

  /** The DNS zones an account can manage (DigitalOcean or Cloudflare). */
  domains: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => (await dnsFor(input.id)).zones()),
})

import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {digitalocean} from '../providers/digitalocean.ts'
import {providerToken} from './providers.ts'
import {discover, type DnsRecord} from '../discovery.ts'

// Zone records change rarely; cache them briefly so page loads don't hit the DO API every time.
const cache = new Map<string, {at: number; records: DnsRecord[]}>()
const CACHE_MS = 60_000

async function zoneRecords(domain: string, providerId: string, fresh: boolean) {
  const hit = cache.get(domain)
  if (hit && !fresh && Date.now() - hit.at < CACHE_MS) return hit
  const {token} = await providerToken(providerId)
  const records = (await digitalocean.records(token, domain)).map((r) => ({type: r.type, name: r.name, data: r.data}))
  const entry = {at: Date.now(), records}
  cache.set(domain, entry)
  return entry
}

export const dnsRouter = router({
  zones: protectedProcedure.query(() =>
    db
      .select({
        id: schema.dnsZones.id,
        domain: schema.dnsZones.domain,
        role: schema.dnsZones.role,
        providerId: schema.dnsZones.providerId,
        providerName: schema.providers.name,
      })
      .from(schema.dnsZones)
      .innerJoin(schema.providers, eq(schema.providers.id, schema.dnsZones.providerId))
      .orderBy(schema.dnsZones.role, schema.dnsZones.domain),
  ),

  addZone: protectedProcedure
    .input(z.object({domain: z.string().min(3), role: z.enum(['base', 'custom']), providerId: z.string().uuid()}))
    .mutation(async ({ctx, input}) => {
      const domain = input.domain.toLowerCase().trim()
      if (input.role === 'base') {
        const [existing] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
        if (existing) throw new TRPCError({code: 'CONFLICT', message: `${existing.domain} is already the base zone`})
      }
      const {token} = await providerToken(input.providerId)
      const zones = await digitalocean.domains(token)
      if (!zones.some((z) => z.name === domain))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${domain} isn't a zone in that provider account`})
      const [row] = await db.insert(schema.dnsZones).values({...input, domain}).returning({id: schema.dnsZones.id})
      await audit(ctx.user, 'dns.zone_add', `zone:${row!.id}`, {domain, role: input.role}, ctx.ip)
      return row!
    }),

  removeZone: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [row] = await db.delete(schema.dnsZones).where(eq(schema.dnsZones.id, input.id)).returning()
    if (row) cache.delete(row.domain)
    await audit(ctx.user, 'dns.zone_remove', `zone:${input.id}`, {domain: row?.domain}, ctx.ip)
  }),

  /**
   * The Phase 1 client list: varion.one records joined with each server's nginx sites and pm2 processes.
   * Read-only; nothing on the servers or in DNS changes.
   */
  discovery: protectedProcedure.input(z.object({fresh: z.boolean().default(false)})).query(({input}) => discoverClients(input.fresh)),
})

/** The client list built from DNS, nginx and pm2, joined with what the dashboard deploys. The Overview counts it too. */
export async function discoverClients(fresh: boolean) {
  const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
  if (!zone) return {zone: null, fetchedAt: null, servers: [], result: null}
  const [{at, records}, servers, components] = await Promise.all([
    zoneRecords(zone.domain, zone.providerId, fresh),
    db
      .select({
        id: schema.servers.id,
        name: schema.servers.name,
        publicIp: schema.servers.publicIp,
        inventory: schema.servers.inventory,
      })
      .from(schema.servers),
    db.select({key: schema.components.key, defaultPrefix: schema.components.defaultPrefix}).from(schema.components),
  ])
  const deployed = await db
    .select({
      hostnames: schema.deploymentComponents.hostnames,
      serverId: schema.deployments.serverId,
      codename: schema.clients.codename,
      status: schema.deployments.status,
    })
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
  const result = discover(
    zone.domain,
    records,
    servers.map((s) => ({
      id: s.id,
      name: s.name,
      publicIp: s.publicIp,
      nginx: s.inventory?.nginx ?? null,
      pm2: s.inventory?.pm2 ?? null,
    })),
    components,
    deployed.flatMap((d) =>
      d.serverId ? d.hostnames.map((hostname) => ({hostname, serverId: d.serverId!, codename: d.codename, status: d.status})) : [],
    ),
  )
  return {
    zone: zone.domain,
    fetchedAt: new Date(at).toISOString(),
    servers: servers.map((s) => ({id: s.id, name: s.name})),
    result,
  }
}

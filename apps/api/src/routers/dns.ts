import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {dnsFor} from '../providers/dns.ts'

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
      if (!/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${domain} isn't a domain name`})
      const dns = await dnsFor(input.providerId)
      const zones = await dns.zones()
      // On Cloudflare the zone can be a subdomain of one of the account's zones (apps.fellaguy.in in fellaguy.in):
      // the dashboard then only reads and writes records at and below it. DigitalOcean's API works per domain.
      const ok = dns.kind === 'cloudflare' ? zones.some((z) => domain === z || domain.endsWith('.' + z)) : zones.includes(domain)
      if (!ok)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: dns.kind === 'cloudflare' ? `${domain} isn't in a zone that Cloudflare token can see` : `${domain} isn't a zone in that provider account`,
        })
      const [row] = await db.insert(schema.dnsZones).values({...input, domain}).returning({id: schema.dnsZones.id})
      await audit(ctx.user, 'dns.zone_add', `zone:${row!.id}`, {domain, role: input.role}, ctx.ip)
      return row!
    }),

  removeZone: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [row] = await db.delete(schema.dnsZones).where(eq(schema.dnsZones.id, input.id)).returning()
    await audit(ctx.user, 'dns.zone_remove', `zone:${input.id}`, {domain: row?.domain}, ctx.ip)
  }),
})

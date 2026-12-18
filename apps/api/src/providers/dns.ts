// DNS through whichever account a zone belongs to (DigitalOcean or Cloudflare), behind one small interface. Every
// DNS read or write the dashboard makes goes through here, picked by the zone's provider.
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {cloudflareDns, digitaloceanDns, type DnsProvider} from './dnsProviders.ts'

export {DnsPermissionError, type DnsProvider, type DnsRecord, type NewDnsRecord} from './dnsProviders.ts'

/** The DNS interface for a provider account. Throws if the account can't do DNS (manual, or no token). */
export async function dnsFor(providerId: string): Promise<DnsProvider> {
  const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, providerId))
  if (!p) throw new TRPCError({code: 'NOT_FOUND', message: 'Provider not found'})
  if (!p.credentialsEnc) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${p.name} has no API token`})
  const token = decryptSecret(p.credentialsEnc)
  if (p.kind === 'digitalocean') return digitaloceanDns(p.name, token)
  if (p.kind === 'cloudflare') return cloudflareDns(p.name, token)
  throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${p.name} (${p.kind}) can't manage DNS`})
}

/** The DNS interface for a zone row (base or custom). */
export const zoneDns = (zone: {providerId: string}) => dnsFor(zone.providerId)

// The DNS interface and its DigitalOcean and Cloudflare implementations. Nothing here touches the database; dns.ts
// picks the implementation for an account.
import {digitalocean, digitaloceanWrite} from './digitalocean.ts'
import {cloudflare, cloudflareWrite, CloudflareError} from './cloudflare.ts'

/**
 * One record, the same for every provider. `name` is relative to the zone (`@` for the apex), as DigitalOcean gives
 * it. `proxied` is Cloudflare's orange cloud: null where the provider has no such thing.
 */
export type DnsRecord = {id: string; type: string; name: string; data: string; ttl: number; proxied: boolean | null}

/**
 * A record to create. `proxied` only means something on Cloudflare (ignored elsewhere); proxied records get an
 * automatic TTL. Leave it off (DNS only) for A records a server's Caddy gets HTTP-01 certificates for: Cloudflare's
 * proxy would answer the challenge itself. Records that point at a Cloudflare Tunnel are CNAMEs and proxied.
 */
export type NewDnsRecord = {type: 'A' | 'CNAME'; name: string; data: string; ttl: number; proxied?: boolean}

export type DnsProvider = {
  kind: 'digitalocean' | 'cloudflare'
  /** The account's name in the dashboard, for messages. */
  label: string
  zones(): Promise<string[]>
  records(domain: string): Promise<DnsRecord[]>
  create(domain: string, record: NewDnsRecord): Promise<DnsRecord>
  update(domain: string, id: string, change: {data?: string; ttl?: number; proxied?: boolean}): Promise<DnsRecord>
  remove(domain: string, id: string): Promise<void>
}

/** The token can't write DNS (or read the zone): a message that says what to do, instead of the API's own. */
export class DnsPermissionError extends Error {}

const DO_HINT = 'a DigitalOcean token with domain write access'
const CF_HINT = 'a Cloudflare API token with Zone → DNS → Edit on this zone'

function permissionCheck(label: string, hint: string) {
  return (e: unknown): never => {
    const status = e instanceof CloudflareError ? e.status : / (401|403) /.test(String((e as Error)?.message)) ? 403 : 0
    if (status === 401 || status === 403)
      throw new DnsPermissionError(`${label}'s token isn't allowed to do that. Replace it in Settings → Providers with ${hint}.`)
    throw e
  }
}

/** Cloudflare gives full hostnames; the dashboard works with names relative to the zone. */
function relative(name: string, domain: string) {
  if (name === domain) return '@'
  return name.endsWith('.' + domain) ? name.slice(0, -(domain.length + 1)) : name
}
const absolute = (name: string, domain: string) => (name === '@' || name === '' ? domain : `${name}.${domain}`)

export function digitaloceanDns(label: string, token: string): DnsProvider {
  const fail = permissionCheck(label, DO_HINT)
  const map = (r: {id: number; type: string; name: string; data: string; ttl: number}): DnsRecord => ({
    id: String(r.id),
    type: r.type,
    name: r.name,
    data: r.data,
    ttl: r.ttl,
    proxied: null,
  })
  return {
    kind: 'digitalocean',
    label,
    zones: () => digitalocean.domains(token).then((z) => z.map((d) => d.name), fail),
    records: (domain) => digitalocean.records(token, domain).then((rs) => rs.map(map), fail),
    create: async (domain, r) => {
      if (r.type !== 'A') throw new Error(`Creating ${r.type} records on DigitalOcean isn't supported here`)
      return map(await digitaloceanWrite.createRecord(token, domain, {type: 'A', name: r.name, data: r.data, ttl: r.ttl}).catch(fail))
    },
    update: async (domain, id, change) =>
      map(await digitaloceanWrite.updateRecord(token, domain, Number(id), {data: change.data, ttl: change.ttl}).catch(fail)),
    remove: (domain, id) => digitaloceanWrite.deleteRecord(token, domain, Number(id)).catch(fail),
  }
}

export function cloudflareDns(label: string, token: string): DnsProvider {
  const fail = permissionCheck(label, CF_HINT)
  const map = (domain: string) => (r: {id: string; type: string; name: string; content: string; ttl: number; proxied: boolean}): DnsRecord => ({
    id: r.id,
    type: r.type,
    name: relative(r.name, domain),
    data: r.content,
    ttl: r.ttl,
    proxied: r.proxied,
  })
  // Cloudflare's TTLs: 1 (automatic, and always for proxied records) or 60 s and up.
  const ttl = (t: number | undefined, proxied: boolean | undefined) => (proxied || !t ? 1 : Math.max(60, t))
  return {
    kind: 'cloudflare',
    label,
    zones: () => cloudflare.zones(token).then((z) => z.map((d) => d.name), fail),
    records: (domain) => cloudflare.records(token, domain).then((rs) => rs.map(map(domain)), fail),
    create: async (domain, r) =>
      map(domain)(
        await cloudflareWrite
          .createRecord(token, domain, {
            type: r.type,
            name: absolute(r.name, domain),
            content: r.data,
            proxied: !!r.proxied,
            ttl: ttl(r.ttl, r.proxied),
            comment: 'Managed by App Deployer',
          })
          .catch(fail),
      ),
    update: async (domain, id, change) =>
      map(domain)(
        await cloudflareWrite
          .updateRecord(token, domain, id, {
            ...(change.data !== undefined ? {content: change.data} : {}),
            ...(change.proxied !== undefined ? {proxied: change.proxied} : {}),
            ...(change.ttl !== undefined || change.proxied !== undefined ? {ttl: ttl(change.ttl, change.proxied)} : {}),
          })
          .catch(fail),
      ),
    remove: (domain, id) => cloudflareWrite.deleteRecord(token, domain, id).catch(fail),
  }
}

// What different DNS resolvers answer for a client's hostnames, next to what the zone itself (its authoritative name
// server) says. After a move or a migration the new address reaches people at different times: each resolver keeps
// the old answer until its cached copy expires, so a site can be up for some and still "down" for others (an ISP's
// resolver, often). Only DNS lookups; nothing is changed.
import {Resolver} from 'node:dns/promises'

/** Public resolvers people commonly end up on, and the dashboard machine's own (its network's, often an ISP's). */
export const RESOLVERS = [
  {key: 'system', name: "This dashboard's network", servers: null},
  {key: 'google', name: 'Google (8.8.8.8)', servers: ['8.8.8.8', '8.8.4.4']},
  {key: 'cloudflare', name: 'Cloudflare (1.1.1.1)', servers: ['1.1.1.1', '1.0.0.1']},
  {key: 'quad9', name: 'Quad9 (9.9.9.9)', servers: ['9.9.9.9', '149.112.112.112']},
  {key: 'opendns', name: 'OpenDNS (Cisco)', servers: ['208.67.222.222', '208.67.220.220']},
] as const

export type Answer = {ips: string[]; ttl: number | null; error: string | null}
export type HostPropagation = {
  hostname: string
  /** What the zone's own name server answers: the address everyone gets once their caches expire. */
  authoritative: Answer & {server: string | null}
  resolvers: (Answer & {key: string; name: string; matches: boolean | null})[]
}

function resolver(servers: readonly string[] | null) {
  const r = new Resolver({timeout: 4000, tries: 1})
  if (servers) r.setServers([...servers])
  return r
}

async function lookup(r: Resolver, host: string): Promise<Answer> {
  try {
    const rs = await r.resolve4(host, {ttl: true})
    return {ips: rs.map((x) => x.address).sort(), ttl: rs.length ? Math.min(...rs.map((x) => x.ttl)) : null, error: null}
  } catch (e) {
    const code = (e as {code?: string}).code
    return {ips: [], ttl: null, error: code === 'ENOTFOUND' || code === 'ENODATA' ? 'no A record' : (code ?? (e as Error).message)}
  }
}

const nsCache = new Map<string, {at: number; server: string | null; ip: string | null}>()

/**
 * The zone's name server for a hostname: the NS of the hostname itself when it's a zone's apex (fellaguy.in), else of
 * the closest parent that has one, and its address. A hostname that's a CNAME is never an apex (the NS answer for it
 * would be its target zone's).
 */
async function authoritativeFor(host: string) {
  const labels = host.split('.')
  const pub = resolver(['8.8.8.8', '1.1.1.1'])
  const isCname = await pub.resolveCname(host).then((r) => r.length > 0, () => false)
  for (let i = isCname ? 1 : 0; i < labels.length - 1; i++) {
    const zone = labels.slice(i).join('.')
    const hit = nsCache.get(zone)
    if (hit && Date.now() - hit.at < 60 * 60_000) return hit
    try {
      const ns = (await pub.resolveNs(zone)).sort()
      if (!ns.length) continue
      const [ip] = await pub.resolve4(ns[0]!)
      const entry = {at: Date.now(), server: ns[0]!, ip: ip ?? null}
      nsCache.set(zone, entry)
      return entry
    } catch {
      // not a zone apex; try the parent
    }
  }
  return {at: Date.now(), server: null, ip: null}
}

const cache = new Map<string, {at: number; result: Promise<HostPropagation>}>()

async function check(host: string): Promise<HostPropagation> {
  const ns = await authoritativeFor(host)
  const authoritative = ns.ip ? await lookup(resolver([ns.ip]), host) : {ips: [], ttl: null, error: "couldn't find the zone's name server"}
  const want = authoritative.ips.join(',')
  const resolvers = await Promise.all(
    RESOLVERS.map(async (r) => {
      const a = await lookup(resolver(r.servers), host)
      return {...a, key: r.key, name: r.name, matches: want && !a.error ? a.ips.join(',') === want : null}
    }),
  )
  return {hostname: host, authoritative: {...authoritative, server: ns.server}, resolvers}
}

/** Each hostname, checked at most every 20 seconds. */
export function propagation(hosts: string[]) {
  return Promise.all(
    hosts.map((h) => {
      const hit = cache.get(h)
      if (hit && Date.now() - hit.at < 20_000) return hit.result
      const result = check(h)
      cache.set(h, {at: Date.now(), result})
      return result
    }),
  )
}

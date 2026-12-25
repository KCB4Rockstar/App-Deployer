// An app deployment's hostnames: one level under the base zone (Cloudflare's free certificate only covers
// *.fellaguy.in), from a main name chosen when it's deployed. The app's first web component gets the main name
// itself (shop.fellaguy.in); the others <main>-<prefix> (shop-api.fellaguy.in); workers none. The main name @ is the
// zone itself: fellaguy.in and www.fellaguy.in, the others <prefix>.fellaguy.in. Before a deploy the names are
// checked: valid, not already in DNS, not used by another deployment or tunnel (or taken over, see hostnameProblems).
import {eq, ne} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {zoneDns} from '../providers/dns.ts'
import {nameClash, tunnelSettings} from './tunnels.ts'
import {cloudflareBaseZone} from './cftunnel.ts'

import {LABEL, inZone, recordTarget, relativeName} from './hostnameLabels.ts'
export {APEX, LABEL, appLabels, inZone, isMainName, labelHosts, recordTarget, relativeName} from './hostnameLabels.ts'

/**
 * The domain a server's app hostnames go under: the base zone, except for a local server when the base zone isn't on
 * Cloudflare (no Cloudflare Tunnel then): the frp tunnel's domain.
 */
export async function hostDomain(server: {kind: string}, baseDomain: string) {
  if (server.kind !== 'local' || (await cloudflareBaseZone())) return baseDomain
  const {domain} = await tunnelSettings()
  if (!domain) throw new Error('Local servers publish through the tunnel, and no tunnel domain is set (Settings → Hosting → Tunnel)')
  return domain
}

/** A hostname only kept from fitting by its own A/AAAA/CNAME records or an nginx site, which a deploy can take over. */
export type TakeOver = {hostname: string; now: string[]}

/**
 * What's wrong with using these hostnames (`problems` empty: they fit). Names whose only trouble is DNS records of
 * their own (A, AAAA, CNAME) or an nginx site on a server go in `takeOver` instead: a deploy replaces those records
 * with the tunnel's when the user agrees (nginx keeps its site, but no longer gets the name's traffic). A name another
 * record points at (an SRV for a game server, an MX) or another deployment uses is never taken over.
 * `exceptDeploymentId`: a deployment whose own names don't count (when adding a component to it); `exceptSiteId` the
 * same for an uploaded site.
 */
export async function hostnameProblems(
  hosts: string[],
  opts: {zone: {domain: string; providerId: string}; server: {kind: string}; exceptDeploymentId?: string; exceptSiteId?: string},
): Promise<{problems: string[]; takeOver: TakeOver[]}> {
  const problems: string[] = []
  const hard = new Set<string>()
  const soft = new Map<string, string[]>()
  const fail = (h: string, msg: string) => {
    problems.push(msg)
    hard.add(h)
  }
  const note = (h: string, what: string) => soft.set(h, [...(soft.get(h) ?? []), what])
  const label = (h: string) => (h === opts.zone.domain ? null : h.split('.')[0]!)
  for (const h of hosts) {
    const l = label(h)
    if (l !== null && !LABEL.test(l)) fail(h, `${h}: "${l}" isn't a valid name (letters, digits and dashes, up to 63, no dash at either end)`)
  }

  // Another deployment's hostnames or domain aliases.
  const links = await db
    .select({hostnames: schema.deploymentComponents.hostnames, codename: schema.deployments.codename})
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .where(opts.exceptDeploymentId ? ne(schema.deployments.id, opts.exceptDeploymentId) : undefined)
  const aliases = await db
    .select({hostname: schema.domainAliases.hostname})
    .from(schema.domainAliases)
    .where(opts.exceptDeploymentId ? ne(schema.domainAliases.deploymentId, opts.exceptDeploymentId) : undefined)
  const sites = await db
    .select({hostnames: schema.sites.hostnames, code: schema.sites.code})
    .from(schema.sites)
    .where(opts.exceptSiteId ? ne(schema.sites.id, opts.exceptSiteId) : undefined)
  for (const h of hosts) {
    const owner = links.find((l) => l.hostnames.includes(h))
    const site = sites.find((l) => l.hostnames.includes(h))
    if (owner) fail(h, `${h} is already used by ${owner.codename}`)
    else if (site) fail(h, `${h} is already used by the site ${site.code}`)
    else if (aliases.some((a) => a.hostname === h)) fail(h, `${h} is already a custom domain of another deployment`)
  }

  // Sites a server already serves itself (nginx, as its agent reports). They may have no DNS record of their own (a
  // wildcard record covers them), so the DNS check below wouldn't see them, and publishing the name takes it over.
  const servers = await db.select({name: schema.servers.name, inventory: schema.servers.inventory}).from(schema.servers)
  for (const h of hosts) {
    for (const s of servers) {
      const site = (s.inventory?.nginx ?? []).find((n) => n.serverNames.includes(h))
      if (site) {
        note(h, `served by nginx on ${s.name} (${site.file})`)
        break
      }
    }
  }

  // DNS: records with that name already in the zone, and records that point at it.
  const zoned = hosts.filter((h) => inZone(h, opts.zone.domain))
  if (zoned.length) {
    try {
      const records = await (await zoneDns(opts.zone)).records(opts.zone.domain)
      for (const h of zoned) {
        const name = relativeName(h, opts.zone.domain)
        const pointing = records.filter((r) => recordTarget(r) === h)
        if (pointing.length)
          fail(
            h,
            `${h} is the target of ${pointing.map((r) => `${r.type} ${r.name === '@' ? opts.zone.domain : r.name}`).join(', ')}, which a tunnel can't carry; use another name`,
          )
        const own = records.filter((r) => r.name === name)
        const addr = own.filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type))
        // At the zone itself a CNAME sits next to its NS, MX and TXT records (Cloudflare flattens it); anywhere else
        // it can't share its name.
        const other = name === '@' ? [] : own.filter((r) => !['A', 'AAAA', 'CNAME'].includes(r.type))
        if (other.length) fail(h, `${h} already has DNS records (${other.map((r) => `${r.type} ${r.data}`).join(', ')})`)
        if (addr.length) note(h, `DNS ${addr.map((r) => `${r.type} ${r.data}`).join(', ')}`)
      }
    } catch (e) {
      problems.push(`Couldn't read ${opts.zone.domain}'s DNS records to check: ${(e as Error).message}`)
    }
  }

  if (opts.server.kind === 'local')
    for (const h of hosts) {
      const l = label(h)
      const clash = l && (await nameClash(l))
      if (clash) fail(h, `${l} would clash with the tunnel ${clash}`)
    }

  const takeOver: TakeOver[] = []
  for (const [h, now] of soft) {
    if (hard.has(h)) problems.push(`${h} is also ${now.join(' and ')}`)
    else takeOver.push({hostname: h, now})
  }
  return {problems, takeOver}
}

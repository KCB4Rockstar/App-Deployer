// An app deployment's hostnames: one level under the base zone (Cloudflare's free certificate only covers
// *.fellaguy.in), from a main name chosen when it's deployed. The app's first web component gets the main name
// itself (shop.fellaguy.in); the others <main>-<prefix> (shop-api.fellaguy.in); workers none. Before a deploy the
// names are checked: valid, not already in DNS, not used by another deployment or tunnel.
import {eq, ne} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {zoneDns} from '../providers/dns.ts'
import {nameClash, tunnelSettings} from './tunnels.ts'
import {cloudflareBaseZone} from './cftunnel.ts'

import {LABEL} from './hostnameLabels.ts'
export {LABEL, appLabels} from './hostnameLabels.ts'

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

/**
 * What's wrong with using these hostnames (empty: they fit). `exceptDeploymentId`: a deployment whose own names
 * don't count (when adding a component to it).
 */
export async function hostnameProblems(
  hosts: string[],
  opts: {zone: {domain: string; providerId: string}; server: {kind: string}; exceptDeploymentId?: string},
): Promise<string[]> {
  const problems: string[] = []
  const labels = hosts.map((h) => h.split('.')[0]!)
  for (const [i, l] of labels.entries())
    if (!LABEL.test(l)) problems.push(`${hosts[i]}: "${l}" isn't a valid name (letters, digits and dashes, up to 63, no dash at either end)`)

  // Another deployment's hostnames or domain aliases.
  const links = await db
    .select({hostnames: schema.deploymentComponents.hostnames, codename: schema.clients.codename})
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(opts.exceptDeploymentId ? ne(schema.deployments.id, opts.exceptDeploymentId) : undefined)
  const aliases = await db
    .select({hostname: schema.domainAliases.hostname})
    .from(schema.domainAliases)
    .where(opts.exceptDeploymentId ? ne(schema.domainAliases.deploymentId, opts.exceptDeploymentId) : undefined)
  for (const h of hosts) {
    const owner = links.find((l) => l.hostnames.includes(h))
    if (owner) problems.push(`${h} is already used by ${owner.codename}`)
    else if (aliases.some((a) => a.hostname === h)) problems.push(`${h} is already a custom domain of another deployment`)
  }

  // Sites a server already serves itself (nginx, as its agent reports). They may have no DNS record of their own (a
  // wildcard record covers them), so the DNS check below wouldn't see them, and publishing the name would take it over.
  const servers = await db.select({name: schema.servers.name, inventory: schema.servers.inventory}).from(schema.servers)
  for (const h of hosts) {
    for (const s of servers) {
      const site = (s.inventory?.nginx ?? []).find((n) => n.serverNames.includes(h))
      if (site) {
        problems.push(`${h} is already served by nginx on ${s.name} (${site.file})`)
        break
      }
    }
  }

  // DNS: a record of any type with that name already in the zone.
  const inZone = hosts.filter((h) => h.endsWith('.' + opts.zone.domain))
  if (inZone.length) {
    try {
      const records = await (await zoneDns(opts.zone)).records(opts.zone.domain)
      for (const h of inZone) {
        const name = h.slice(0, -(opts.zone.domain.length + 1))
        const found = records.filter((r) => r.name === name)
        if (found.length) problems.push(`${h} already has a DNS record (${found.map((r) => `${r.type} ${r.data}`).join(', ')})`)
      }
    } catch (e) {
      problems.push(`Couldn't read ${opts.zone.domain}'s DNS records to check: ${(e as Error).message}`)
    }
  }

  if (opts.server.kind === 'local')
    for (const l of labels) {
      const clash = await nameClash(l)
      if (clash) problems.push(`${l} would clash with the tunnel ${clash}`)
    }
  return problems
}

// Custom domains: a client's own hostname (admin.clientdomain.com) served next to its base-domain one. The dashboard
// can't change the client's DNS, so it says which record to add, checks it against public resolvers, and only then
// adds the name to the component's hostnames. Caddy issues the certificate on the next deploy, so a name that
// doesn't point here yet never causes failed certificate attempts.
import {Resolver} from 'node:dns/promises'
import {and, eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import type {DomainCheck} from '../db/schema.ts'
import {type Job, JobError} from './jobs.ts'
import {baseZone, deployComponent, loadDeployment, refreshBackend, refreshFrontends} from './deployments.ts'
import {isCloudflare} from './helpers.ts'

export const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** Public resolvers, so the answer is what Let's Encrypt and visitors see rather than a local cache. */
const resolver = new Resolver({timeout: 4000, tries: 2})
resolver.setServers(['1.1.1.1', '8.8.8.8'])

const strip = (h: string) => h.toLowerCase().replace(/\.$/, '')


/** The component's base-domain hostname: what a custom domain should CNAME to. */
export function canonicalHost(hostnames: string[], zone: string) {
  return hostnames.find((h) => h.endsWith('.' + zone)) ?? null
}

/** Asks public DNS where a hostname goes and whether that's this server. */
export async function checkDns(hostname: string, serverIp: string, canonical: string | null): Promise<DomainCheck> {
  const at = new Date().toISOString()
  const none = (e: NodeJS.ErrnoException): string[] => {
    if (e.code === 'ENODATA' || e.code === 'ENOTFOUND') return []
    throw e
  }
  let cname: string[], v4: string[], v6: string[]
  try {
    ;[cname, v4, v6] = await Promise.all([
      resolver.resolveCname(hostname).catch(none),
      resolver.resolve4(hostname).catch(none),
      resolver.resolve6(hostname).catch(none),
    ])
  } catch (e) {
    return {at, ok: false, via: null, message: `DNS lookup failed (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); try again in a minute`}
  }
  const viaCname = !!canonical && cname.some((c) => strip(c) === canonical)
  if (!v4.length) return {at, ok: false, via: null, message: `${hostname} has no DNS record yet`}
  if (!v4.includes(serverIp) && v4.every(isCloudflare))
    return {
      at,
      ok: false,
      via: null,
      message: `${hostname} goes through Cloudflare's proxy. In Cloudflare, add the record (or edit the existing one) and set its proxy status to "DNS only" (grey cloud), so the server can get its own certificate`,
    }
  if (!v4.includes(serverIp))
    return {
      at,
      ok: false,
      via: null,
      message: `${hostname} points to ${v4.join(', ')}${cname.length ? ` (via ${cname.map(strip).join(', ')})` : ''}, not this server (${serverIp})`,
    }
  if (v4.length > 1) return {at, ok: false, via: null, message: `${hostname} points to several addresses (${v4.join(', ')}); only ${serverIp} should be there`}
  if (v6.length) return {at, ok: false, via: null, message: `${hostname} also has an IPv6 (AAAA) record, ${v6.join(', ')}; remove it, as the server doesn't answer there`}
  return {
    at,
    ok: true,
    via: viaCname ? 'cname' : 'a',
    message: viaCname
      ? `Points here through ${canonical}`
      : `Points straight at ${serverIp}. A CNAME to ${canonical} would follow the deployment if it moves server; with this A record you'd change it by hand.`,
  }
}

async function loadAlias(aliasId: string) {
  const [row] = await db
    .select({alias: schema.domainAliases, component: schema.components})
    .from(schema.domainAliases)
    .innerJoin(schema.components, eq(schema.components.id, schema.domainAliases.componentId))
    .where(eq(schema.domainAliases.id, aliasId))
  if (!row) throw new JobError('That domain is no longer on this deployment')
  return row
}

async function setHostnames(deploymentId: string, componentId: string, hostnames: string[]) {
  await db
    .update(schema.deploymentComponents)
    .set({hostnames})
    .where(and(eq(schema.deploymentComponents.deploymentId, deploymentId), eq(schema.deploymentComponents.componentId, componentId)))
}

/**
 * Redeploys the component at its version (Caddy then serves the new name list). For a frontend, the backend too,
 * so it accepts calls from the name; for the backend, the frontends too, so their config.json points pages on the
 * same domain at it (the session cookie only goes to an API on the page's own site).
 */
async function redeploy(job: Job, deploymentId: string, componentKey: string, kind: string, hostname: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const c = d.components.find((x) => x.component.key === componentKey)
  if (!c?.link.version) {
    await job.log(`${c?.component.name ?? componentKey} isn't deployed yet; the name is used from its first deploy`)
    return
  }
  await deployComponent(job, deploymentId, componentKey, c.link.version, by)
  if (kind !== 'api') await refreshBackend(job, deploymentId, `Letting the backend accept calls from ${hostname}`, by)
  else await refreshFrontends(job, deploymentId, `Pointing the frontends' pages on the same domain at ${hostname}`, by)
}

/** Checks the alias's DNS once more, then serves it: adds it to the hostnames and redeploys. Undone if that fails. */
export async function connectAlias(job: Job, aliasId: string, by: string) {
  const {alias, component} = await loadAlias(aliasId)
  const d = await loadDeployment(alias.deploymentId)
  const link = d.components.find((c) => c.component.id === component.id)?.link
  if (!link) throw new JobError(`${component.name} isn't part of this deployment`)
  if (!d.server.publicIp) throw new JobError(`${d.server.name} has no public IP`)
  const zone = await baseZone()
  await job.log(`## Connecting ${alias.hostname} to ${component.name} of ${d.client.codename}`)

  const check = await checkDns(alias.hostname, d.server.publicIp, canonicalHost(link.hostnames, zone.domain))
  await db.update(schema.domainAliases).set({lastCheck: check}).where(eq(schema.domainAliases.id, alias.id))
  await job.log(`DNS: ${check.message}`)
  if (!check.ok) throw new JobError(`${alias.hostname} doesn't point at ${d.server.name} yet, so it wasn't connected`)

  const before = link.hostnames
  if (!before.includes(alias.hostname)) await setHostnames(alias.deploymentId, component.id, [...before, alias.hostname])
  try {
    await redeploy(job, alias.deploymentId, component.key, component.kind, alias.hostname, by)
  } catch (e) {
    await setHostnames(alias.deploymentId, component.id, before)
    throw e
  }
  await db.update(schema.domainAliases).set({status: 'active', activatedAt: new Date()}).where(eq(schema.domainAliases.id, alias.id))
  await job.log(`\n✓ https://${alias.hostname} is served. Its certificate is issued on the first visit, which can take a few seconds.`)
}

/** Stops serving the alias and forgets it. The client's DNS record is theirs to remove. */
export async function disconnectAlias(job: Job, aliasId: string, by: string) {
  const {alias, component} = await loadAlias(aliasId)
  const d = await loadDeployment(alias.deploymentId)
  const link = d.components.find((c) => c.component.id === component.id)?.link
  await job.log(`## Removing ${alias.hostname} from ${component.name} of ${d.client.codename}`)
  if (link?.hostnames.includes(alias.hostname)) {
    if (link.hostnames.length === 1) throw new JobError(`${alias.hostname} is ${component.name}'s only hostname, so it can't be removed`)
    await setHostnames(alias.deploymentId, component.id, link.hostnames.filter((h) => h !== alias.hostname))
    try {
      await redeploy(job, alias.deploymentId, component.key, component.kind, alias.hostname, by)
    } catch (e) {
      await setHostnames(alias.deploymentId, component.id, link.hostnames)
      throw e
    }
  }
  await db.delete(schema.domainAliases).where(eq(schema.domainAliases.id, alias.id))
  await job.log(`\n✓ ${alias.hostname} is no longer served. Remove its DNS record at the domain's DNS provider when convenient.`)
}

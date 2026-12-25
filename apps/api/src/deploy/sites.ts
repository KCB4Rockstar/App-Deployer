// Uploaded static sites (agent 0.43.1): a zip from the browser, served by Caddy on a server from disk under one
// hostname (<name>.<zone>, or the zone itself). A deploy unpacks a new release on the server (r1, r2, …); going back
// points the route at the release before, still there. Hostnames go through the same checks as deployments'
// (deploy/hostnames.ts) and are published the same way: a local server's Cloudflare Tunnel, or an A record for a
// cloud server.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {zoneDns} from '../providers/dns.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected} from '../agent/hub.ts'
import {JobError, type Job} from './jobs.ts'
import {baseZone, dnsJobError, ensureDns} from './deployments.ts'
import {applyCloudflareTunnel, cloudflareBaseZone} from './cftunnel.ts'
import {agentDownload, dropUpload, finishedUpload} from './siteUploads.ts'

/** 0.43.0 wanted the zip's whole URL and refused it when it reached the dashboard another way. */
export const SITES_AGENT_SINCE = '0.43.1'

type Server = typeof schema.servers.$inferSelect
export type Site = typeof schema.sites.$inferSelect

/** Why a site can't go on this server now, or null. */
export async function siteServerProblem(server: Server) {
  if (!isConnected(server.id)) return `${server.name}'s agent isn't connected`
  if (compareVersions(server.agentVersion ?? '0', SITES_AGENT_SINCE) < 0) return `${server.name} needs agent ${SITES_AGENT_SINCE} or later (update it on its page)`
  if (server.kind === 'local' && !(await cloudflareBaseZone())) return `${server.name} is a local server, and sites on one are published through Cloudflare Tunnel, which needs the base zone on Cloudflare`
  if (server.kind !== 'local' && !server.publicIp) return `${server.name} has no public IP for the site's DNS record`
  return null
}

/** The site's hostnames go under the base zone. */
export async function siteZone() {
  const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
  return zone ?? null
}

/** A free short name for a new site, from its subdomain. */
export async function siteCode(label: string, name: string) {
  const from = label === '@' ? name : label
  let base = from
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 28)
  if (base.length < 2) base = `site-${base}`.replace(/-$/, '') || 'site'
  const taken = new Set((await db.select({code: schema.sites.code}).from(schema.sites)).map((r) => r.code))
  let code = base
  for (let n = 2; taken.has(code); n++) code = `${base}-${n}`
  return code
}

async function publish(job: Job, server: Server, hosts: string[]) {
  if (server.kind === 'local') {
    await job.log('\n### Tunnel')
    await applyCloudflareTunnel(job, server.id)
  } else {
    await job.log('\n### DNS')
    await ensureDns(job, hosts, server.publicIp!)
  }
}

export type SiteRelease = {uploadId?: string; userId: string; root?: string; entry: string; spa: boolean; release?: string}

/**
 * Deploys a release of the site: a new one from an upload (unpacked on the server), or one already there (going
 * back, or new settings for the one served now). The first deploy also publishes the hostnames.
 */
export async function deploySiteJob(job: Job, siteId: string, r: SiteRelease) {
  const [site] = await db.select().from(schema.sites).where(eq(schema.sites.id, siteId))
  if (!site) throw new JobError('The site is gone')
  const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, site.serverId))
  if (!server) throw new JobError('Its server is gone')
  const first = !site.release
  const fresh = !!r.uploadId
  const release = fresh ? `r${site.uploads + 1}` : r.release!
  await db.update(schema.sites).set({status: 'deploying'}).where(eq(schema.sites.id, siteId))
  try {
    await job.log(`## ${fresh ? `Deploying ${release}` : `Serving ${release}`} of ${site.code} on ${server.name}`)
    const download = fresh ? agentDownload(finishedUpload(r.uploadId!, r.userId)) : null
    await job.agent(
      'deploySite',
      {deploySite: {code: site.code, release, root: r.root ?? '', entry: r.entry, spa: r.spa, hostnames: site.hostnames, ...(download ?? {})}},
      90 * 60_000,
    )
    await db
      .update(schema.sites)
      .set({
        release,
        previousRelease: release === site.release ? site.previousRelease : site.release,
        uploads: fresh ? site.uploads + 1 : site.uploads,
        entry: r.entry,
        spa: r.spa,
        status: 'live',
        deployedAt: new Date(),
      })
      .where(eq(schema.sites.id, siteId))
    if (first) await publish(job, server, site.hostnames)
    await job.log(`\nhttps://${site.hostnames[0]} serves ${release}.`)
  } catch (e) {
    await db
      .update(schema.sites)
      .set({status: site.release ? 'live' : 'failed'})
      .where(eq(schema.sites.id, siteId))
    throw e
  } finally {
    if (r.uploadId) await dropUpload(r.uploadId)
  }
}

/** Takes a site off its server (route and files), its DNS record or tunnel name, and the row. */
export async function removeSiteJob(job: Job, siteId: string) {
  const [site] = await db.select().from(schema.sites).where(eq(schema.sites.id, siteId))
  if (!site) throw new JobError('The site is gone')
  const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, site.serverId))
  if (!server) throw new JobError('Its server is gone')
  await db.update(schema.sites).set({status: 'removing'}).where(eq(schema.sites.id, siteId))
  await job.log(`## Removing ${site.code} from ${server.name}`)
  try {
    await job.agent('removeSite', {removeSite: {code: site.code}}, 10 * 60_000)
  } catch (e) {
    await db.update(schema.sites).set({status: site.release ? 'live' : 'failed'}).where(eq(schema.sites.id, siteId))
    throw e
  }
  await db.delete(schema.sites).where(eq(schema.sites.id, siteId))
  if (server.kind === 'local') {
    await job.log('\n### Tunnel')
    await applyCloudflareTunnel(job, server.id).catch((e: Error) => job.log(`! Couldn't take ${site.hostnames.join(', ')} off the tunnel: ${e.message}`))
  } else if (server.publicIp) {
    await job.log('\n### DNS')
    const zone = await baseZone()
    const dns = await zoneDns(zone)
    const records = await dns.records(zone.domain).catch(dnsJobError)
    for (const host of site.hostnames) {
      const name = host === zone.domain ? '@' : host.endsWith('.' + zone.domain) ? host.slice(0, -(zone.domain.length + 1)) : null
      if (!name) continue
      for (const rec of records.filter((x) => x.name === name && x.type === 'A' && x.data === server.publicIp)) {
        await dns.remove(zone.domain, rec.id).catch(dnsJobError)
        await job.log(`Deleted DNS ${host} → ${rec.data}`)
      }
    }
  }
  await job.log(`\n${site.code} is removed.`)
}

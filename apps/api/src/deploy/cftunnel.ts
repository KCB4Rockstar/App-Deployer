// Cloudflare Tunnel for local servers, used when the base zone is on a Cloudflare account (otherwise local servers use
// the frp tunnel, tunnels.ts). Each local server gets one remotely managed tunnel. Its ingress rules send every app
// hostname on that server to the machine's local Caddy (127.0.0.1:8090), which routes by hostname; each hostname gets a
// proxied CNAME to <tunnel id>.cfargotunnel.com in the base zone. The agent only runs cloudflared with the tunnel's
// token. applyCloudflareTunnel publishes the server's whole list every time, so it's safe to run again.
import {and, eq, ne} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {cloudflare, cloudflareWrite, CloudflareError} from '../providers/cloudflare.ts'
import {zoneDns, DnsPermissionError} from '../providers/dns.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {LOCAL_CADDY_PORT} from './tunnels.ts'
import {inZone, recordTarget, relativeName} from './hostnameLabels.ts'
import {dnsJobError} from './deployments.ts'

export const CF_TUNNEL_AGENT_SINCE = '0.35.1'
// A function, not a constant: tunnels.ts may still be loading when this module is (an import cycle through jobs).
const service = () => `http://127.0.0.1:${LOCAL_CADDY_PORT}`
const TUNNEL_PERMISSION = 'Account → Cloudflare Tunnel → Edit'
export const tunnelTarget = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`

/** The base zone, when it's on a Cloudflare account: then local servers publish through Cloudflare Tunnel. */
export async function cloudflareBaseZone() {
  const [row] = await db
    .select({zone: schema.dnsZones, kind: schema.providers.kind})
    .from(schema.dnsZones)
    .innerJoin(schema.providers, eq(schema.providers.id, schema.dnsZones.providerId))
    .where(eq(schema.dnsZones.role, 'base'))
  return row?.kind === 'cloudflare' ? row.zone : null
}

/** Cloudflare's own errors for tunnel calls, with what to add to the token when it isn't allowed. */
function tunnelError(e: unknown): never {
  if (e instanceof CloudflareError && (e.status === 401 || e.status === 403))
    throw new JobError(`The Cloudflare token isn't allowed to manage tunnels. Add ${TUNNEL_PERMISSION} to it (Settings → Providers → Replace token).`)
  throw e
}

// ---- cloudflared releases: the latest, its Linux binaries and their sha256 as GitHub lists them. Kept for 6 hours.

type Release = {version: string; at: number; assets: Map<string, {url: string; sha256: string}>}
let release: Release | null = null

export async function cloudflaredRelease(arch: string) {
  if (!release || Date.now() - release.at > 6 * 3600_000) {
    const res = await fetch('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', {
      headers: {Accept: 'application/vnd.github+json', 'User-Agent': 'app-deployer'},
      signal: AbortSignal.timeout(20_000),
    }).catch((e) => {
      throw new JobError(`Couldn't read cloudflared's latest release from GitHub: ${e}`)
    })
    if (!res.ok) throw new JobError(`Couldn't read cloudflared's latest release from GitHub: ${res.status}`)
    const body = (await res.json()) as {tag_name: string; assets: {name: string; browser_download_url: string; digest?: string | null}[]}
    if (!/^\d{4}\.\d{1,2}\.\d{1,3}$/.test(body.tag_name)) throw new JobError(`Unexpected cloudflared release tag ${body.tag_name}`)
    const assets = new Map<string, {url: string; sha256: string}>()
    for (const a of body.assets) {
      const m = /^cloudflared-linux-(amd64|arm64)$/.exec(a.name)
      const sha = /^sha256:([0-9a-f]{64})$/.exec(a.digest ?? '')
      if (m && sha) assets.set(m[1]!, {url: a.browser_download_url, sha256: sha[1]!})
    }
    release = {version: body.tag_name, at: Date.now(), assets}
  }
  const a = release.assets.get(arch)
  if (!a) throw new JobError(`cloudflared ${release.version} has no Linux build with a checksum for ${arch}`)
  return {version: release.version, ...a}
}

/** Every app hostname under the base zone of deployments and uploaded sites on a server (VEC's tunnel names are frp's). */
export async function serverAppHostnames(serverId: string, zoneDomain: string) {
  const rows = await db
    .select({hostnames: schema.deploymentComponents.hostnames})
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .where(eq(schema.deployments.serverId, serverId))
  // Uploaded static sites on the server are served by the same Caddy.
  const sites = await db.select({hostnames: schema.sites.hostnames}).from(schema.sites).where(eq(schema.sites.serverId, serverId))
  return [...new Set([...rows, ...sites].flatMap((r) => r.hostnames).filter((h) => inZone(h, zoneDomain)))].sort()
}

/** Hostnames deployments and sites on a server were allowed to take over (their existing records replaced, see hostnames.ts). */
async function serverTakeOvers(serverId: string) {
  const rows = await db.select({takeOver: schema.deployments.takeOver}).from(schema.deployments).where(eq(schema.deployments.serverId, serverId))
  const sites = await db.select({takeOver: schema.sites.takeOver}).from(schema.sites).where(eq(schema.sites.serverId, serverId))
  return new Set([...rows, ...sites].flatMap((r) => r.takeOver))
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'server'

/** The server's tunnel row, creating the tunnel at Cloudflare (or finding one made by an earlier run) if needed. */
async function serverTunnel(job: Job, server: {id: string; name: string}, providerId: string, token: string, accountId: string) {
  const [row] = await db.select().from(schema.cloudflareTunnels).where(eq(schema.cloudflareTunnels.serverId, server.id))
  if (row) return row
  const name = `deployer-${slug(server.name)}-${server.id.slice(0, 8)}`
  let tunnel = await cloudflare.findTunnel(token, accountId, name).catch(tunnelError)
  if (tunnel) await job.log(`Using the existing tunnel ${name}`)
  else {
    tunnel = await cloudflareWrite.createTunnel(token, accountId, name).catch(tunnelError)
    await job.log(`Created the tunnel ${name}`)
  }
  const runToken = await cloudflare.tunnelToken(token, accountId, tunnel.id).catch(tunnelError)
  const [made] = await db
    .insert(schema.cloudflareTunnels)
    .values({serverId: server.id, providerId, accountId, tunnelId: tunnel.id, name, tokenEnc: encryptSecret(runToken)})
    .returning()
  return made!
}

/**
 * Publishes every app hostname of a server through its Cloudflare Tunnel: the ingress rules, a proxied CNAME per
 * hostname, CNAMEs of hostnames no longer there taken off, then cloudflared on the machine. An existing A/AAAA/CNAME
 * record is replaced only for a name its deployment was allowed to take over (and nothing points at it); otherwise it
 * is left alone and fails the step. No hostnames left: cloudflared is stopped; the tunnel stays.
 */
export async function applyCloudflareTunnel(job: Job, serverId: string) {
  const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, serverId))
  if (!server) throw new JobError('Server not found')
  if (!server.agentVersion || compareVersions(server.agentVersion, CF_TUNNEL_AGENT_SINCE) < 0)
    throw new JobError(`Cloudflare Tunnel needs agent ${CF_TUNNEL_AGENT_SINCE} or later on ${server.name}. Update its agent first.`)
  const arch = server.facts?.arch
  if (arch !== 'amd64' && arch !== 'arm64') throw new JobError(`No cloudflared build for ${arch ?? 'this architecture'}`)
  const zone = await cloudflareBaseZone()
  if (!zone) throw new JobError('Cloudflare Tunnel needs the base zone on a Cloudflare account (Settings → Providers)')
  const [provider] = await db.select().from(schema.providers).where(eq(schema.providers.id, zone.providerId))
  if (!provider?.credentialsEnc) throw new JobError(`${provider?.name ?? 'The base zone’s account'} has no API token`)
  const token = decryptSecret(provider.credentialsEnc)
  const accountId = (await cloudflare.zone(token, zone.domain).catch(dnsJobError)).account.id

  const row = await serverTunnel(job, server, provider.id, token, accountId)
  const target = tunnelTarget(row.tunnelId)
  const hosts = await serverAppHostnames(serverId, zone.domain)

  await cloudflareWrite
    .setTunnelIngress(token, row.accountId, row.tunnelId, [...hosts.map((hostname) => ({hostname, service: service()})), {service: 'http_status:404'}])
    .catch(tunnelError)
  await job.log(hosts.length ? `Tunnel ${row.name}: ${hosts.join(', ')} → local Caddy` : `Tunnel ${row.name}: no hostnames`)

  const dns = await zoneDns(zone)
  const records = await dns.records(zone.domain).catch(dnsJobError)
  const rel = (h: string) => relativeName(h, zone.domain)
  const takeOvers = await serverTakeOvers(serverId)
  for (const h of hosts) {
    const same = records.filter((r) => r.name === rel(h) && ['A', 'AAAA', 'CNAME'].includes(r.type))
    const ours = same.length === 1 && same[0]!.type === 'CNAME' && same[0]!.data === target ? same[0]! : null
    if (ours) {
      if (!ours.proxied) await dns.update(zone.domain, ours.id, {proxied: true}).catch(dnsJobError)
      continue
    }
    if (same.length) {
      const was = same.map((r) => `${r.type} ${r.data}${r.proxied ? ' (proxied)' : ''}`).join(', ')
      const pointing = records.filter((r) => recordTarget(r) === h)
      if (!takeOvers.has(h) || pointing.length)
        throw new JobError(`DNS ${h} already points to ${was}${pointing.length ? `, and ${pointing.map((r) => `${r.type} ${r.name}`).join(', ')} points at it` : ''}; not changing it`)
      // Taken over: the old records go (logged, to put back by hand if wanted), then the tunnel's CNAME.
      for (const r of same) await dns.remove(zone.domain, r.id).catch(dnsJobError)
      await job.log(`Took over ${h}: removed its DNS ${was}`)
    }
    await dns.create(zone.domain, {type: 'CNAME', name: rel(h), data: target, ttl: 1, proxied: true}).catch((e) => {
      throw e instanceof DnsPermissionError ? new JobError(e.message) : e
    })
    await job.log(`Created DNS ${h} → tunnel`)
  }
  for (const h of row.hostnames.filter((h) => !hosts.includes(h) && inZone(h, zone.domain))) {
    for (const r of records.filter((r) => r.name === rel(h) && r.type === 'CNAME' && r.data === target)) {
      await dns.remove(zone.domain, r.id).catch(dnsJobError)
      await job.log(`Deleted DNS ${h}`)
    }
  }

  // cloudflared runs while the server has hostnames, and is stopped when its last one goes.
  if (hosts.length || row.hostnames.length) {
    const r = await cloudflaredRelease(arch)
    const runToken = hosts.length ? decryptSecret(row.tokenEnc) : null
    await job.agentOn(serverId, 'applyCloudflared', {applyCloudflared: {version: r.version, url: r.url, sha256: r.sha256, token: runToken}}, 10 * 60_000)
  }
  await db.update(schema.cloudflareTunnels).set({hostnames: hosts, appliedAt: new Date()}).where(eq(schema.cloudflareTunnels.id, row.id))
  for (const h of hosts) await job.log(`Published https://${h}`)
}

/** A server's tunnel as the dashboard last applied it (no token). */
export async function cloudflareTunnelOf(serverId: string) {
  const [row] = await db
    .select({
      name: schema.cloudflareTunnels.name,
      tunnelId: schema.cloudflareTunnels.tunnelId,
      accountId: schema.cloudflareTunnels.accountId,
      providerId: schema.cloudflareTunnels.providerId,
      hostnames: schema.cloudflareTunnels.hostnames,
      appliedAt: schema.cloudflareTunnels.appliedAt,
    })
    .from(schema.cloudflareTunnels)
    .where(eq(schema.cloudflareTunnels.serverId, serverId))
  return row ?? null
}

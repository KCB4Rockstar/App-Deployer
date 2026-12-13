// Local network access for a client on a machine at its site: once it runs in containers, Caddy serves its admin and
// backend on the same ports of the machine's network that nginx and pm2 used (1000 and 3015, say), so people on the
// site's network keep their addresses. The agent takes the ports over from nginx's sites (kept, and put back when it's
// turned off) and keeps them on the live release at every deploy; see the agent's lan.go.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import type {LanAccessSettings} from '../db/schema.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {deploymentEnv, loadDeployment} from './deployments.ts'
import {vecAppId} from '../apps.ts'

export const LAN_AGENT_SINCE = '0.18.0'

type Deployment = Awaited<ReturnType<typeof loadDeployment>>

/** Every address the admin may be opened at on the site's network, with the machine itself. */
function pageHosts(s: LanAccessSettings) {
  return [...new Set([...s.addresses, 'localhost', '127.0.0.1'])]
}

/** Ports given for components this deployment has. */
export function lanPorts(d: Pick<Deployment, 'components'>, s: LanAccessSettings) {
  const keys = new Set(d.components.map((c) => c.component.key))
  return Object.fromEntries(Object.entries(s.ports).filter(([k]) => keys.has(k)))
}

/** The backend's port on the local network, if it has one. */
function apiPort(d: Pick<Deployment, 'components'>, s: LanAccessSettings) {
  const api = d.components.find((c) => c.component.kind === 'api')
  return api ? lanPorts(d, s)[api.component.key] : undefined
}

/** Whether the client is served on its site's network (settings with at least one port it has). */
export function lanOn(d: Pick<Deployment, 'components' | 'deployment'>) {
  const s = d.deployment.lanAccess
  return !!s && Object.keys(lanPorts(d, s)).length > 0
}

/**
 * Origins the backend must accept (CORS) for frontends opened on the local network: http://<address>:<port>, for
 * backends older than CORS_SAME_HOST (which accepts any page on the API's own host, whatever its address or name).
 */
export function lanOrigins(d: Pick<Deployment, 'components' | 'deployment'>): string[] {
  const s = d.deployment.lanAccess
  if (!s || !lanOn(d)) return []
  const ports = lanPorts(d, s)
  const fronts = d.components.filter((c) => c.component.kind !== 'api' && ports[c.component.key])
  return fronts.flatMap((c) => pageHosts(s).map((h) => `http://${h}:${ports[c.component.key]}`))
}

/**
 * config.json for the admin opened on the local network: it calls the backend on the same machine's local port.
 * lanApiPort (newer admins) makes it use whatever host the page was opened at, so any IP or
 * .local name works; apiUrls lists the known addresses for older admins.
 */
function lanSiteConfig(d: Deployment, env: Record<string, string>, s: LanAccessSettings) {
  const port = apiPort(d, s)
  if (!port) return undefined
  const urls = Object.fromEntries(pageHosts(s).map((h) => [h, `http://${h}:${port}`]))
  return {
    apiUrl: `http://${s.addresses[0] ?? '127.0.0.1'}:${port}`,
    apiUrls: JSON.stringify(urls),
    lanApiPort: String(port),
    adminTitle: env.ADMIN_TITLE || d.client.displayName,
    loginTitle: env.ADMIN_LOGIN_PAGE_TITLE || d.client.displayName,
  }
}

export function lanAgentProblem(d: Pick<Deployment, 'server'>) {
  if (compareVersions(d.server.agentVersion ?? '0', LAN_AGENT_SINCE) < 0)
    return `Local network access needs agent ${LAN_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`
  return null
}

/** Where the agent keeps a deployment's local access: the codename for VEC, <codename>.<app> for another app (agents from 0.31.0). */
export async function lanKey(d: Pick<Deployment, 'client' | 'deployment'>) {
  if (d.deployment.appId === (await vecAppId())) return undefined
  const [app] = await db.select({key: schema.apps.key}).from(schema.apps).where(eq(schema.apps.id, d.deployment.appId))
  return `${d.client.codename}.${app!.key}`
}

/** Serves the client on its local network ports, as its settings say (or turns that off when there are none). */
export async function applyLan(job: Job, deploymentId: string) {
  const d = await loadDeployment(deploymentId)
  const s = d.deployment.lanAccess
  await job.log('\n### Local network access')
  if (!s || !lanOn(d)) return disableLan(job, deploymentId)
  const problem = lanAgentProblem(d)
  if (problem) throw new JobError(problem)
  const ports = lanPorts(d, s)
  const key = await lanKey(d)
  const siteConfig = key ? undefined : lanSiteConfig(d, await deploymentEnv(deploymentId), s)
  await job.agent('lanAccess', {lanAccess: {code: d.client.codename, key, action: 'enable', ports, siteConfig}}, 10 * 60_000)
  for (const [key, port] of Object.entries(ports)) {
    const name = d.components.find((c) => c.component.key === key)?.component.name ?? key
    await job.log(`${name}: ${s.addresses.map((a) => `http://${a}:${port}`).join(', ') || `port ${port} on any of the machine's addresses`}`)
  }
}

/** Gives the local network ports back to what had them (nginx's sites). Nothing to do on an agent that never had them. */
export async function disableLan(job: Job, deploymentId: string) {
  const d = await loadDeployment(deploymentId)
  if (lanAgentProblem(d)) return
  await job.agent('lanAccess', {lanAccess: {code: d.client.codename, key: await lanKey(d), action: 'disable'}}, 3 * 60_000)
}

/** Suggested settings for a local migration: the ports its tunnel published (nginx's admin port, pm2's backend port). */
export async function suggestedLan(m: {tunnelId: string | null; deploymentId: string}): Promise<LanAccessSettings | null> {
  if (!m.tunnelId) return null
  const [t] = await db.select().from(schema.tunnels).where(eq(schema.tunnels.id, m.tunnelId))
  const d = await loadDeployment(m.deploymentId)
  if (!t) return null
  const ports: Record<string, number> = {}
  for (const c of d.components) {
    if (c.component.kind === 'api' && t.backendPort) ports[c.component.key] = t.backendPort
    else if (c.component.key === 'admin' && t.frontendPort && t.frontendPort !== t.backendPort) ports[c.component.key] = t.frontendPort
  }
  return {ports, addresses: suggestedAddresses(d.server.inventory)}
}

/** The machine's <hostname>.local when avahi answers it, then its private IPs. */
export function suggestedAddresses(inv: {lanAddresses?: string[]; localName?: {hostname: string; mdns: boolean}} | null | undefined) {
  const out: string[] = []
  if (inv?.localName?.mdns && /^[a-z0-9-]+$/i.test(inv.localName.hostname)) out.push(`${inv.localName.hostname.toLowerCase()}.local`)
  return [...out, ...(inv?.lanAddresses ?? [])]
}

/** An address people may use: an IPv4 address or a hostname such as varion-vec.local. */
export const LAN_ADDRESS = /^((\d{1,3}\.){3}\d{1,3}|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*)$/i

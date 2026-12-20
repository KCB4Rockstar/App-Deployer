// Local network access for a deployment on a machine at the site: Caddy also serves its components on ports of the
// machine's own network (http://<address>:<port>), so people there reach it without the internet. The agent takes
// the ports over from nginx's sites (kept, and put back when it's turned off) and keeps them on the live release at
// every deploy; see the agent's lan.go.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import type {LanAccessSettings} from '../db/schema.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {loadDeployment} from './deployments.ts'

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

/** Whether the client is served on its site's network (settings with at least one port it has). */
export function lanOn(d: Pick<Deployment, 'components' | 'deployment'>) {
  const s = d.deployment.lanAccess
  return !!s && Object.keys(lanPorts(d, s)).length > 0
}

export function lanAgentProblem(d: Pick<Deployment, 'server'>) {
  if (compareVersions(d.server.agentVersion ?? '0', LAN_AGENT_SINCE) < 0)
    return `Local network access needs agent ${LAN_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`
  return null
}

/** Where the agent keeps a deployment's local access: <codename>.<app> (agents from 0.31.0). */
export async function lanKey(d: Pick<Deployment, 'deployment'>) {
  const [app] = await db.select({key: schema.apps.key}).from(schema.apps).where(eq(schema.apps.id, d.deployment.appId))
  return `${d.deployment.codename}.${app!.key}`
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
  await job.agent('lanAccess', {lanAccess: {code: d.deployment.codename, key, action: 'enable', ports}}, 10 * 60_000)
  for (const [key, port] of Object.entries(ports)) {
    const name = d.components.find((c) => c.component.key === key)?.component.name ?? key
    await job.log(`${name}: ${s.addresses.map((a) => `http://${a}:${port}`).join(', ') || `port ${port} on any of the machine's addresses`}`)
  }
}

/** Gives the local network ports back to what had them (nginx's sites). Nothing to do on an agent that never had them. */
export async function disableLan(job: Job, deploymentId: string) {
  const d = await loadDeployment(deploymentId)
  if (lanAgentProblem(d)) return
  await job.agent('lanAccess', {lanAccess: {code: d.deployment.codename, key: await lanKey(d), action: 'disable'}}, 3 * 60_000)
}

/** The machine's <hostname>.local when avahi answers it, then its private IPs. */
export function suggestedAddresses(inv: {lanAddresses?: string[]; localName?: {hostname: string; mdns: boolean}} | null | undefined) {
  const out: string[] = []
  if (inv?.localName?.mdns && /^[a-z0-9-]+$/i.test(inv.localName.hostname)) out.push(`${inv.localName.hostname.toLowerCase()}.local`)
  return [...out, ...(inv?.lanAddresses ?? [])]
}

/** An address people may use: an IPv4 address or a hostname such as homeserver.local. */
export const LAN_ADDRESS = /^((\d{1,3}\.){3}\d{1,3}|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*)$/i

// Deploying, changing and removing a deployment's components. Each runs as a job (see jobs.ts) on the deployment's
// server, so its whole log is in one task. What an app's containers get is in appDeploy.ts.
import {isSelf, markSelfDeploy} from './selfDeploy.ts'
import {and, eq} from 'drizzle-orm'
import type {CommandArgs} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {digitalocean, digitaloceanWrite} from '../providers/digitalocean.ts'
import {DnsPermissionError, zoneDns} from '../providers/dns.ts'
import {providerToken} from '../routers/providers.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {MANAGED_KEYS, registryCredentials, sharedEnv} from './settings.ts'
import {addAppComponent, appSpec, backupBeforeAppUpdate, removeAppDeployment} from './appDeploy.ts'

/** Agents that know the deploy commands. */
export const DEPLOY_AGENT_SINCE = '0.3.0'

export const databaseNameFor = (codename: string) => `app_${codename.replace(/-/g, '_')}`

export async function baseZone() {
  const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
  if (!zone) throw new JobError('No base DNS zone is set up (Settings → Providers & DNS)')
  return zone
}

// ---- per-deployment settings

export async function deploymentEnv(deploymentId: string): Promise<Record<string, string>> {
  const rows = await db
    .select()
    .from(schema.deploymentSettings)
    .where(eq(schema.deploymentSettings.deploymentId, deploymentId))
  const own = Object.fromEntries(rows.map((r) => [r.key, decryptSecret(r.valueEnc)]))
  const shared = Object.fromEntries(Object.entries(await sharedEnv()).filter(([k]) => !MANAGED_KEYS.has(k)))
  return {...shared, ...own}
}

export async function setDeploymentSetting(deploymentId: string, key: string, value: string, secret: boolean, by: string) {
  const values = {deploymentId, key, valueEnc: encryptSecret(value), secret, updatedBy: by, updatedAt: new Date()}
  await db
    .insert(schema.deploymentSettings)
    .values(values)
    .onConflictDoUpdate({target: [schema.deploymentSettings.deploymentId, schema.deploymentSettings.key], set: values})
}

// ---- loading

export async function loadDeployment(deploymentId: string) {
  const [row] = await db
    .select({deployment: schema.deployments, client: schema.clients, server: schema.servers})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .leftJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
    .where(eq(schema.deployments.id, deploymentId))
  if (!row) throw new JobError('Deployment not found')
  if (!row.server) throw new JobError('This deployment has no server')
  const components = await db
    .select({link: schema.deploymentComponents, component: schema.components})
    .from(schema.deploymentComponents)
    .innerJoin(schema.components, eq(schema.components.id, schema.deploymentComponents.componentId))
    .where(eq(schema.deploymentComponents.deploymentId, deploymentId))
    .orderBy(schema.components.sort)
  return {...row, server: row.server, components}
}

/** Agent version a local server needs to run containers (on the machine's own network, behind the tunnel). */
export const LOCAL_CONTAINERS_SINCE = '0.13.0'

/** Why a server can't take deployments yet, or null when it can. */
type ReadinessServer = {agentVersion: string | null; kind?: 'droplet' | 'local'; inventory: typeof schema.servers.$inferSelect.inventory}

/** Why a server can't take deploys yet, with a short form for lists ("needs setup"), or null when it can. */
export function serverReadiness(server: ReadinessServer): {short: string; message: string} | null {
  const since = server.kind === 'local' ? LOCAL_CONTAINERS_SINCE : DEPLOY_AGENT_SINCE
  if (!server.agentVersion || compareVersions(server.agentVersion, since) < 0)
    return {
      short: 'needs an agent update',
      message: `The server's agent is ${server.agentVersion ?? 'unknown'}; deploying needs ${since} or later. Update it on the server's page.`,
    }
  const setup = server.inventory?.setup ?? []
  const needs = server.kind === 'local' ? ['docker', 'caddy-local'] : ['docker', 'caddy']
  const missing = needs.filter((s) => setup.find((c) => c.step === s)?.state !== 'done')
  if (missing.length) return {short: 'needs setup', message: `The server still needs setup: ${missing.join(', ')}. Run it on the server's page.`}
  return null
}

export function serverNotReady(server: ReadinessServer) {
  return serverReadiness(server)?.message ?? null
}

export const setStatus = (id: string, status: typeof schema.deployments.$inferSelect.status) =>
  db.update(schema.deployments).set({status}).where(eq(schema.deployments.id, id))

// ---- database trusted sources, DNS

/** A DNS token that isn't allowed to do something: the job fails with what to do about it. */
export const dnsJobError = (e: unknown): never => {
  throw e instanceof DnsPermissionError ? new JobError(e.message) : e
}

/** Turns a 403 from DigitalOcean (a token without write scope) into a message that says what to do. */
const forbidden = (message: string) => (e: Error) => {
  throw / 403 /.test(e.message) ? new JobError(message) : e
}

export async function allowServerOnCluster(
  job: Job,
  clusterId: string,
  server: {externalId: string | null; publicIp: string | null; name: string; providerId?: string | null},
) {
  const [cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  if (!cluster) throw new JobError('Cluster not found')
  const found = await clusterAccount(cluster)
  if (!found) {
    await job.log(`! ${cluster.name} isn't in any DigitalOcean account linked here; make sure ${server.name} is in its trusted sources`)
    return
  }
  const {token, match, providerId} = found
  // A droplet can only be a trusted source of a cluster in its own DigitalOcean account; from another account it's
  // added by its public IP.
  let serverAccount = server.providerId
  if (serverAccount === undefined && server.externalId) {
    const [s] = await db.select({p: schema.servers.providerId}).from(schema.servers).where(eq(schema.servers.externalId, server.externalId))
    serverAccount = s?.p ?? null
  }
  // A droplet registered without an account: it's in the cluster's account if that account lists it.
  const sameAccount =
    !!server.externalId &&
    (serverAccount ? serverAccount === providerId : (await digitalocean.droplets(token)).some((d) => String(d.id) === server.externalId))
  const rules = await digitaloceanWrite.firewall(token, match.id)
  if (rules.length === 0) {
    // An empty list means "open to all"; adding one rule would lock everyone else out.
    await job.log(`${cluster.name} has no trusted sources (open to all); leaving it as it is`)
    return
  }
  const has = rules.some(
    (r) => (r.type === 'droplet' && server.externalId && r.value === server.externalId) || (r.type === 'ip_addr' && r.value === server.publicIp),
  )
  if (has) {
    await job.log(`${server.name} is already a trusted source of ${cluster.name}`)
    return
  }
  const rule = sameAccount
    ? ({type: 'droplet', value: server.externalId!} as const)
    : server.publicIp
      ? ({type: 'ip_addr', value: server.publicIp} as const)
      : null
  if (!rule)
    throw new JobError(
      server.externalId
        ? `${server.name} is in another DigitalOcean account than ${cluster.name} and has no public IP to add to its trusted sources`
        : `${server.name} has neither a droplet id nor a public IP to add to ${cluster.name}'s trusted sources`,
    )
  await digitaloceanWrite.setFirewall(token, match.id, [...rules, rule]).catch(forbidden(
    `The DigitalOcean token can only read, so it can't add ${server.name} to ${cluster.name}'s trusted sources. Either add it there yourself in DigitalOcean, or replace the token in Settings → Providers & DNS with one that has database write access. Then run setup again.`,
  ))
  await job.log(
    `Added ${server.name} to ${cluster.name}'s trusted sources${rule.type === 'ip_addr' && server.externalId ? ` by its IP ${rule.value} (it's in another DigitalOcean account)` : ''} (${rules.length} → ${rules.length + 1} rules)`,
  )
}

/**
 * The DigitalOcean account a cluster is in, with the account's token and the cluster as DigitalOcean lists it. A
 * cluster added by hand has no account linked: every account is searched for its address, and the one that has it
 * is linked to it from then on.
 */
export async function clusterAccount(cluster: typeof schema.dbClusters.$inferSelect) {
  const same = (d: Awaited<ReturnType<typeof digitalocean.databases>>[number]) =>
    (!!cluster.externalId && d.id === cluster.externalId) || d.connection.host === cluster.host || d.private_connection?.host === cluster.host
  const candidates = cluster.providerId
    ? [cluster.providerId]
    : (await db.select({id: schema.providers.id}).from(schema.providers).where(eq(schema.providers.kind, 'digitalocean'))).map((p) => p.id)
  for (const providerId of candidates) {
    const {token} = await providerToken(providerId)
    const match = (await digitalocean.databases(token)).find(same)
    if (!match) continue
    if (!cluster.providerId || !cluster.externalId)
      await db.update(schema.dbClusters).set({providerId, externalId: cluster.externalId ?? match.id}).where(eq(schema.dbClusters.id, cluster.id))
    return {token, match, providerId}
  }
  return null
}

export async function ensureDns(job: Job, hostnames: string[], ip: string) {
  const zone = await baseZone()
  const dns = await zoneDns(zone)
  const records = await dns.records(zone.domain).catch(dnsJobError)
  for (const host of hostnames) {
    if (!host.endsWith('.' + zone.domain)) {
      await job.log(`! ${host} isn't under ${zone.domain}; add its DNS record yourself (A → ${ip})`)
      continue
    }
    const name = host.slice(0, -(zone.domain.length + 1))
    const same = records.filter((r) => r.name === name && ['A', 'AAAA', 'CNAME'].includes(r.type))
    if (same.some((r) => r.type === 'A' && r.data === ip) && same.length === 1) {
      await job.log(`DNS ${host} → ${ip} already exists`)
      continue
    }
    if (same.length) {
      throw new JobError(`DNS ${host} already points to ${same.map((r) => `${r.type} ${r.data}`).join(', ')}; not changing it`)
    }
    // DNS only (not proxied on Cloudflare): the server's Caddy gets its certificate over HTTP-01.
    await dns.create(zone.domain, {type: 'A', name, data: ip, ttl: 300}).catch((e) => {
      throw e instanceof DnsPermissionError ? new JobError(`${e.message} Or add ${host} → ${ip} yourself, then run setup again.`) : e
    })
    await job.log(`Created DNS ${host} → ${ip}`)
  }
}

// ---- deploy

/**
 * Deploys one component at a version. Updating one with a migrate command to another version first backs up its
 * database, since the new version's migrations run on it. A rollback (`rollback: true`) redeploys an earlier version
 * without running migrations: the database stays as it is.
 */
export async function deployComponent(
  job: Job,
  deploymentId: string,
  componentKey: string,
  version: string,
  by: string,
  opts: {rollback?: boolean} = {},
) {
  const d = await loadDeployment(deploymentId)
  const c = d.components.find((x) => x.component.key === componentKey)
  if (!c) throw new JobError(`${componentKey} isn't part of this deployment`)
  if (!c.component.image) throw new JobError(`${c.component.name} can't be deployed from the dashboard yet`)
  const registry = await registryCredentials()
  if (!registry) throw new JobError('No GHCR pull token. Add one in Settings → Deploy.')

  const previous = c.link.version
  await job.log(`\n## ${opts.rollback ? 'Rolling back' : 'Deploying'} ${c.component.name} ${version}${previous ? ` (was ${previous})` : ''}`)
  if (previous && previous !== version && !opts.rollback) await backupBeforeAppUpdate(job, d, c, previous, version, by)
  await setStatus(deploymentId, 'deploying')
  const spec = await appSpec(d, c, version, registry, !!opts.rollback)
  const keepPrevious = opts.rollback ? null : previous && previous !== version ? previous : c.link.previousVersion
  // The dashboard deploying itself: it's replaced before the agent reports, so its new version records the result.
  const self = isSelf(c.link.hostnames)
  if (self) {
    await markSelfDeploy(job.taskId, {
      deploymentId,
      componentId: c.component.id,
      name: c.component.name,
      version,
      previous,
      keepPrevious,
      host: c.link.hostnames[0] ?? null,
    })
    await job.log('This is the dashboard itself: it restarts on the new version during this deploy, and the new version records the result.')
  }
  try {
    await job.agent('deploy', {deploy: spec}, 25 * 60_000, self ? job.taskId : undefined)
  } catch (e) {
    // Traffic only moves once the new version is healthy, so a failed deploy leaves the old one serving.
    const othersLive = d.components.some((x) => x.component.key !== componentKey && x.link.version)
    await setStatus(deploymentId, previous ? 'healthy' : othersLive ? 'degraded' : 'failed')
    throw e
  }
  await db
    .update(schema.deploymentComponents)
    .set({
      version,
      deployedAt: new Date(),
      // After a rollback there's nothing earlier to go back to; the newer version is still in the version list.
      previousVersion: keepPrevious,
    })
    .where(and(eq(schema.deploymentComponents.deploymentId, deploymentId), eq(schema.deploymentComponents.componentId, c.component.id)))
  await setStatus(deploymentId, 'healthy')
  await job.log(`✓ ${c.component.name} ${version} is ${c.link.hostnames[0] ? `live on https://${c.link.hostnames[0]}` : 'running'}`)
}

/** Adds a component to a running deployment: its name and route, then its first deploy. Safe to run again. */
export async function addComponent(job: Job, deploymentId: string, componentKey: string, version: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const c = d.components.find((x) => x.component.key === componentKey)
  if (!c) throw new JobError(`${componentKey} isn't part of this deployment`)
  return addAppComponent(job, d, c, version, by)
}

/** What's kept in a deploy's task row: which component and version, never the env or registry password. */
export function deploySummary(code: string, component: string, version: string): CommandArgs {
  return {deploy: {code, component, version}} as unknown as CommandArgs
}

export async function componentAction(job: Job, deploymentId: string, componentKey: string, action: 'restart' | 'stop' | 'start') {
  const d = await loadDeployment(deploymentId)
  await job.log(`## ${action} ${componentKey}`)
  await job.agent('componentAction', {componentAction: {code: d.client.codename, component: componentKey, action}}, 3 * 60_000)
  await setStatus(deploymentId, action === 'stop' ? 'stopped' : 'healthy')
  await job.log('✓ done')
}

// ---- removal

export const REMOVE_COMPONENT_SINCE = '0.12.0'

/** Takes one optional component off a deployment: its container and Caddy route on the server, its DNS records, then its row. */
export async function removeComponent(job: Job, deploymentId: string, componentKey: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const c = d.components.find((x) => x.component.key === componentKey)
  if (!c) throw new JobError(`${componentKey} isn't part of this deployment`)
  await job.log(`## Removing ${c.component.name} from ${d.client.codename}`)
  await job.agent('removeComponent', {removeComponent: {code: d.client.codename, component: componentKey}}, 3 * 60_000)

  if (d.server.publicIp) {
    await job.log(`\n### DNS`)
    const zone = await baseZone()
    const dns = await zoneDns(zone)
    const records = await dns.records(zone.domain).catch(dnsJobError)
    for (const host of c.link.hostnames) {
      if (!host.endsWith('.' + zone.domain)) {
        await job.log(`${host} isn't in ${zone.domain}; remove its DNS record where it's managed`)
        continue
      }
      const name = host.slice(0, -(zone.domain.length + 1))
      for (const r of records.filter((r) => r.name === name && r.type === 'A' && r.data === d.server.publicIp)) {
        await dns.remove(zone.domain, r.id).catch(dnsJobError)
        await job.log(`Deleted DNS ${host} → ${r.data}`)
      }
    }
  }
  await db
    .delete(schema.deploymentComponents)
    .where(and(eq(schema.deploymentComponents.deploymentId, deploymentId), eq(schema.deploymentComponents.componentId, c.component.id)))
  if (d.server.kind === 'local' && c.link.hostnames.length) {
    const {applyCloudflareTunnel, cloudflareBaseZone} = await import('./cftunnel.ts')
    if (await cloudflareBaseZone()) {
      await job.log('\n### Tunnel')
      await applyCloudflareTunnel(job, d.server.id).catch((e: Error) => job.log(`! Couldn't take ${c.link.hostnames.join(', ')} off the tunnel: ${e.message}`))
    }
  }
  await job.log(`✓ ${c.component.name} removed`)
}

/** Removes a deployment for good; see removeAppDeployment. */
export async function removeDeployment(job: Job, deploymentId: string, by: string) {
  return removeAppDeployment(job, deploymentId, by)
}

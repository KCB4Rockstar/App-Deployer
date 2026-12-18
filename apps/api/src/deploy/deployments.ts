// Creating, deploying and removing a client's deployment. Each runs as a job (see jobs.ts) on the deployment's
// server, so its whole log is in one task.
import {syncReportSeedsAfterDeploy} from './reportSeeds.ts'
import {lanOn, lanOrigins} from './lan.ts'
import {randomBytes} from 'node:crypto'
import {and, eq, ne} from 'drizzle-orm'
import type {CommandArgs, DeploySpec} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {digitalocean, digitaloceanWrite} from '../providers/digitalocean.ts'
import {DnsPermissionError, zoneDns} from '../providers/dns.ts'
import {providerToken} from '../routers/providers.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {ensureTenantDatabase, dropDatabase, dropTenantDatabase} from './postgres.ts'
import {backupDeployment} from './backups.ts'
import {backupTarget} from './spaces.ts'
import {MANAGED_KEYS, registryCredentials, sharedEnv} from './settings.ts'
import {sameSiteApiHost} from './helpers.ts'
import {addAppComponent, appSpec, backupBeforeAppUpdate, isAppKind, removeAppDeployment} from './appDeploy.ts'
import {vecAppId} from '../apps.ts'

/** Agents that know the deploy commands. */
export const DEPLOY_AGENT_SINCE = '0.3.0'
/** Agents that can deploy static frontends. */
export const SPA_AGENT_SINCE = '0.4.0'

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

/** The values the dashboard generates for a new backend: its database login, token secret and names. */
export async function initialSettings(
  deploymentId: string,
  codename: string,
  cluster: {host: string; port: number},
  adminHostname: string | null,
  by: string,
) {
  const dbName = databaseNameFor(codename)
  const values: [string, string, boolean][] = [
    ['DB2_HOST', cluster.host, false],
    ['DB2_PORT', String(cluster.port), false],
    ['DB2_DATABASE', dbName, false],
    ['DB2_USERNAME', dbName, false],
    ['DB2_PASSWORD', randomBytes(24).toString('base64url'), true],
    ['DB2_SSL', 'true', false],
    ['ACCESS_TOKEN_SECRET', randomBytes(48).toString('base64url'), true],
    ['SEARCH_INDEX_NAME', codename.replace(/-/g, '_'), false],
  ]
  if (adminHostname) values.push(['ADMIN_URI', adminHostname, false])
  for (const [k, v, secret] of values) await setDeploymentSetting(deploymentId, k, v, secret, by)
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
    .orderBy(schema.components.sort) // the backend first: frontends point at it
  return {...row, server: row.server, components}
}

/** Agent version a local server needs to run containers (on the machine's own network, behind the tunnel). */
export const LOCAL_CONTAINERS_SINCE = '0.13.0'

/** Why a server can't take deployments yet, or null when it can. */
type ReadinessServer = {agentVersion: string | null; kind?: 'droplet' | 'local'; inventory: typeof schema.servers.$inferSelect.inventory}

/** Why a server can't take deploys yet, with a short form for lists ("needs setup"), or null when it can. */
/** `forApp`: for another app than VEC, which needs Docker and Caddy but not Meilisearch. */
export function serverReadiness(server: ReadinessServer, forApp = false): {short: string; message: string} | null {
  const since = server.kind === 'local' ? LOCAL_CONTAINERS_SINCE : DEPLOY_AGENT_SINCE
  if (!server.agentVersion || compareVersions(server.agentVersion, since) < 0)
    return {
      short: 'needs an agent update',
      message: `The server's agent is ${server.agentVersion ?? 'unknown'}; deploying needs ${since} or later. Update it on the server's page.`,
    }
  const setup = server.inventory?.setup ?? []
  const needs = (server.kind === 'local' ? ['docker', 'caddy-local', 'meilisearch-local'] : ['docker', 'caddy', 'meilisearch']).filter(
    (s) => !forApp || !s.startsWith('meilisearch'),
  )
  const missing = needs.filter((s) => setup.find((c) => c.step === s)?.state !== 'done')
  if (missing.length) return {short: 'needs setup', message: `The server still needs setup: ${missing.join(', ')}. Run it on the server's page.`}
  return null
}

export function serverNotReady(server: ReadinessServer, forApp = false) {
  return serverReadiness(server, forApp)?.message ?? null
}

export const setStatus = (id: string, status: typeof schema.deployments.$inferSelect.status) =>
  db.update(schema.deployments).set({status}).where(eq(schema.deployments.id, id))

// ---- provisioning: database, trusted sources, DNS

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

/** Everything a new deployment needs outside its server, then the first deploy of each component. */
export async function provision(job: Job, deploymentId: string, versions: Record<string, string>, by: string) {
  const d = await loadDeployment(deploymentId)
  const {deployment, server} = d
  await setStatus(deploymentId, 'provisioning')
  await job.log(`## Provisioning ${d.client.codename} on ${server.name}`)

  try {
    if (!deployment.dbClusterId || !deployment.databaseName) throw new JobError('No database cluster chosen')
    const env = await deploymentEnv(deploymentId)
    if (!env.DB2_PASSWORD) throw new JobError('The database password is missing from the deployment settings')
    await job.log('\n### Database')
    await ensureTenantDatabase(deployment.dbClusterId, deployment.databaseName, env.DB2_PASSWORD, job.log)
    await allowServerOnCluster(job, deployment.dbClusterId, server)

    await job.log('\n### DNS')
    if (!server.publicIp) throw new JobError(`${server.name} has no public IP`)
    await ensureDns(job, d.components.flatMap((c) => c.link.hostnames), server.publicIp)
  } catch (e) {
    await setStatus(deploymentId, d.components.some((c) => c.link.version) ? 'degraded' : 'failed')
    throw e
  }

  for (const c of d.components) {
    const version = versions[c.component.key]
    if (!version) continue
    await deployComponent(job, deploymentId, c.component.key, version, by)
  }
}

// ---- deploy

/**
 * Deploys one component at a version. Updating a backend to another version first backs up its database, since the
 * new version's migrations run on it. A rollback (`rollback: true`) redeploys an earlier version without running
 * migrations: the database stays as it is, which the backend's expand/contract migrations allow.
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
  const isApi = c.component.kind === 'api'
  const isApp = isAppKind(c.component.kind)
  await job.log(`\n## ${opts.rollback ? 'Rolling back' : 'Deploying'} ${c.component.name} ${version}${previous ? ` (was ${previous})` : ''}`)
  if (isApi && previous && previous !== version && !opts.rollback) await backupBeforeUpdate(job, d, c.component.name, previous, version, by)
  if (isApp && previous && previous !== version && !opts.rollback) await backupBeforeAppUpdate(job, d, c, previous, version, by)
  await setStatus(deploymentId, 'deploying')
  const env = isApp ? {} : await deploymentEnv(deploymentId)
  if (!isApi && !isApp && compareVersions(d.server.agentVersion ?? '0', SPA_AGENT_SINCE) < 0)
    throw new JobError(`Deploying frontends needs agent ${SPA_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`)
  const spec: DeploySpec = isApp ? await appSpec(d, c, version, registry, !!opts.rollback) : {
    code: d.client.codename,
    component: c.component.key,
    kind: c.component.kind,
    image: c.component.image,
    version,
    hostnames: c.link.hostnames,
    // A frontend gets no server environment: everything it needs is public and goes in config.json.
    env: isApi ? {...env, ...frontendOrigins(d, env)} : {},
    registry: {server: 'ghcr.io', ...registry},
    searchIndex: isApi ? (env.SEARCH_INDEX_NAME ?? null) : null,
    migrate: isApi && !opts.rollback,
    drainSeconds: previous ? 30 : 0,
    siteConfig: isApi ? null : siteConfigFor(d, env, c.link.hostnames),
  }
  if (spec.siteConfig) {
    await job.log(`API for this frontend: ${spec.siteConfig.apiUrl}`)
    const urls: Record<string, string> = spec.siteConfig.apiUrls ? JSON.parse(spec.siteConfig.apiUrls) : {}
    for (const h of c.link.hostnames) {
      const own = urls[h]
      if (own) await job.log(`  opened on ${h}: ${own}`)
      else if (h !== c.link.hostnames[0]) await job.log(`! ${h} has no backend address on the same domain, so sign-in there won't work. Add api.${h.split('.').slice(1).join('.')} to the Backend under Custom domains.`)
    }
  }
  try {
    await job.agent('deploy', {deploy: spec}, 25 * 60_000)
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
      previousVersion: opts.rollback ? null : previous && previous !== version ? previous : c.link.previousVersion,
    })
    .where(and(eq(schema.deploymentComponents.deploymentId, deploymentId), eq(schema.deploymentComponents.componentId, c.component.id)))
  await setStatus(deploymentId, 'healthy')
  await job.log(`✓ ${c.component.name} ${version} is ${c.link.hostnames[0] ? `live on https://${c.link.hostnames[0]}` : 'running'}`)
  if (isApi && !opts.rollback) await syncReportSeedsAfterDeploy(job, d)
}

/**
 * The backup before an update. Skipped while the client is mid-migration (the migration takes its own, and the
 * settings may point at the staging copy) and, with a warning, when no backup bucket is set up. A backup that fails
 * stops the update.
 */
async function backupBeforeUpdate(
  job: Job,
  d: Awaited<ReturnType<typeof loadDeployment>>,
  name: string,
  from: string,
  to: string,
  by: string,
) {
  const [migrating] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, d.deployment.id))
  if (migrating && migrating.stage !== 'live') return
  // A client in containers on a local server: its database is the machine's own, backed up on the machine.
  if (d.server.kind === 'local' && migrating && d.deployment.databaseName) {
    const {backupLocalForDeployment} = await import('./localMigrations.ts')
    await backupLocalForDeployment(job, migrating, d, by)
    return
  }
  // One whose database moved onto the machine (it never ran on pm2 there).
  if (d.server.kind === 'local' && !d.deployment.dbClusterId && d.deployment.databaseName) {
    await backupDeployment(job, d.deployment.id, 'pre-update', by, `Automatic, before updating ${name} from ${from} to ${to}`)
    return
  }
  if (!d.deployment.dbClusterId || !d.deployment.databaseName) return
  if (!(await backupTarget())) {
    await job.log('! No backup bucket is set up (Settings → Deploy → Backups), so the database is NOT backed up before this update')
    return
  }
  await backupDeployment(job, d.deployment.id, 'pre-update', by, `Automatic, before updating ${name} from ${from} to ${to}`)
}

/** Adds a component to a running deployment: its DNS record, then its first deploy. Safe to run again. */
export async function addComponent(job: Job, deploymentId: string, componentKey: string, version: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const c = d.components.find((x) => x.component.key === componentKey)
  if (!c) throw new JobError(`${componentKey} isn't part of this deployment`)
  if (isAppKind(c.component.kind)) return addAppComponent(job, d, c, version, by)
  if (!d.server.publicIp) throw new JobError(`${d.server.name} has no public IP`)
  await job.log(`## Adding ${c.component.name} to ${d.client.codename}`)
  await job.log('\n### DNS')
  await ensureDns(job, c.link.hostnames, d.server.publicIp)
  await deployComponent(job, deploymentId, componentKey, version, by)
  // The backend only accepts browser calls from the frontend addresses it was started with, so a new frontend
  // needs the backend redeployed (same version, so no backup) before it can sign in.
  if (c.component.kind !== 'api') await refreshBackend(job, deploymentId, `Letting the backend accept calls from ${c.link.hostnames[0]}`, by)
}

/** Redeploys a deployment's backend at the version it runs, so it picks up new frontend addresses. */
export async function refreshBackend(job: Job, deploymentId: string, why: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const api = d.components.find((x) => x.component.kind === 'api')
  if (!api?.link.version) return
  await job.log(`\n### ${why}`)
  await deployComponent(job, deploymentId, api.component.key, api.link.version, by)
}

/** The backend setting that names each frontend's address; the backend allows browser calls (CORS) from these. */
const ORIGIN_KEYS: Record<string, string> = {admin: 'ADMIN_URI', 'inventory-assistant': 'VIA_URI'}

/**
 * The frontend addresses a backend is deployed with, taken from where each frontend is actually served. A stored
 * value is kept when it's one of the frontend's hostnames (a custom domain, say); otherwise the first hostname is
 * used, which covers a frontend added later and a migration's staging names. CORS_ORIGINS lists every frontend
 * hostname, custom domains included; backends from 0.9.2 read it, older ones only know the single values (ADMIN_URI, VIA_URI).
 */
function frontendOrigins(d: Awaited<ReturnType<typeof loadDeployment>>, env: Record<string, string>) {
  const out: Record<string, string> = {}
  // Its frontends' addresses, and on a machine at the client's site the local network ones (http://<address>:<port>).
  const all = [...d.components.filter((c) => c.component.kind !== 'api').flatMap((c) => c.link.hostnames.map((h) => `https://${h}`)), ...lanOrigins(d)]
  if (all.length) out.CORS_ORIGINS = all.join(',')
  // Served on the site's network: the backend also accepts a page on its own host at any port (any IP or .local name).
  if (lanOn(d)) out.CORS_SAME_HOST = 'true'
  for (const c of d.components) {
    const key = ORIGIN_KEYS[c.component.key]
    const first = c.link.hostnames[0]
    if (!key || !first) continue
    out[key] = env[key] && c.link.hostnames.includes(env[key]) ? env[key] : first
  }
  return out
}

/**
 * config.json for a frontend: the deployment's API address and the titles shown before sign-in. Browsers read
 * this file, so it only ever holds public values.
 */
function siteConfigFor(d: Awaited<ReturnType<typeof loadDeployment>>, env: Record<string, string>, frontHosts: string[]) {
  const api = d.components.find((x) => x.component.kind === 'api')
  const host = api?.link.hostnames[0]
  if (!host) throw new JobError('This deployment has no backend, so the frontend would have no API to talk to')
  const cfg: Record<string, string> = {
    apiUrl: `https://${host}`,
    adminTitle: env.ADMIN_TITLE || d.client.displayName,
    loginTitle: env.ADMIN_LOGIN_PAGE_TITLE || d.client.displayName,
  }
  // The session cookie is SameSite=Lax, so a page must call an API on its own site. apiUrls maps each address the
  // frontend is served on to the API address on the same site; the frontend prefers it over apiUrl. It's a JSON
  // string because agents only accept identifier keys and string values here.
  const urls: Record<string, string> = {}
  for (const f of frontHosts) {
    const same = sameSiteApiHost(f, api!.link.hostnames)
    if (same) urls[f] = `https://${same}`
  }
  if (Object.keys(urls).length) cfg.apiUrls = JSON.stringify(urls)
  return cfg
}

/** Redeploys a deployment's frontends at their versions, so config.json lists the backend's current addresses. */
export async function refreshFrontends(job: Job, deploymentId: string, why: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const fronts = d.components.filter((x) => x.component.kind !== 'api' && x.link.version && x.component.image)
  if (!fronts.length) return
  await job.log(`
### ${why}`)
  for (const f of fronts) await deployComponent(job, deploymentId, f.component.key, f.link.version!, by)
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

/**
 * Takes one optional component (a frontend such as the inventory assistant) off a deployment: its container or
 * files and Caddy route on the server, its DNS records, then its row. The backend is redeployed at the version it
 * runs, so it stops accepting browser calls from the removed frontend's address.
 */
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
  if (c.component.kind !== 'api') await refreshBackend(job, deploymentId, `Letting the backend stop accepting calls from ${c.link.hostnames[0] ?? componentKey}`, by)
  await job.log(`✓ ${c.component.name} removed`)
}

/**
 * Removes a deployment for good: containers, Caddy routes, search key and index, its folder on the server, DNS
 * records pointing at the server, then the database and role. The client row goes last.
 */
export async function removeDeployment(job: Job, deploymentId: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const {deployment, server, client} = d
  if (deployment.appId !== (await vecAppId())) return removeAppDeployment(job, deploymentId, by)
  // Removing VEC removes the client, and with it every container of the client on its server: other apps go first.
  const others = await db
    .select({id: schema.deployments.id})
    .from(schema.deployments)
    .where(and(eq(schema.deployments.clientId, client.id), ne(schema.deployments.id, deploymentId)))
  if (others.length) throw new JobError(`${client.codename} also has ${others.length} other app deployment(s); remove those first`)
  await job.log(`## Removing ${client.codename} from ${server.name}`)
  // A client still being migrated shares its live database with the old pm2 backend: only staging goes.
  const [migrating] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  const keepDatabase = !!migrating && migrating.stage !== 'live'
  // Nothing is touched unless the backup made it to the bucket: backupDeployment throws otherwise.
  if (deployment.dbClusterId && deployment.databaseName && !keepDatabase) {
    await backupDeployment(job, deploymentId, 'pre-delete', by, 'Automatic, before deleting the client')
    await job.log('The backup is kept after the client is deleted (Settings → Deploy → Backups).\n')
  }
  await job.agent('removeDeployment', {removeDeployment: {code: client.codename, deleteFiles: true}}, 5 * 60_000)

  await job.log('\n### DNS')
  const zone = await baseZone()
  const dns = await zoneDns(zone)
  const records = await dns.records(zone.domain).catch(dnsJobError)
  for (const host of d.components.flatMap((c) => c.link.hostnames)) {
    if (!host.endsWith('.' + zone.domain)) continue
    const name = host.slice(0, -(zone.domain.length + 1))
    for (const r of records.filter((r) => r.name === name && r.type === 'A' && r.data === server.publicIp)) {
      await dns.remove(zone.domain, r.id).catch(dnsJobError)
      await job.log(`Deleted DNS ${host} → ${r.data}`)
    }
  }

  if (deployment.dbClusterId && keepDatabase) {
    await job.log('\n### Database')
    if (migrating!.stagingMode === 'skip') {
      await job.log(`Staging was skipped, so there's no ${migrating!.stagingDatabase} to drop`)
    } else {
      // Only a staging copy goes, so a cluster the dashboard can't reach (not yet a trusted source, say) doesn't hold
      // up the cancel: the copy is left for removing by hand.
      try {
        await dropDatabase(deployment.dbClusterId, migrating!.stagingDatabase, job.log)
      } catch (e) {
        await job.log(`! Couldn't reach the cluster to drop ${migrating!.stagingDatabase} (${(e as Error).message}); drop it by hand if it was made`)
      }
    }
    await job.log(`${deployment.databaseName} is the live database the old backend uses, so it was kept`)
  } else if (deployment.dbClusterId && deployment.databaseName) {
    await job.log('\n### Database')
    await dropTenantDatabase(deployment.dbClusterId, deployment.databaseName, job.log)
  }
  await job.log(`\nThe server stays in the cluster's trusted sources; other deployments on it may need it.`)
  await db.delete(schema.clients).where(eq(schema.clients.id, client.id))
  await job.log(`✓ ${client.codename} removed`)
}

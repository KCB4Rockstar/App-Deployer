// Deployments of apps (anything but VEC): their components are services and workers run
// as each component's settings say (port, health path, folders, migrate command), with the deployment's own settings
// as their environment. None of VEC's shared settings, search, report seeds or frontend config apply to them.
import {randomBytes} from 'node:crypto'
import {and, eq, ne} from 'drizzle-orm'
import type {DeploySpec} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {zoneDns} from '../providers/dns.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {ensureTenantDatabase, dropTenantDatabase} from './postgres.ts'
import {backupDeployment} from './backups.ts'
import {withUrls} from './manifest.ts'
import {baseZone, deployComponent, dnsJobError, ensureDns, loadDeployment, setDeploymentSetting, setStatus, allowServerOnCluster} from './deployments.ts'
import {localPort} from './dbmoves.ts'
import {applyTunnelsInJob, tunnelReady, tunnelSettings} from './tunnels.ts'
import {applyCloudflareTunnel, cloudflareBaseZone} from './cftunnel.ts'
import {disableLan, lanOn} from './lan.ts'

/** Agents that run services and workers (and remove one app's components of a client). */
export const APP_AGENT_SINCE = '0.31.0'

type Deployment = Awaited<ReturnType<typeof loadDeployment>>
type Component = Deployment['components'][number]

export const isAppKind = (kind: string) => kind === 'service' || kind === 'worker'

/** Database (and login) of an app's deployment: <app key>_<codename>, e.g. ttrl_prod. */
export const appDatabaseName = (appKey: string, codename: string) => `${appKey}_${codename}`.replace(/-/g, '_').slice(0, 63)

/**
 * Publishes a local server's app hostnames through its tunnel (the whole list is sent again): Cloudflare Tunnel when
 * the base zone is on Cloudflare, otherwise frp.
 */
async function publishTunnel(job: Job, server: Deployment['server'], hosts: string[]) {
  if (await cloudflareBaseZone()) return applyCloudflareTunnel(job, server.id)
  const settings = await tunnelSettings()
  const published = settings.domain ? hosts.filter((h) => h.endsWith('.' + settings.domain)) : []
  if (!tunnelReady(settings)) {
    await job.log(`! The tunnel isn't set up (Settings → Hosting → Tunnel), so ${published.join(', ') || 'its hostnames'} aren't published`)
    return
  }
  await applyTunnelsInJob(job, server.id)
  for (const h of published) await job.log(`Published https://${h}`)
}

/** The database keys kept in a deployment's settings, the same as VEC's, so backups and restores work the same. */
const DB_KEYS = ['DB2_HOST', 'DB2_PORT', 'DB2_DATABASE', 'DB2_USERNAME', 'DB2_PASSWORD', 'DB2_SSL']

async function ownSettings(deploymentId: string) {
  const rows = await db.select().from(schema.deploymentSettings).where(eq(schema.deploymentSettings.deploymentId, deploymentId))
  return Object.fromEntries(rows.map((r) => [r.key, decryptSecret(r.valueEnc)]))
}

/**
 * A component's environment: the deployment's own settings (not VEC's shared ones), with DATABASE_URL in place of the
 * DB2_* keys for a component that needs the database. Values may hold {{internal:<component>}}, which the agent turns
 * into that service's internal address, and {{url}} / {{url:<component>}}, filled in here with the deployment's (or
 * that component's) public address.
 */
export async function appEnv(d: Deployment, c: Component) {
  const own = withUrls(d, await ownSettings(d.deployment.id))
  // A setting that points at this component's own internal address (the worker's API_URL, given to the server too as
  // settings are shared) is left out of its own environment: it isn't running yet when it's first deployed.
  const self = `{{internal:${c.component.key}}}`
  const env = Object.fromEntries(Object.entries(own).filter(([k, v]) => !DB_KEYS.includes(k) && !v.includes(self)))
  if (c.component.needsDatabase) {
    if (!own.DB2_DATABASE || !own.DB2_PASSWORD) throw new JobError(`${c.component.name} needs the database, and this deployment has none set up`)
    const u = encodeURIComponent
    env.DATABASE_URL =
      `postgres://${u(own.DB2_USERNAME ?? own.DB2_DATABASE)}:${u(own.DB2_PASSWORD)}@${own.DB2_HOST}:${own.DB2_PORT}/${u(own.DB2_DATABASE)}` +
      (own.DB2_SSL === 'true' ? '?sslmode=require' : '')
  }
  return env
}

/** Agent version that mounts a component's server folders (read-only). */
export const SERVER_FOLDERS_AGENT_SINCE = '0.36.0'

/** The agent's deploy spec for a service or worker. */
export async function appSpec(d: Deployment, c: Component, version: string, registry: {username: string; password: string}, rollback: boolean) {
  if (compareVersions(d.server.agentVersion ?? '0', APP_AGENT_SINCE) < 0)
    throw new JobError(`Deploying ${c.component.name} needs agent ${APP_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`)
  const k = c.component
  if (k.kind === 'service' && !k.port) throw new JobError(`${k.name} has no port set (Settings → Apps)`)
  if (k.serverFolders.length && compareVersions(d.server.agentVersion ?? '0', SERVER_FOLDERS_AGENT_SINCE) < 0)
    throw new JobError(`${k.name} reads folders on the server, which needs agent ${SERVER_FOLDERS_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`)
  const spec: DeploySpec = {
    code: d.client.codename,
    component: k.key,
    kind: k.kind,
    image: k.image!,
    version,
    hostnames: k.kind === 'worker' ? [] : c.link.hostnames,
    env: await appEnv(d, c),
    registry: {server: 'ghcr.io', ...registry},
    searchIndex: null,
    migrate: !rollback && !!k.migrateCommand?.length,
    drainSeconds: c.link.version ? 10 : 0,
    siteConfig: null,
    ...(k.port && k.kind === 'service' ? {port: k.port} : {}),
    ...(k.healthPath && k.kind === 'service' ? {healthPath: k.healthPath} : {}),
    ...(k.volumes.length ? {volumes: k.volumes} : {}),
    ...(k.serverFolders.length ? {serverFolders: k.serverFolders} : {}),
    ...(k.migrateCommand?.length && k.kind === 'service' ? {migrateCommand: k.migrateCommand} : {}),
  }
  return spec
}

/** The database settings of a new app deployment: on a cluster, or on the machine's own Postgres (local servers). */
export async function initialAppSettings(
  deploymentId: string,
  database: string,
  where: {host: string; port: number; ssl: boolean},
  by: string,
) {
  const values: [string, string, boolean][] = [
    ['DB2_HOST', where.host, false],
    ['DB2_PORT', String(where.port), false],
    ['DB2_DATABASE', database, false],
    ['DB2_USERNAME', database, false],
    ['DB2_PASSWORD', randomBytes(24).toString('base64url'), true],
    ['DB2_SSL', String(where.ssl), false],
  ]
  for (const [k, v, secret] of values) await setDeploymentSetting(deploymentId, k, v, secret, by)
}

/** Where a local server's own Postgres is, for a new app deployment's database. */
export const localDatabasePlace = (server: Parameters<typeof localPort>[0]) => ({host: '127.0.0.1', port: localPort(server), ssl: false})

/**
 * A new app deployment: its database (on the cluster, or created on the machine's own Postgres), DNS for its
 * hostnames on a cloud server, then the first deploy of each component in order (services before the workers that
 * call them).
 */
export async function provisionApp(job: Job, deploymentId: string, versions: Record<string, string>, by: string) {
  const d = await loadDeployment(deploymentId)
  const {deployment, server} = d
  await setStatus(deploymentId, 'provisioning')
  await job.log(`## Provisioning ${d.client.codename} on ${server.name}`)
  try {
    if (d.components.some((c) => c.component.needsDatabase)) {
      const own = await ownSettings(deploymentId)
      if (!deployment.databaseName || !own.DB2_PASSWORD) throw new JobError('The database settings are missing')
      await job.log('\n### Database')
      if (deployment.dbClusterId) {
        await ensureTenantDatabase(deployment.dbClusterId, deployment.databaseName, own.DB2_PASSWORD, job.log)
        await allowServerOnCluster(job, deployment.dbClusterId, server)
      } else {
        const exists = (server.inventory?.databases ?? []).some((x) => x.onMachine && !x.windows && x.database === deployment.databaseName)
        if (exists) await job.log(`${deployment.databaseName} already exists on ${server.name}`)
        else {
          const args = {database: deployment.databaseName, username: deployment.databaseName, port: Number(own.DB2_PORT)}
          // The machine's report can lag behind a run that just made it (provisioning again after a failure), and
          // the agent refuses to make one that's there: this deployment's own name, so it's taken as made.
          const made = await job
            .agent('moveDatabase', {moveDatabase: {action: 'create', ...args, password: own.DB2_PASSWORD}}, 5 * 60_000)
            .then(() => true)
            .catch((e: Error) => {
              if (/already on this machine's Postgres/.test(e.message)) return false
              throw e
            })
          if (made) {
            await job.agent('moveDatabase', {moveDatabase: {action: 'commit', ...args}}, 5 * 60_000)
            await job.log(`Created ${deployment.databaseName} on ${server.name}'s Postgres`)
          } else await job.log(`${deployment.databaseName} already exists on ${server.name} (made by an earlier run); using it`)
        }
      }
    }
    const hosts = d.components.flatMap((c) => c.link.hostnames)
    if (hosts.length) {
      if (server.kind === 'local') {
        await job.log('\n### Tunnel')
        await publishTunnel(job, server, hosts)
      } else if (server.publicIp) {
        await job.log('\n### DNS')
        await ensureDns(job, hosts, server.publicIp)
      } else await job.log(`${server.name} has no public IP: ${hosts.join(', ')} have no DNS record`)
    }
  } catch (e) {
    await setStatus(deploymentId, d.components.some((c) => c.link.version) ? 'degraded' : 'failed')
    throw e
  }
  const order = [...d.components].sort((a, b) => Number(a.component.kind === 'worker') - Number(b.component.kind === 'worker'))
  for (const c of order) {
    const version = versions[c.component.key]
    if (version) await deployComponent(job, deploymentId, c.component.key, version, by)
  }
}

/** Backs up an app's database before a version with migrations is deployed (when a bucket is set up). */
export async function backupBeforeAppUpdate(job: Job, d: Deployment, c: Component, from: string, to: string, by: string) {
  if (!c.component.needsDatabase || !c.component.migrateCommand?.length || !d.deployment.databaseName) return
  // The machine's own Postgres: a local backup, kept on the machine (no bucket needed). If it fails, so does the update.
  if (d.server.kind === 'local' && !d.deployment.dbClusterId) {
    await job.log(`\n### Backup before updating ${c.component.name} from ${from} to ${to}`)
    await backupDeployment(job, d.deployment.id, 'pre-update', by, `Automatic, before updating ${c.component.name} from ${from} to ${to}`)
    return
  }
  const {backupTarget} = await import('./bucket.ts')
  if (!(await backupTarget())) {
    await job.log('! No backup bucket is set up (Settings → Deploy → Backups), so the database is NOT backed up before this update')
    return
  }
  await backupDeployment(job, d.deployment.id, 'pre-update', by, `Automatic, before updating ${c.component.name} from ${from} to ${to}`)
}

/**
 * Removes one app's deployment of a client: a backup of its database first, then its containers, routes and
 * folders (the client's other apps stay), its DNS records, its database, and the row. The client goes too when this
 * was its last deployment.
 */
export async function removeAppDeployment(job: Job, deploymentId: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const {deployment, server, client} = d
  await job.log(`## Removing ${client.codename}'s ${d.components.map((c) => c.component.name).join(', ') || 'deployment'} from ${server.name}`)
  if (deployment.databaseName && (await ownSettings(deploymentId)).DB2_PASSWORD) {
    await backupDeployment(job, deploymentId, 'pre-delete', by, 'Automatic, before deleting the deployment')
    await job.log('The backup is kept after the deployment is deleted (Backups page).\n')
  }
  if (lanOn(d)) {
    await job.log('### Local network access')
    await disableLan(job, deploymentId)
  }
  if (d.components.length)
    await job.agent('removeDeployment', {removeDeployment: {code: client.codename, deleteFiles: true, components: d.components.map((c) => c.component.key)}}, 5 * 60_000)

  const hosts = d.components.flatMap((c) => c.link.hostnames)
  if (hosts.length && server.publicIp && server.kind !== 'local') {
    await job.log('\n### DNS')
    const zone = await baseZone()
    const dns = await zoneDns(zone)
    const records = await dns.records(zone.domain).catch(dnsJobError)
    for (const host of hosts) {
      if (!host.endsWith('.' + zone.domain)) continue
      const name = host.slice(0, -(zone.domain.length + 1))
      for (const r of records.filter((r) => r.name === name && r.type === 'A' && r.data === server.publicIp)) {
        await dns.remove(zone.domain, r.id).catch(dnsJobError)
        await job.log(`Deleted DNS ${host} → ${r.data}`)
      }
    }
  }
  if (deployment.databaseName) {
    await job.log('\n### Database')
    if (deployment.dbClusterId) await dropTenantDatabase(deployment.dbClusterId, deployment.databaseName, job.log)
    // The agent never drops a finished database on a machine's own Postgres (only half-made ones), so it stays.
    else await job.log(`${deployment.databaseName} on ${server.name}'s own Postgres is kept (backed up above); drop it there by hand when it's no longer wanted`)
  }
  await db.delete(schema.deployments).where(eq(schema.deployments.id, deploymentId))
  const [other] = await db.select({id: schema.deployments.id}).from(schema.deployments).where(and(eq(schema.deployments.clientId, client.id), ne(schema.deployments.id, deploymentId)))
  if (!other) await db.delete(schema.clients).where(eq(schema.clients.id, client.id))
  if (server.kind === 'local' && hosts.length && (await cloudflareBaseZone())) {
    await job.log('\n### Tunnel')
    await applyCloudflareTunnel(job, server.id).catch((e: Error) => job.log(`! Couldn't take ${hosts.join(', ')} off the tunnel: ${e.message}`))
  } else if (server.kind === 'local' && hosts.length && tunnelReady(await tunnelSettings())) {
    await job.log('\n### Tunnel')
    await applyTunnelsInJob(job, server.id).catch((e: Error) => job.log(`! Couldn't take ${hosts.join(', ')} off the tunnel: ${e.message}`))
  }
  await job.log(`✓ removed`)
}

/** Adds a component to an app's deployment that's already running: its hostname published (DNS or tunnel), then deployed. */
export async function addAppComponent(job: Job, d: Deployment, c: Component, version: string, by: string) {
  await job.log(`## Adding ${c.component.name} to ${d.client.codename}`)
  if (c.link.hostnames.length) {
    if (d.server.kind === 'local') {
      await job.log('\n### Tunnel')
      await publishTunnel(job, d.server, c.link.hostnames)
    } else if (d.server.publicIp) {
      await job.log('\n### DNS')
      await ensureDns(job, c.link.hostnames, d.server.publicIp)
    }
  }
  await deployComponent(job, d.deployment.id, c.component.key, version, by)
}

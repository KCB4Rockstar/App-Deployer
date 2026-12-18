// Migrating a client off pm2 on an old server onto a deployment the dashboard runs, on a clean server.
//
//   review    the old backend's .env has been read and every key sorted (see reviewSettings); nothing deployed
//   staging   the live database is backed up and restored into <db>_staging; backend and admin run on the new
//             server at <prefix>.<code>staging.<zone> against that copy. The old backend keeps serving.
//   verified  a person checked staging
//   live      the old pm2 app is stopped, DNS moved to the new server, and the new deployment serves the real
//             hostnames against the real database. It can be switched back while the old server still exists.
//
// The client keeps its existing database throughout: only its settings move.
import {randomBytes} from 'node:crypto'
import {and, eq, inArray} from 'drizzle-orm'
import type {Inventory} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import type {MigrationSetting} from '../db/schema.ts'
import {digitalocean, digitaloceanWrite} from '../providers/digitalocean.ts'
import {providerToken} from '../routers/providers.ts'
import {startOldSearch} from './oldSearch.ts'
import {type Job, JobError} from './jobs.ts'
import {
  allowServerOnCluster,
  baseZone,
  deployComponent,
  deploymentEnv,
  ensureDns,
  loadDeployment,
  removeDeployment,
  setDeploymentSetting,
  setStatus,
} from './deployments.ts'
import {backupDeployment, restoreInto} from './backups.ts'
import {dropDatabase} from './postgres.ts'
import {abortUpload, backupTarget, deleteObject, downloadUrl, finishUpload, startUpload} from './spaces.ts'
import {compareVersions} from '../agent/release.ts'
import {KNOWN_SHARED, MANAGED_KEYS} from './settings.ts'
import {cancelLocal, isLocalMigration, stageLocal, switchBackLocal, switchOverLocal} from './localMigrations.ts'

/**
 * Agent version both servers need: the old one reads the .env, packs the client's files and stops/starts pm2; the
 * new one unpacks the files.
 */
export const MIGRATE_AGENT_SINCE = '0.7.1'

/** Keys of the old .env that describe the old server rather than the client, with why they're left behind. */
const DROPPED: Record<string, string> = {
  PORT: 'The new server picks the port.',
  PUBLIC_IP: "The old server's address.",
  LOCAL_IP: "The old server's address.",
  LOCAL_PORT: "The old server's port.",
  SERVER_URI: "The old server's address.",
  MEILI_HOST: 'The new server has its own search service.',
  MEILI_MASTER_KEY: 'The new server has its own search service.',
  SEARCHKEY: 'The new server issues its own search key.',
  NODE_ENV: 'Set by the container.',
}

/** Settings the backend is known to read. Anything else in an old .env is shown for checking, then kept. */
const KNOWN = new Set([
  ...MANAGED_KEYS,
  ...KNOWN_SHARED.map((k) => k.key),
  ...['DB1_USERNAME', 'DB1_PASSWORD', 'DB1_HOST', 'DB1_DATABASE', 'DB1_PORT', 'DB1_SSL'],
  ...['CSR_URI', 'VIA_URI', 'SCANNER_URI', 'ADMIN_TITLE', 'ADMIN_LOGIN_PAGE_TITLE'],
  ...['ECOM_SYNC_URL', 'ECOM_STORE_PUBLIC_URL', 'OBJECT_IMPL', 'TEMP_QUANTITY'],
  ...['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_API_VERSION'],
])

const SECRET = /PASS|PWD|SECRET|TOKEN|KEY|PRIVATE/i

/** Postgres names the dashboard will create a staging copy next to. */
const DB_NAME = /^[a-z][a-z0-9_]{1,54}$/

/**
 * Sorts an old .env into what's stored for the new deployment and a review of every key for the person migrating.
 * Known keys first, then the extras (carried over too), then what's inherited, generated or left behind.
 */
export function reviewSettings(env: Record<string, string>, shared: Record<string, string>, codename: string) {
  const store: Record<string, {value: string; secret: boolean}> = {}
  const review: MigrationSetting[] = []
  for (const [key, value] of Object.entries(env)) {
    const secret = SECRET.test(key)
    if (DROPPED[key]) {
      review.push({key, kind: 'dropped', secret, note: DROPPED[key]!})
    } else if (!MANAGED_KEYS.has(key) && shared[key] !== undefined && shared[key] === value) {
      review.push({key, kind: 'shared', secret, note: 'Same as the shared value, so it is inherited from Settings → Deploy.'})
    } else {
      store[key] = {value, secret}
      review.push(
        KNOWN.has(key)
          ? {key, kind: 'known', secret, note: null}
          : {key, kind: 'extra', secret, note: "Not a setting the dashboard knows about. It's carried over as it is."},
      )
    }
  }
  if (!env.ACCESS_TOKEN_SECRET) {
    store.ACCESS_TOKEN_SECRET = {value: randomBytes(48).toString('base64url'), secret: true}
    review.push({key: 'ACCESS_TOKEN_SECRET', kind: 'added', secret: true, note: 'Missing from the old .env, so a new one was generated.'})
  }
  if (!env.SEARCH_INDEX_NAME) {
    store.SEARCH_INDEX_NAME = {value: codename.replace(/-/g, '_'), secret: false}
    review.push({key: 'SEARCH_INDEX_NAME', kind: 'added', secret: false, note: 'Missing from the old .env; named after the client.'})
  }
  const order = {known: 0, extra: 1, shared: 2, added: 3, dropped: 4}
  review.sort((a, b) => order[a.kind] - order[b.kind] || a.key.localeCompare(b.key))
  return {store, review}
}

/** One pm2 app on an old server, with the hostnames nginx sends to it. */
export type LegacyApp = {
  pm2Name: string
  status: string
  port: number | null
  cwd: string | null
  apiHost: string | null
  adminHost: string | null
  /** The inventory assistant's site (via.<code>...), moved along with the rest. */
  viaHost: string | null
  /** Run by pm2 for Windows (a local server in WSL). */
  windows: boolean
}

/** The pm2 apps of a server's inventory that look like client backends, matched to their nginx hostnames. */
export function legacyApps(inventory: Pick<Inventory, 'pm2' | 'nginx'> | null): LegacyApp[] {
  if (!inventory) return []
  const sites = inventory.nginx ?? []
  return inventory.pm2
    // Meilisearch runs under pm2 on some machines too, named meilisearch, meili, meiliesearch... And pm2's own static
    // file server (`pm2 serve`) serves a front end, which moves along with its backend, so it isn't one to move.
    .filter((p) => !/^meil/i.test(p.name) && p.port !== 7700 && !/[\\/]pm2[\\/]lib[\\/]API[\\/]Serve\.js$/.test(p.script ?? ''))
    .map((p) => {
      const proxied = p.port ? sites.filter((s) => s.proxyPass && new RegExp(`:${p.port}/?$`).test(s.proxyPass)) : []
      const api = proxied.find((s) => s.ssl) ?? proxied[0]
      const apiHost = api?.serverNames[0] ?? null
      // The frontends sit next to the API: api.nssc.varion.one -> admin.nssc.varion.one, via.nssc.varion.one
      // (inventory-assistant.<domain> on some clients' own domains).
      const sibling = (...prefixes: string[]) => {
        for (const prefix of prefixes) {
          const guess = apiHost?.startsWith('api.') ? `${prefix}.${apiHost.slice(4)}` : null
          if (guess && sites.some((s) => s.serverNames.includes(guess))) return guess
        }
        return null
      }
      return {
        pm2Name: p.name,
        status: p.status,
        port: p.port,
        cwd: p.cwd,
        apiHost,
        adminHost: sibling('admin'),
        viaHost: sibling('via', 'inventory-assistant'),
        windows: p.windows ?? false,
      }
    })
}

/** What a migration needs from the old .env before anything is created. */
export function checkLegacyEnv(env: Record<string, string>) {
  for (const k of ['DB2_HOST', 'DB2_PORT', 'DB2_DATABASE', 'DB2_USERNAME', 'DB2_PASSWORD'])
    if (!env[k]) throw new Error(`The old .env has no ${k}, so its database can't be found`)
  if (!DB_NAME.test(env.DB2_DATABASE!))
    throw new Error(`The database name ${env.DB2_DATABASE} is unusual (or too long) for a staging copy beside it`)
}

export async function loadMigration(id: string) {
  const [m] = await db.select().from(schema.migrations).where(eq(schema.migrations.id, id))
  if (!m) throw new JobError('Migration not found')
  return m
}

/** The migration of a deployment, if it has one that hasn't finished. Used to keep backups and deletes safe. */
export async function openMigration(deploymentId: string) {
  const [m] = await db
    .select()
    .from(schema.migrations)
    .where(eq(schema.migrations.deploymentId, deploymentId))
  return m && m.stage !== 'live' ? m : null
}

export const setStage = (id: string, stage: typeof schema.migrations.$inferSelect.stage, extra: Partial<typeof schema.migrations.$inferInsert> = {}) =>
  db.update(schema.migrations).set({stage, ...extra}).where(eq(schema.migrations.id, id))

export async function setHostnames(deploymentId: string, hostnames: Record<string, string[]>) {
  const d = await loadDeployment(deploymentId)
  for (const c of d.components) {
    const h = hostnames[c.component.key]
    if (!h) continue
    await db
      .update(schema.deploymentComponents)
      .set({hostnames: h})
      .where(and(eq(schema.deploymentComponents.deploymentId, deploymentId), eq(schema.deploymentComponents.componentId, c.component.id)))
  }
}

/** Puts the settings that differ between staging and live to one side or the other. */
export async function useSettings(m: typeof schema.migrations.$inferSelect, side: 'live' | 'staging', by: string) {
  const live = m.liveSettings
  const liveAdmin = m.liveHostnames.admin?.[0]
  const stagingAdmin = m.stagingHostnames.admin?.[0]
  await setDeploymentSetting(m.deploymentId, 'DB2_DATABASE', side === 'live' ? m.liveDatabase : m.stagingDatabase, false, by)
  if (live.ADMIN_URI) {
    const value = side === 'live' || !liveAdmin || !stagingAdmin ? live.ADMIN_URI : live.ADMIN_URI.split(liveAdmin).join(stagingAdmin)
    await setDeploymentSetting(m.deploymentId, 'ADMIN_URI', value, false, by)
  }
}

/** After a switch, the client's own hostnames are listed as its custom domains, already served. */
async function recordCustomDomains(m: typeof schema.migrations.$inferSelect, custom: string[], by: string) {
  const comps = await db.select({id: schema.components.id, key: schema.components.key}).from(schema.components)
  for (const [key, hosts] of Object.entries(m.liveHostnames)) {
    const componentId = comps.find((c) => c.key === key)?.id
    if (!componentId) continue
    for (const hostname of hosts.filter((h) => custom.includes(h)))
      await db
        .insert(schema.domainAliases)
        .values({deploymentId: m.deploymentId, componentId, hostname, status: 'active', activatedAt: new Date(), createdBy: by})
        .onConflictDoNothing()
  }
}

type DnsChange = {host: string; from?: string; to: string}

/**
 * Points A records at a new address (and/or sets their TTL). Hosts outside the managed zone are listed to do by hand.
 * `create`: a host in the zone with no record at all gets one (the varion.one name of a client that had only its
 * own domain).
 */
export async function pointDns(
  job: Job,
  hosts: string[],
  change: {from: string | null; to: string | null; ttl: number; strict?: boolean; create?: boolean},
) {
  const zone = await baseZone()
  const {token} = await providerToken(zone.providerId)
  const records = await digitalocean.records(token, zone.domain)
  const manual: DnsChange[] = []
  for (const host of hosts) {
    if (!host.endsWith('.' + zone.domain)) {
      if (change.to) manual.push({host, to: change.to})
      continue
    }
    const name = host.slice(0, -(zone.domain.length + 1))
    const matching = records.filter((r) => r.name === name && r.type === 'A' && (!change.from || r.data === change.from))
    if (!matching.length && change.create && change.to && !records.some((r) => r.name === name)) {
      await digitaloceanWrite.createRecord(token, zone.domain, {type: 'A', name, data: change.to, ttl: change.ttl})
      await job.log(`Created DNS ${host} → ${change.to} (TTL ${change.ttl}s)`)
      continue
    }
    if (!matching.length) {
      if (change.strict) throw new JobError(`${host} has no A record pointing at ${change.from}, so its DNS can't be moved; check it in DigitalOcean`)
      await job.log(`! No A record for ${host}${change.from ? ` pointing at ${change.from}` : ''}; left alone`)
      continue
    }
    for (const r of matching) {
      await digitaloceanWrite.updateRecord(token, zone.domain, r.id, {...(change.to ? {data: change.to} : {}), ttl: change.ttl})
      await job.log(change.to ? `DNS ${host} → ${change.to} (TTL ${change.ttl}s)` : `DNS ${host}: TTL now ${change.ttl}s`)
    }
  }
  for (const m of manual) await job.log(`! ${m.host} isn't in ${zone.domain}: point its DNS at ${m.to} yourself`)
}

async function removeDns(job: Job, hosts: string[], ip: string) {
  const zone = await baseZone()
  const {token} = await providerToken(zone.providerId)
  const records = await digitalocean.records(token, zone.domain)
  for (const host of hosts) {
    if (!host.endsWith('.' + zone.domain)) continue
    const name = host.slice(0, -(zone.domain.length + 1))
    for (const r of records.filter((r) => r.name === name && r.type === 'A' && r.data === ip)) {
      await digitaloceanWrite.deleteRecord(token, zone.domain, r.id)
      await job.log(`Deleted DNS ${host}`)
    }
  }
}

/**
 * Staging: a fresh copy of the live database, the apps deployed on the staging hostnames against it, and the live
 * DNS records' TTL lowered so the switch later takes effect quickly. Run again to refresh staging with newer data;
 * that clears any earlier verification.
 */
/** How staging is made: a full copy of the live database, a light one (some tables' rows left out), or none. */
export type StagingOptions = {mode: 'full' | 'light' | 'skip'; lightTables: string[]}

/**
 * Staging skipped: the versions are kept for the switch-over, which deploys them straight onto the live addresses
 * after its backup. The migration counts as verified, marked as skipped.
 */
export async function recordSkippedStaging(
  job: Job,
  m: typeof schema.migrations.$inferSelect,
  d: Awaited<ReturnType<typeof loadDeployment>>,
  versions: Record<string, string>,
  by: string,
) {
  const picked: Record<string, string> = {}
  for (const c of d.components) {
    const v = versions[c.component.key] ?? c.link.version
    if (!v) throw new JobError(`Pick a version of ${c.component.name} for the switch-over`)
    picked[c.component.key] = v
  }
  await db.update(schema.migrations).set({stagingMode: 'skip', lightTables: null, stagingVersions: picked}).where(eq(schema.migrations.id, m.id))
  await setStage(m.id, 'verified', {verifiedBy: by, verifiedAt: new Date()})
  await job.log(
    `\n✓ Staging skipped. The switch-over deploys ${Object.entries(picked).map(([k, v]) => `${k} ${v}`).join(', ')} straight onto ` +
      `${Object.values(m.liveHostnames).flat().join(', ')} against ${m.liveDatabase}, after backing it up. Nothing has been tested first.`,
  )
}

export async function stageMigration(job: Job, migrationId: string, versions: Record<string, string>, by: string, opts: StagingOptions = {mode: 'full', lightTables: []}) {
  const m = await loadMigration(migrationId)
  if (await isLocalMigration(m)) return stageLocal(job, migrationId, versions, by, opts)
  if (m.stage === 'live') throw new JobError('This client has already switched over')
  const d = await loadDeployment(m.deploymentId)
  const clusterId = d.deployment.dbClusterId
  if (!clusterId) throw new JobError('This deployment has no database cluster')
  if (!d.server.publicIp) throw new JobError(`${d.server.name} has no public IP`)

  if (opts.mode === 'skip') {
    await job.log(`## Skipping staging for ${d.client.codename}: nothing is copied or deployed now, and the old backend keeps serving`)
    await job.log('\n### Database access')
    await allowServerOnCluster(job, clusterId, d.server)
    await job.log('\n### DNS')
    // Short TTLs now, so the switch takes effect quickly; the old TTL has to run out first (up to an hour).
    await pointDns(job, Object.values(m.liveHostnames).flat(), {from: null, to: null, ttl: 60})
    await job.log('Wait an hour before switching over, so resolvers drop the old, longer TTL.')
    return recordSkippedStaging(job, m, d, versions, by)
  }

  const exclude = opts.mode === 'light' ? opts.lightTables : []
  await job.log(`## Staging ${d.client.codename} on ${d.server.name}${exclude.length ? ' (light copy)' : ''}`)
  await setStatus(m.deploymentId, 'provisioning')

  try {
    await job.log('\n### Database access')
    await allowServerOnCluster(job, clusterId, d.server)

    // The backup must be of the live database, so the settings point at it while it runs.
    await useSettings(m, 'live', by)
    const backup = await backupDeployment(
      job,
      m.deploymentId,
      'pre-staging',
      by,
      exclude.length
        ? `Automatic, LIGHT copy of the live database for testing the migration (rows of ${exclude.join(', ')} left out); not a full backup, deleted once staging has it`
        : 'Automatic, copy of the live database for testing the migration',
      null,
      exclude,
    )
    await job.log(`\n### Copying it to ${m.stagingDatabase}`)
    const env = await deploymentEnv(m.deploymentId)
    const [bk] = await db.select().from(schema.backups).where(eq(schema.backups.id, backup!.backupId))
    try {
      await restoreInto(job, d.client.codename, clusterId, env, bk!, m.stagingDatabase)
    } finally {
      // A light copy isn't a backup anyone should restore: it goes as soon as staging has it (or failed to).
      if (exclude.length) await deleteLightCopy(job, bk!)
    }
    await db
      .update(schema.migrations)
      .set({stagingMode: exclude.length ? 'light' : 'full', lightTables: exclude.length ? exclude : null, stagingVersions: null})
      .where(eq(schema.migrations.id, m.id))
    await useSettings(m, 'staging', by)
    await job.log(`Staging uses ${m.stagingDatabase}; ${m.liveDatabase} is untouched and the old backend keeps using it`)

    await copyClientFiles(job, m, d)

    await job.log('\n### DNS')
    await ensureDns(job, Object.values(m.stagingHostnames).flat(), d.server.publicIp)
    await pointDns(job, Object.values(m.liveHostnames).flat(), {from: null, to: null, ttl: 60})
  } catch (e) {
    await setStatus(m.deploymentId, d.components.some((c) => c.link.version) ? 'degraded' : 'failed')
    throw e
  }

  await setHostnames(m.deploymentId, m.stagingHostnames)
  for (const c of d.components) {
    const version = versions[c.component.key] ?? c.link.version
    if (version) await deployComponent(job, m.deploymentId, c.component.key, version, by)
  }
  await setStage(m.id, 'staging', {verifiedBy: null, verifiedAt: null})
  const links = Object.values(m.stagingHostnames).flat().map((h) => `https://${h}`)
  await job.log(`\n✓ Staging is up: ${links.join(', ')}. Test it, then mark it verified on the client's page.`)
}

async function deleteLightCopy(job: Job, bk: typeof schema.backups.$inferSelect) {
  const target = await backupTarget()
  try {
    if (target && bk.status !== 'failed') await deleteObject(target, bk.bucket, bk.objectKey)
    await db.delete(schema.backups).where(eq(schema.backups.id, bk.id))
    await job.log('Deleted the light copy from the backup bucket (it was only for staging)')
  } catch (e) {
    await job.log(`! Couldn't delete the light copy ${bk.objectKey}: ${(e as Error).message}. Delete it under Backups; it isn't a full backup.`)
  }
}

/**
 * The switch: the old pm2 app is stopped, a final backup taken, DNS moved to the new server, then the apps are
 * deployed on the real hostnames against the real database. If any of that fails, DNS goes back and the old app is
 * started again.
 */
export async function switchOver(job: Job, migrationId: string, by: string) {
  const m = await loadMigration(migrationId)
  if (await isLocalMigration(m)) return switchOverLocal(job, migrationId, by)
  if (m.stage !== 'verified') throw new JobError('Staging has to be verified first')
  if (!m.sourceServerId) throw new JobError('The old server is gone')
  const d = await loadDeployment(m.deploymentId)
  const [source] = await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId))
  if (!source?.publicIp || !d.server.publicIp) throw new JobError('Both servers need a public IP')
  const liveHosts = Object.values(m.liveHostnames).flat()
  const zone = await baseZone()
  const custom = liveHosts.filter((h) => !h.endsWith('.' + zone.domain))
  await job.log(`## Switching ${d.client.codename} from ${source.name} to ${d.server.name}`)

  await job.log(`\n### Stopping the old backend (pm2 app ${m.pm2Name} on ${source.name})`)
  await job.agentOn(source.id, 'pm2Action', {pm2Action: {pm2Name: m.pm2Name, action: 'stop'}}, 2 * 60_000)
  await job.log('Stopped; it stays installed and can be started again')

  let dnsMoved = false
  try {
    await useSettings(m, 'live', by)
    await backupDeployment(job, m.deploymentId, 'pre-cutover', by, 'Automatic, right before switching to the new server')
    // Again, now that the old backend is stopped: anything uploaded there during staging comes along.
    await copyClientFiles(job, m, d)

    await job.log('\n### DNS')
    dnsMoved = true
    // The client's own domains (custom) are theirs to change; they're listed at the end.
    await pointDns(job, liveHosts.filter((h) => !custom.includes(h)), {from: source.publicIp, to: d.server.publicIp, ttl: 60, strict: true, create: true})

    await setHostnames(m.deploymentId, m.liveHostnames)
    for (const c of d.components) {
      // With staging skipped, nothing is deployed yet: the versions picked then.
      const version = c.link.version ?? m.stagingVersions?.[c.component.key]
      if (version) await deployComponent(job, m.deploymentId, c.component.key, version, by)
    }
  } catch (e) {
    await job.log('\n### Putting the old backend back')
    if (dnsMoved) await pointDns(job, liveHosts, {from: d.server.publicIp, to: source.publicIp, ttl: 60}).catch(() => {})
    await job.agentOn(source.id, 'pm2Action', {pm2Action: {pm2Name: m.pm2Name, action: 'start'}}, 2 * 60_000).catch(async (err: Error) => {
      await job.log(`! Couldn't start ${m.pm2Name} again: ${err.message}. Start it on ${source.name} by hand.`)
    })
    await useSettings(m, 'staging', by)
    await setHostnames(m.deploymentId, m.stagingHostnames)
    throw new JobError(
      `The switch failed, so the old backend was started again and DNS left on ${source.name}: ${(e as Error).message}. Refresh staging before trying again.`,
    )
  }

  // The client's own names are now served here and shown as custom domains, but their DNS is the client's to change.
  if (custom.length) {
    await recordCustomDomains(m, custom, by)
    await job.log('\n### Your own domains: change these now at their DNS provider')
    for (const [key, hosts] of Object.entries(m.liveHostnames)) {
      const target = hosts.find((h) => h.endsWith('.' + zone.domain))
      for (const h of hosts.filter((x) => custom.includes(x)))
        await job.log(`! ${h} (${key}): CNAME → ${target ?? d.server.publicIp}, or an A record → ${d.server.publicIp}. Until then it reaches ${source.name}, where the app is stopped.`)
    }
  }

  await job.log('\n### Cleaning up staging')
  await removeDns(job, Object.values(m.stagingHostnames).flat(), d.server.publicIp)
  if (d.deployment.dbClusterId) await dropDatabase(d.deployment.dbClusterId, m.stagingDatabase, job.log)
  await setStage(m.id, 'live', {switchedAt: new Date()})
  await job.log(
    `\n✓ ${d.client.codename} now runs on ${d.server.name}. DNS changes can take a minute or two to reach everyone, and the ` +
      `certificates are issued as soon as they do. The old pm2 app is stopped, not removed.`,
  )
}

/** Undoes the switch while the old server still exists: DNS back, the old app started, the new backend stopped. */
export async function switchBack(job: Job, migrationId: string, by: string) {
  const m = await loadMigration(migrationId)
  if (await isLocalMigration(m)) return switchBackLocal(job, migrationId, by)
  if (m.stage !== 'live') throw new JobError('This client has not switched over')
  if (!m.sourceServerId) throw new JobError('The old server is gone, so there is nothing to switch back to')
  const d = await loadDeployment(m.deploymentId)
  const [source] = await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId))
  if (!source?.publicIp || !d.server.publicIp) throw new JobError('Both servers need a public IP')
  await job.log(`## Switching ${d.client.codename} back to ${source.name}`)
  await startOldSearch(job, m, source.id)
  await job.agentOn(source.id, 'pm2Action', {pm2Action: {pm2Name: m.pm2Name, action: 'start'}}, 2 * 60_000)
  await job.log(`Started pm2 app ${m.pm2Name}`)
  await pointDns(job, Object.values(m.liveHostnames).flat(), {from: d.server.publicIp, to: source.publicIp, ttl: 60})
  for (const c of d.components.filter((c) => c.component.kind === 'api')) {
    await job.agent('componentAction', {componentAction: {code: d.client.codename, component: c.component.key, action: 'stop'}}, 3 * 60_000)
    await job.log(`Stopped the new ${c.component.name}`)
  }
  await setStatus(m.deploymentId, 'stopped')
  await setStage(m.id, 'verified', {switchedAt: null, verifiedBy: by, verifiedAt: new Date()})
  await job.log(`\n✓ ${source.name} serves ${d.client.codename} again. Switch over again from the client's page when ready.`)
}

const FILES_PART_SIZE = 16 * 1024 * 1024

/**
 * Copies the client's own files (public: logos and images; views: print templates; sketches; expenses) from the
 * old pm2 app's folder into the new backend's folders, through a temporary tar.gz in the backup bucket that is
 * deleted afterwards. The old server's files are only read.
 */
async function copyClientFiles(job: Job, m: typeof schema.migrations.$inferSelect, d: Awaited<ReturnType<typeof loadDeployment>>) {
  const apis = d.components.filter((c) => c.component.kind === 'api')
  if (!apis.length) return
  const [source] = m.sourceServerId ? await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId)) : []
  if (!source) throw new JobError('The old server is gone, so its files cannot be copied')
  for (const s of [source, d.server])
    if (compareVersions(s.agentVersion ?? '0', MIGRATE_AGENT_SINCE) < 0)
      throw new JobError(`Copying the client's files needs agent ${MIGRATE_AGENT_SINCE} or later on ${s.name}. Update it on the server's page.`)
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')

  const code = d.client.codename
  await job.log(`\n### Copying ${code}'s files (public, views, sketches, expenses) from ${source.name}`)
  const key = `${target.prefix}/${code}/migration/${code}-files-${Date.now()}.tar.gz`
  const {uploadId, urls} = await startUpload(target, key, 1000, 6 * 3600)
  try {
    await job.agentOn(source.id, 'packLegacyFiles', {packLegacyFiles: {pm2Name: m.pm2Name, partSize: FILES_PART_SIZE, partUrls: urls}}, 6 * 3600_000)
    const size = await finishUpload(target, key, uploadId)
    await job.log(`Packed: ${(size / 1e6).toFixed(1)} MB compressed`)
  } catch (e) {
    await abortUpload(target, key, uploadId)
    throw new JobError(`Copying the files failed: ${(e as Error).message}`)
  }
  try {
    const url = await downloadUrl(target, target.bucket, key, 6 * 3600)
    for (const c of apis) await job.agent('unpackFiles', {unpackFiles: {code, component: c.component.key, url}}, 6 * 3600_000)
  } finally {
    await deleteObject(target, target.bucket, key).catch(() => {})
  }
}

/**
 * Abandons a migration that hasn't switched over (or was switched back). Everything made on the new side goes: the
 * deployment's containers and files, the staging DNS records and database, the copies of the live database taken
 * for staging, and the client record. The live DNS records get a normal TTL back. The old server and the live
 * database aren't touched, so the client can be migrated again later.
 */
export async function cancelMigration(job: Job, migrationId: string, by: string) {
  const m = await loadMigration(migrationId)
  if (m.stage === 'live') throw new JobError('This client runs on the new server; switch back first, then cancel')
  const d = await loadDeployment(m.deploymentId)
  if (await isLocalMigration(m)) {
    await cancelLocal(job, migrationId)
    await job.log('')
    // The containers, their files and the client record. The live database is pm2's and stays.
    await removeDeployment(job, m.deploymentId, by)
    await job.log(`\n✓ Cancelled. pm2 app ${m.pm2Name} keeps serving and can be moved again from Migrations.`)
    return
  }
  await job.log(`## Cancelling the migration of ${d.client.codename}; nothing on the old server changes`)

  const [source] = m.sourceServerId ? await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId)) : []
  if (source?.publicIp) {
    await job.log('\n### Live DNS')
    await pointDns(job, Object.values(m.liveHostnames).flat(), {from: source.publicIp, to: null, ttl: 3600})
  }
  if (d.server.publicIp) {
    await job.log('\n### Staging DNS')
    await removeDns(job, Object.values(m.stagingHostnames).flat(), d.server.publicIp)
  }

  const copies = await db
    .select()
    .from(schema.backups)
    .where(and(eq(schema.backups.deploymentId, m.deploymentId), eq(schema.backups.reason, 'pre-staging')))
  const target = copies.length ? await backupTarget() : null
  if (target) {
    await job.log('\n### Copies of the live database taken for staging')
    const gone: string[] = []
    for (const b of copies) {
      try {
        if (b.status !== 'failed') await deleteObject(target, b.bucket, b.objectKey)
        gone.push(b.id)
        await job.log(`Deleted ${b.objectKey}`)
      } catch (e) {
        await job.log(`! Couldn't delete ${b.objectKey}: ${(e as Error).message}; it stays under Backups`)
      }
    }
    if (gone.length) await db.delete(schema.backups).where(inArray(schema.backups.id, gone))
  }

  await job.log('')
  // The containers and files on the new server, the staging database and the client record (with the migration).
  // The live database is kept because the migration isn't live.
  await removeDeployment(job, m.deploymentId, by)
  await job.log(`\n✓ Migration cancelled. ${m.pm2Name} keeps running on the old server and can be migrated again from Migrations.`)
}

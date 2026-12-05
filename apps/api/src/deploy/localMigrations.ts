// Moving a client on a local server (a machine at the client's site) from pm2 to containers on the same machine. The
// stages are the cloud migration's (see migrations.ts), with the tunnel doing what DNS does there:
//
//   staging   <db>_staging is made on the machine's Postgres, a full copy of the live database; the client's files
//             are copied from the pm2 app's folder; the containers run against the copy, published on a staging
//             tunnel name (<name>staging / <name>stagingapi) through the local Caddy. pm2 keeps serving.
//   verified  a person checked staging
//   live      the pm2 app is stopped (not removed), a backup of the live database is taken on the machine, the
//             containers are deployed on the client's own tunnel names against the live database, and that tunnel
//             goes to the local Caddy. If any of that fails, the tunnel goes back and the pm2 app is started again.
//
// Nothing leaves the machine: no copy through the bucket, no DNS.
import {and, eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {startOldSearch} from './oldSearch.ts'
import {type Job, JobError} from './jobs.ts'
import {deployComponent, loadDeployment, setStatus} from './deployments.ts'
import {applyTunnelsInJob, LOCAL_CADDY_PORT} from './tunnels.ts'
import {backupLocalDatabase, isWindowsApp, windowsNotReady} from './localbackups.ts'
import {nightlyConfig} from './nightly.ts'
import {compareVersions} from '../agent/release.ts'
import {loadMigration, recordSkippedStaging, setHostnames, setStage, type StagingOptions, useSettings} from './migrations.ts'
import {applyLan, disableLan, lanAgentProblem, lanPorts, suggestedLan} from './lan.ts'

export const LOCAL_MIGRATE_AGENT_SINCE = '0.13.0'

type Migration = typeof schema.migrations.$inferSelect

/** Whether a migration moves a client to containers on its own local server. */
export async function isLocalMigration(m: Migration) {
  if (!m.tunnelId || !m.sourceServerId) return false
  const [dep] = await db.select({serverId: schema.deployments.serverId}).from(schema.deployments).where(eq(schema.deployments.id, m.deploymentId))
  return dep?.serverId === m.sourceServerId
}

export const stagingTunnelName = (liveName: string) => `${liveName}staging`

async function liveTunnel(m: Migration) {
  const [t] = m.tunnelId ? await db.select().from(schema.tunnels).where(eq(schema.tunnels.id, m.tunnelId)) : []
  if (!t) throw new JobError("This client's tunnel is gone. Add it again on the server's page, then try again.")
  return t
}

async function checkAgent(d: Awaited<ReturnType<typeof loadDeployment>>, m: Migration) {
  if (compareVersions(d.server.agentVersion ?? '0', LOCAL_MIGRATE_AGENT_SINCE) < 0)
    throw new JobError(`Moving to containers on a local server needs agent ${LOCAL_MIGRATE_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`)
  const windows = isWindowsApp(d.server, m.pm2Name) ? windowsNotReady(d.server) : null
  if (windows) throw new JobError(windows)
}

async function copyFiles(job: Job, m: Migration, d: Awaited<ReturnType<typeof loadDeployment>>) {
  for (const c of d.components.filter((c) => c.component.kind === 'api')) {
    await job.log(`\n### Copying ${d.client.codename}'s files (public, views, sketches, expenses) from pm2 app ${m.pm2Name}`)
    await job.agent('copyLegacyFiles', {copyLegacyFiles: {pm2Name: m.pm2Name, code: d.client.codename, component: c.component.key}}, 3 * 3600_000)
  }
}

/** The staging tunnel row, made if it isn't there: both names to the local Caddy. */
async function ensureStagingTunnel(m: Migration, d: Awaited<ReturnType<typeof loadDeployment>>, liveName: string) {
  const name = stagingTunnelName(liveName)
  const [existing] = await db.select().from(schema.tunnels).where(eq(schema.tunnels.name, name))
  if (existing && existing.serverId !== d.server.id) throw new JobError(`The tunnel name ${name} is used by another server`)
  if (!existing)
    await db.insert(schema.tunnels).values({
      serverId: d.server.id,
      name,
      clientId: d.client.id,
      frontendPort: LOCAL_CADDY_PORT,
      backendPort: LOCAL_CADDY_PORT,
      viaCaddy: true,
      createdBy: 'migration',
    })
  return name
}

async function removeStagingTunnel(serverId: string, liveName: string) {
  const removed = await db
    .delete(schema.tunnels)
    .where(and(eq(schema.tunnels.serverId, serverId), eq(schema.tunnels.name, stagingTunnelName(liveName))))
    .returning({id: schema.tunnels.id})
  return removed.length > 0
}

const setViaCaddy = (tunnelId: string, viaCaddy: boolean) => db.update(schema.tunnels).set({viaCaddy}).where(eq(schema.tunnels.id, tunnelId))

/** Agent version for light copies, and for full copies made several tables at a time (older agents copy one by one). */
export const STAGING_MODES_SINCE = '0.18.0'

export async function stageLocal(job: Job, migrationId: string, versions: Record<string, string>, by: string, opts: StagingOptions) {
  const m = await loadMigration(migrationId)
  if (m.stage === 'live') throw new JobError('This client has already switched over')
  const d = await loadDeployment(m.deploymentId)
  await checkAgent(d, m)
  const tunnel = await liveTunnel(m)
  if (opts.mode === 'skip') return skipStaging(job, m, d, versions, by)
  if (opts.mode === 'light' && compareVersions(d.server.agentVersion ?? '0', STAGING_MODES_SINCE) < 0)
    throw new JobError(`A light staging copy needs agent ${STAGING_MODES_SINCE} or later on ${d.server.name}. Update it on the server's page.`)
  await job.log(`## Staging ${d.client.codename} in containers on ${d.server.name}, beside pm2 app ${m.pm2Name}`)
  await setStatus(m.deploymentId, 'provisioning')

  try {
    const exclude = opts.mode === 'light' ? opts.lightTables : []
    await job.log(`\n### Copying ${m.liveDatabase} to ${m.stagingDatabase} on the machine's Postgres${exclude.length ? ' (light copy)' : ''}`)
    await job.agent(
      'localDatabase',
      {localDatabase: {action: 'clone', pm2Name: m.pm2Name, database: m.liveDatabase, ...(exclude.length ? {excludeTableData: exclude} : {})}},
      6 * 3600_000,
    )
    await db
      .update(schema.migrations)
      .set({stagingMode: exclude.length ? 'light' : 'full', lightTables: exclude.length ? exclude : null, stagingVersions: null})
      .where(eq(schema.migrations.id, m.id))
    await useSettings(m, 'staging', by)
    await job.log(`Staging uses ${m.stagingDatabase}; ${m.liveDatabase} is untouched and pm2 keeps using it`)

    await copyFiles(job, m, d)

    await job.log('\n### Tunnel')
    const name = await ensureStagingTunnel(m, d, tunnel.name)
    await job.log(`Staging is published as ${name} (front end) and ${name}api (API), both to the local Caddy`)
    await applyTunnelsInJob(job, d.server.id)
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

/** Staging skipped: nothing is copied or deployed now; the switch-over deploys the picked versions on the live names. */
async function skipStaging(job: Job, m: Migration, d: Awaited<ReturnType<typeof loadDeployment>>, versions: Record<string, string>, by: string) {
  await job.log(`## Skipping staging for ${d.client.codename}: nothing is copied or deployed now, and pm2 app ${m.pm2Name} keeps serving`)
  // A staging tunnel name left from an earlier staging isn't needed any more.
  const tunnel = await liveTunnel(m)
  if (await removeStagingTunnel(d.server.id, tunnel.name)) await applyTunnelsInJob(job, d.server.id).catch(async (err: Error) => job.log(`! ${err.message}`))
  await recordSkippedStaging(job, m, d, versions, by)
}

export async function switchOverLocal(job: Job, migrationId: string, by: string) {
  const m = await loadMigration(migrationId)
  if (m.stage !== 'verified') throw new JobError('Staging has to be verified first')
  const d = await loadDeployment(m.deploymentId)
  await checkAgent(d, m)
  const tunnel = await liveTunnel(m)
  // Never set (a move prepared before this existed): on by default, on the ports the tunnel shows nginx and pm2 use.
  if (!d.deployment.lanAccess) {
    const suggested = await suggestedLan(m)
    if (suggested && Object.keys(suggested.ports).length) {
      await db.update(schema.deployments).set({lanAccess: suggested}).where(eq(schema.deployments.id, m.deploymentId))
      d.deployment.lanAccess = suggested
    }
  }
  const lan = d.deployment.lanAccess && Object.keys(lanPorts(d, d.deployment.lanAccess)).length ? d.deployment.lanAccess : null
  if (lan) {
    const problem = lanAgentProblem(d)
    if (problem) throw new JobError(`${problem} (or turn local network access off for this client first)`)
  }
  await job.log(`## Switching ${d.client.codename} on ${d.server.name} from pm2 app ${m.pm2Name} to its containers`)

  await job.log(`\n### Stopping pm2 app ${m.pm2Name}`)
  await job.agent('pm2Action', {pm2Action: {pm2Name: m.pm2Name, action: 'stop'}}, 2 * 60_000)
  await job.log('Stopped; it stays installed and can be started again')

  let tunnelMoved = false
  let lanTaken = false
  try {
    await useSettings(m, 'live', by)
    await job.log('')
    await backupBeforeSwitch(job, m, d, by)
    // Again, now that pm2 is stopped: anything uploaded there during staging comes along.
    await copyFiles(job, m, d)

    await setHostnames(m.deploymentId, m.liveHostnames)
    for (const c of d.components) {
      // With staging skipped, nothing is deployed yet: the versions picked then.
      const version = c.link.version ?? m.stagingVersions?.[c.component.key]
      if (version) await deployComponent(job, m.deploymentId, c.component.key, version, by)
    }

    await job.log('\n### Tunnel')
    tunnelMoved = true
    await setViaCaddy(tunnel.id, true)
    await applyTunnelsInJob(job, d.server.id)

    if (lan) {
      // nginx's site and pm2 (stopped above) give their ports on the site's network to the containers.
      lanTaken = true
      await applyLan(job, m.deploymentId)
    }
  } catch (e) {
    await job.log('\n### Putting pm2 back')
    if (lanTaken) await disableLan(job, m.deploymentId).catch(async (err: Error) => job.log(`! Couldn't give the local network ports back: ${err.message}`))
    if (tunnelMoved) {
      await setViaCaddy(tunnel.id, false)
      await applyTunnelsInJob(job, d.server.id).catch(async (err: Error) => job.log(`! Couldn't point the tunnel back: ${err.message}`))
    }
    await job.agent('pm2Action', {pm2Action: {pm2Name: m.pm2Name, action: 'start'}}, 2 * 60_000).catch(async (err: Error) => {
      await job.log(`! Couldn't start ${m.pm2Name} again: ${err.message}. Start it on ${d.server.name} by hand (pm2 start ${m.pm2Name}).`)
    })
    await useSettings(m, 'staging', by)
    await setHostnames(m.deploymentId, m.stagingHostnames)
    throw new JobError(`The switch failed, so pm2 app ${m.pm2Name} was started again and the tunnel left on it: ${(e as Error).message}. Refresh staging before trying again.`)
  }

  await job.log('\n### Cleaning up staging')
  if (await removeStagingTunnel(d.server.id, tunnel.name)) await applyTunnelsInJob(job, d.server.id).catch(async (err: Error) => job.log(`! ${err.message}`))
  await job.agent('localDatabase', {localDatabase: {action: 'drop', pm2Name: m.pm2Name, database: m.liveDatabase}}, 10 * 60_000).catch(async (err: Error) => {
    await job.log(`! Couldn't drop ${m.stagingDatabase}: ${err.message}`)
  })
  await setStage(m.id, 'live', {switchedAt: new Date()})
  await linkLocalDatabase(m, d.server.id, m.deploymentId)
  await job.log(`\n✓ ${d.client.codename} now runs in containers on ${d.server.name}. pm2 app ${m.pm2Name} is stopped, not removed.`)
}

/** The backup before the switch or an update, on the machine (and off-site after, if the server's Off-site switch is on). */
export {backupBeforeSwitch as backupLocalForDeployment}
async function backupBeforeSwitch(job: Job, m: Migration, d: Awaited<ReturnType<typeof loadDeployment>>, by: string) {
  const found = (d.server.inventory?.databases ?? []).find((x) => x.pm2Names.includes(m.pm2Name) && x.database === m.liveDatabase)
  let [ldb] = await db
    .select()
    .from(schema.localDatabases)
    .where(and(eq(schema.localDatabases.serverId, d.server.id), eq(schema.localDatabases.database, m.liveDatabase)))
  if (!ldb && found) {
    ;[ldb] = await db
      .insert(schema.localDatabases)
      .values({serverId: d.server.id, pm2Name: m.pm2Name, host: found.host, port: found.port, database: found.database, label: d.client.displayName})
      .onConflictDoNothing()
      .returning()
  }
  if (!ldb) throw new JobError(`The agent doesn't report ${m.liveDatabase} on ${d.server.name}, so it can't be backed up before the switch; refresh the inventory`)
  const {localKeepDays} = await nightlyConfig()
  await backupLocalDatabase(job, ldb.id, 'manual', by, localKeepDays)
}

/**
 * Its database's backups follow the client: once it runs in containers they read the deployment's settings (and a
 * restore stops its containers); back on pm2 they read the pm2 app's .env again.
 */
async function linkLocalDatabase(m: Migration, serverId: string, deploymentId: string | null) {
  await db
    .update(schema.localDatabases)
    .set({deploymentId})
    .where(and(eq(schema.localDatabases.serverId, serverId), eq(schema.localDatabases.database, m.liveDatabase)))
}

/** Back to pm2: it's started, the tunnel goes back to it, and the containers' backend is stopped. */
export async function switchBackLocal(job: Job, migrationId: string, by: string) {
  const m = await loadMigration(migrationId)
  if (m.stage !== 'live') throw new JobError('This client has not switched over')
  const d = await loadDeployment(m.deploymentId)
  const tunnel = await liveTunnel(m)
  await job.log(`## Switching ${d.client.codename} on ${d.server.name} back to pm2 app ${m.pm2Name}`)
  // The local network ports go back to nginx and pm2 first: pm2's backend needs its port.
  await disableLan(job, m.deploymentId)
  await startOldSearch(job, m, d.server.id)
  await job.agent('pm2Action', {pm2Action: {pm2Name: m.pm2Name, action: 'start'}}, 2 * 60_000)
  await job.log(`Started pm2 app ${m.pm2Name}`)
  await setViaCaddy(tunnel.id, false)
  await applyTunnelsInJob(job, d.server.id)
  for (const c of d.components.filter((c) => c.component.kind === 'api')) {
    await job.agent('componentAction', {componentAction: {code: d.client.codename, component: c.component.key, action: 'stop'}}, 3 * 60_000)
    await job.log(`Stopped the container ${c.component.name}`)
  }
  await setStatus(m.deploymentId, 'stopped')
  await setStage(m.id, 'verified', {switchedAt: null, verifiedBy: by, verifiedAt: new Date()})
  await linkLocalDatabase(m, d.server.id, null)
  await job.log(`\n✓ pm2 serves ${d.client.codename} again. Switch over again from the client's page when ready.`)
}

/** Abandons the move: the staging tunnel and database go, then the containers and the client record. pm2 isn't touched. */
export async function cancelLocal(job: Job, migrationId: string) {
  const m = await loadMigration(migrationId)
  if (m.stage === 'live') throw new JobError('This client runs in containers; switch back first, then cancel')
  const d = await loadDeployment(m.deploymentId)
  const tunnel = await liveTunnel(m).catch(() => null)
  await job.log(`## Cancelling the move of ${d.client.codename} to containers; pm2 app ${m.pm2Name} isn't touched`)
  if (tunnel) {
    await job.log('\n### Staging tunnel')
    await setViaCaddy(tunnel.id, false)
    await removeStagingTunnel(d.server.id, tunnel.name)
    await applyTunnelsInJob(job, d.server.id).catch(async (err: Error) => job.log(`! ${err.message}`))
  }
  await job.log('\n### Staging database')
  await job.agent('localDatabase', {localDatabase: {action: 'drop', pm2Name: m.pm2Name, database: m.liveDatabase}}, 10 * 60_000).catch(async (err: Error) => {
    await job.log(`! Couldn't drop ${m.stagingDatabase}: ${err.message}`)
  })
}

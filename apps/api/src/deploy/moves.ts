// Moving a client the dashboard runs from one of its servers to another. The database stays where it is (on its
// cluster); what moves is the containers, the client's files and the DNS.
//
//   1. checks: the new server is set up, both agents can pack and unpack files, nothing else is running
//   2. the new server is let into the database cluster, and a backup is taken
//   3. the backend on the old server is stopped (the client is down from here), its files are copied across
//   4. DNS moves to the new server and every component is deployed there at the version it runs now
//   5. the old server's containers and Caddy routes are removed; its files are kept until removed by hand
//
// If step 3 or 4 fails, DNS goes back, the deployment stays on the old server and its backend is started again.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {type Job, JobError} from './jobs.ts'
import {allowServerOnCluster, baseZone, deployComponent, loadDeployment, serverNotReady, setStatus} from './deployments.ts'
import {pointDns} from './migrations.ts'
import {backupDeployment} from './backups.ts'
import {abortUpload, backupTarget, deleteObject, downloadUrl, finishUpload, startUpload} from './spaces.ts'
import {compareVersions} from '../agent/release.ts'

/** packFiles (old server) and unpackFiles (new server). */
export const MOVE_AGENT_SINCE = '0.8.0'
const FILES_PART_SIZE = 16 * 1024 * 1024

type Server = typeof schema.servers.$inferSelect

/** Why a deployment can't move to `target` right now, or null. Checked before the task starts and again inside it. */
export async function moveBlocker(deploymentId: string, target: Server | undefined) {
  const d = await loadDeployment(deploymentId)
  if (!target) return 'Pick a server to move to'
  if (target.id === d.server.id) return `${d.client.codename} already runs on ${target.name}`
  const notReady = serverNotReady(target)
  if (notReady) return `${target.name}: ${notReady}`
  if (!target.publicIp || !d.server.publicIp) return 'Both servers need a public IP'
  for (const s of [d.server, target])
    if (compareVersions(s.agentVersion ?? '0', MOVE_AGENT_SINCE) < 0) return `Moving needs agent ${MOVE_AGENT_SINCE} or later on ${s.name} (it's on ${s.agentVersion ?? 'an unknown version'})`
  if (!(await backupTarget())) return 'The backup bucket has to be set up first (Settings → Deploy → Backups): the files travel through it'
  if (!d.components.some((c) => c.link.version)) return 'Nothing is deployed yet; change the server by deploying it there instead'
  const [migration] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  if (migration && migration.stage !== 'live') return 'This client is in the middle of a migration; finish or cancel it first'
  return null
}

export async function moveDeployment(job: Job, deploymentId: string, targetServerId: string, by: string) {
  const [target] = await db.select().from(schema.servers).where(eq(schema.servers.id, targetServerId))
  const blocked = await moveBlocker(deploymentId, target)
  if (blocked) throw new JobError(blocked)
  const d = await loadDeployment(deploymentId)
  const source = d.server
  const to = target!
  const code = d.client.codename
  const apis = d.components.filter((c) => c.component.kind === 'api' && c.link.version)
  const deployed = d.components.filter((c) => c.link.version)
  const zone = await baseZone()
  const hosts = deployed.flatMap((c) => c.link.hostnames)
  const managedHosts = hosts.filter((h) => h.endsWith('.' + zone.domain))
  await job.log(`## Moving ${code} from ${source.name} to ${to.name}`)

  await job.log('\n### Database access')
  if (d.deployment.dbClusterId) await allowServerOnCluster(job, d.deployment.dbClusterId, to)
  await backupDeployment(job, deploymentId, 'pre-move', by, `Automatic, before moving from ${source.name} to ${to.name}`)

  await job.log('\n### Lowering the DNS TTL, so the switch reaches everyone quickly')
  await pointDns(job, managedHosts, {from: source.publicIp, to: null, ttl: 60})

  let stopped = false
  let dnsMoved = false
  let switched = false
  try {
    await job.log(`\n### Stopping the backend on ${source.name} (${code} is down from here until it runs on ${to.name})`)
    for (const c of apis) {
      await job.agentOn(source.id, 'componentAction', {componentAction: {code, component: c.component.key, action: 'stop'}}, 3 * 60_000)
      stopped = true
      await job.log(`Stopped ${c.component.name}`)
    }
    for (const c of apis) await copyFiles(job, code, c.component.key, source, to)

    await job.log('\n### DNS')
    dnsMoved = true
    await pointDns(job, managedHosts, {from: source.publicIp, to: to.publicIp, ttl: 60, create: true})

    await db.update(schema.deployments).set({serverId: to.id}).where(eq(schema.deployments.id, deploymentId))
    switched = true
    for (const c of deployed) await deployComponent(job, deploymentId, c.component.key, c.link.version!, by)
  } catch (e) {
    await job.log(`\n### Putting ${code} back on ${source.name}`)
    if (switched) await db.update(schema.deployments).set({serverId: source.id}).where(eq(schema.deployments.id, deploymentId))
    if (dnsMoved) await pointDns(job, managedHosts, {from: to.publicIp, to: source.publicIp, ttl: 60}).catch(() => {})
    if (stopped)
      for (const c of apis)
        await job.agentOn(source.id, 'componentAction', {componentAction: {code, component: c.component.key, action: 'start'}}, 3 * 60_000).catch(async (err: Error) => {
          await job.log(`! Couldn't start ${c.component.name} on ${source.name} again: ${err.message}. Start it from the client's page.`)
        })
    // Containers half-started on the new server are removed, so it doesn't keep a second copy.
    if (switched)
      await job.agentOn(to.id, 'removeDeployment', {removeDeployment: {code, deleteFiles: false}}, 5 * 60_000).catch(() => {})
    await setStatus(deploymentId, 'healthy')
    throw new JobError(`The move failed, so ${code} was put back on ${source.name}: ${(e as Error).message}`)
  }

  await job.log(`\n### Removing ${code}'s containers from ${source.name}`)
  await job.agentOn(source.id, 'removeDeployment', {removeDeployment: {code, deleteFiles: false}}, 5 * 60_000).catch(async (err: Error) => {
    await job.log(`! Couldn't remove them: ${err.message}. They're stopped; remove them later from the cleanup report.`)
  })
  await job.log(`Its files stay in /opt/deployer/${code} on ${source.name} until you remove them.`)

  const custom = hosts.filter((h) => !h.endsWith('.' + zone.domain))
  if (custom.length) {
    await job.log('\n### Your own domains')
    await job.log(`Those pointing at a ${zone.domain} name (CNAME) follow on their own. Any with an A record need it changed to ${to.publicIp}: ${custom.join(', ')}`)
  }
  await pointDns(job, managedHosts, {from: to.publicIp, to: null, ttl: 300}).catch(() => {})
  await job.log(
    `\n✓ ${code} now runs on ${to.name}. DNS changes take a minute or two to reach everyone; certificates are issued as soon as they do. ` +
      `Search results fill in again at the backend's nightly search resync.`,
  )
}

/** The client's files from a deployed backend on one server to the same backend on another, through the backup bucket. */
async function copyFiles(job: Job, code: string, component: string, from: Server, to: Server) {
  const target = (await backupTarget())!
  await job.log(`\n### Copying ${code}'s files (public, views, sketches, expenses) to ${to.name}`)
  const key = `${target.prefix}/${code}/move/${code}-files-${Date.now()}.tar.gz`
  const {uploadId, urls} = await startUpload(target, key, 1000, 6 * 3600)
  try {
    await job.agentOn(from.id, 'packFiles', {packFiles: {code, component, partSize: FILES_PART_SIZE, partUrls: urls}}, 6 * 3600_000)
    const size = await finishUpload(target, key, uploadId)
    await job.log(`Packed: ${(size / 1e6).toFixed(1)} MB compressed`)
  } catch (e) {
    await abortUpload(target, key, uploadId)
    throw new JobError(`Copying the files failed: ${(e as Error).message}`)
  }
  try {
    const url = await downloadUrl(target, target.bucket, key, 6 * 3600)
    await job.agentOn(to.id, 'unpackFiles', {unpackFiles: {code, component, url}}, 6 * 3600_000)
  } finally {
    await deleteObject(target, target.bucket, key).catch(() => {})
  }
}

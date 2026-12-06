// Database backups: the client's server runs pg_dump and streams it into the backup bucket (see spaces.ts). Each
// backup is a row in `backups`, kept after its client is deleted.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {deploymentEnv, loadDeployment} from './deployments.ts'
import {abortUpload, backupTarget, downloadUrl, finishUpload, startUpload} from './spaces.ts'
import {createRestoreCopy, dropDatabase, swapInCopy} from './postgres.ts'

export type BackupReason = (typeof schema.backups.$inferInsert)['reason']

export const BACKUP_AGENT_SINCE = '0.5.1'
export const RESTORE_AGENT_SINCE = '0.6.1'
/** Agents before this refuse database user names with a hyphen in them. */
export const HYPHEN_USER_AGENT_SINCE = '0.17.1'

/** Says plainly that the agent needs updating, instead of letting it fail with "bad database or user name". */
async function checkUserNameAgent(job: Job, username: string, serverId = job.serverId) {
  if (!username.includes('-')) return
  const [server] = await db
    .select({name: schema.servers.name, agentVersion: schema.servers.agentVersion})
    .from(schema.servers)
    .where(eq(schema.servers.id, serverId))
  if (server && compareVersions(server.agentVersion ?? '0', HYPHEN_USER_AGENT_SINCE) < 0)
    throw new JobError(
      `The database user name has a hyphen in it, which agents before ${HYPHEN_USER_AGENT_SINCE} refuse. Update the agent on ${server.name} (its page has the button), then try again.`,
    )
}

const PART_SIZE = 16 * 1024 * 1024
const MAX_PARTS = 1000 // 16 GB
const UPLOAD_HOURS = 6

function stamp(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) // 20261202-163055
}

/**
 * Backs up a deployment's database as one step of a job. Throws (and records the failure) if anything goes wrong,
 * so a step that depends on the backup, like deleting the client, doesn't go ahead.
 */
export async function backupDeployment(
  job: Job,
  deploymentId: string,
  reason: BackupReason,
  by: string,
  description: string,
  restoreOf: string | null = null,
  /** Only for a light staging copy: tables whose rows are left out. Such a backup is deleted once staging has it. */
  excludeTableData: string[] = [],
  /** The server that runs pg_dump, when not the client's own (a database move dumps a cluster from a cloud server). */
  runOn: {id: string; name: string; agentVersion: string | null} | null = null,
) {
  const d = await loadDeployment(deploymentId)
  const code = d.client.codename
  // A client in containers on a local machine uses the machine's own Postgres: a local backup instead.
  if (d.server.kind === 'local' && !d.deployment.dbClusterId) {
    const {backupLocalClient} = await import('./localbackups.ts')
    await backupLocalClient(job, deploymentId, reason === 'nightly', by, description)
    return null
  }
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  if (!d.deployment.dbClusterId || !d.deployment.databaseName) throw new JobError('This client has no database to back up')
  const runner = runOn ?? d.server
  if (compareVersions(runner.agentVersion ?? '0', BACKUP_AGENT_SINCE) < 0)
    throw new JobError(`Backups need agent ${BACKUP_AGENT_SINCE} or later on ${runner.name}. Update it on the server's page.`)
  const env = await deploymentEnv(deploymentId)
  for (const k of ['DB2_HOST', 'DB2_PORT', 'DB2_DATABASE', 'DB2_USERNAME', 'DB2_PASSWORD'])
    if (!env[k]) throw new JobError(`${k} is missing from the deployment's settings`)

  await checkUserNameAgent(job, env.DB2_USERNAME!, runner.id)
  if (excludeTableData.length && compareVersions(d.server.agentVersion ?? '0', '0.18.0') < 0)
    throw new JobError(`A light staging copy needs agent 0.18.0 or later on ${d.server.name}. Update it on the server's page.`)
  await job.log(`\n### Backup of ${d.deployment.databaseName} (${reason})`)
  const key = `${target.prefix}/${code}/${code}-${stamp()}-${reason}.dump`
  const [row] = await db
    .insert(schema.backups)
    .values({
      deploymentId,
      codename: code,
      databaseName: d.deployment.databaseName,
      reason,
      description,
      restoreOf,
      bucket: target.bucket,
      objectKey: key,
      taskId: job.taskId,
      requestedBy: by,
    })
    .returning({id: schema.backups.id})
  const backupId = row!.id
  await job.log(`Destination: ${target.bucket}/${key} (${target.region})`)

  const {uploadId, urls} = await startUpload(target, key, MAX_PARTS, UPLOAD_HOURS * 3600)
  try {
    await job.agentOn(
      runner.id,
      'backupDatabase',
      {
        backupDatabase: {
          code,
          host: env.DB2_HOST!,
          port: Number(env.DB2_PORT),
          database: env.DB2_DATABASE!,
          username: env.DB2_USERNAME!,
          password: env.DB2_PASSWORD!,
          ssl: env.DB2_SSL !== 'false',
          partSize: PART_SIZE,
          partUrls: urls,
          ...(excludeTableData.length ? {excludeTableData} : {}),
        },
      },
      UPLOAD_HOURS * 3600_000,
    )
    const size = await finishUpload(target, key, uploadId)
    await db
      .update(schema.backups)
      .set({status: 'succeeded', sizeBytes: size, finishedAt: new Date()})
      .where(eq(schema.backups.id, backupId))
    await job.log(`✓ Backup stored: ${(size / 1e6).toFixed(1)} MB`)
    return {backupId, key, size}
  } catch (e) {
    await abortUpload(target, key, uploadId)
    await db
      .update(schema.backups)
      .set({status: 'failed', error: (e as Error).message, finishedAt: new Date()})
      .where(eq(schema.backups.id, backupId))
    throw new JobError(`Backup failed: ${(e as Error).message}`)
  }
}

/** "2 Dec 2026, 16:30:55 UTC": how a backup is named in logs and descriptions. */
export function backupTime(d: Date) {
  return d.toLocaleString('en-GB', {dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC'}) + ' UTC'
}

/**
 * Restores one of a deployment's own backups. The current database is backed up first, then the backup is restored
 * into an empty copy while the apps keep running. Only once that has fully worked is the backend stopped, the copy
 * renamed into place and the backend started again, so a failed restore leaves the live database as it was.
 */
export async function restoreDeployment(job: Job, deploymentId: string, backupId: string, by: string) {
  const d = await loadDeployment(deploymentId)
  const [migrating] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  if (migrating && migrating.stage !== 'live')
    throw new JobError('This client is still being migrated and its old backend uses the database; restores work once it has switched over')
  const [bk] = await db.select().from(schema.backups).where(eq(schema.backups.id, backupId))
  if (!bk || bk.status !== 'succeeded') throw new JobError('That backup does not exist or did not finish')
  if (bk.deploymentId !== deploymentId) throw new JobError("That backup belongs to another client; only a client's own backups can be restored")
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  const clusterId = d.deployment.dbClusterId
  const live = d.deployment.databaseName
  if (d.server.kind === 'local' && !clusterId)
    throw new JobError(`${d.client.codename}'s database is ${d.server.name}'s own Postgres; restore it from its backups on the client page's Database card`)
  if (!clusterId || !live) throw new JobError('This client has no database')
  if (compareVersions(d.server.agentVersion ?? '0', RESTORE_AGENT_SINCE) < 0)
    throw new JobError(`Restores need agent ${RESTORE_AGENT_SINCE} or later on ${d.server.name}. Update it on the server's page.`)
  const env = await deploymentEnv(deploymentId)
  for (const k of ['DB2_HOST', 'DB2_PORT', 'DB2_USERNAME', 'DB2_PASSWORD'])
    if (!env[k]) throw new JobError(`${k} is missing from the deployment's settings`)
  const owner = env.DB2_USERNAME!
  const copy = `${live}_restoring`
  const old = `${live}_before_restore`
  if (old.length > 63) throw new JobError(`The database name ${live} is too long to restore alongside`)
  const when = backupTime(bk.createdAt)

  await job.log(`## Restoring ${live} from the backup of ${when}`)
  if (bk.description) await job.log(`Backup description: ${bk.description}`)

  // 1. Whatever is there now is kept, so the restore itself can be undone.
  await backupDeployment(job, deploymentId, 'pre-restore', by, 'Automatic, before restoring a backup', bk.id)

  // 2. Restore into an empty copy; the live database and the apps carry on meanwhile.
  await job.log('\n### Restoring into a copy of the database')
  try {
    await restoreInto(job, d.client.codename, clusterId, env, bk, copy)
  } catch (e) {
    throw new JobError(`Restore failed, so the live database was left as it was: ${(e as Error).message}`)
  }

  // 3. Swap it in with the backend stopped, so nothing writes to the old database during the switch.
  await job.log('\n### Switching to the restored database')
  const running = d.deployment.status !== 'stopped'
  const apis = running ? d.components.filter((c) => c.component.kind === 'api').map((c) => c.component.key) : []
  const action = (component: string, a: 'stop' | 'start') =>
    job.agent('componentAction', {componentAction: {code: d.client.codename, component, action: a}}, 3 * 60_000)
  let swapped = false
  let startError: Error | null = null
  try {
    for (const c of apis) {
      await job.log(`Stopping ${c}`)
      await action(c, 'stop')
    }
    await swapInCopy(clusterId, live, copy, old, job.log)
    swapped = true
  } finally {
    // Whatever happened above, the backend is started again (a no-op if it never stopped) and a copy that wasn't
    // swapped in is dropped.
    for (const c of apis) {
      await job.log(`Starting ${c}`)
      await action(c, 'start').catch((e: Error) => {
        startError ??= e
      })
    }
    if (!swapped) await dropDatabase(clusterId, copy, job.log).catch(() => {})
  }
  if (startError) {
    await job.log(`The previous database is kept as ${old} for now.`)
    throw new JobError(`The database was restored, but the backend didn't start again: ${(startError as Error).message}. Start it from the Components card.`)
  }
  await dropDatabase(clusterId, old, job.log)
  await job.log(`✓ ${live} now holds the backup of ${when}. What was there before is in the "before restore" backup.`)
}

/**
 * Restores a backup into `database`, which is (re)created empty first, owned by the deployment's database user.
 * The client's server does the restore. On failure the half-restored database is dropped and the error rethrown.
 */
export async function restoreInto(
  job: Job,
  code: string,
  clusterId: string,
  env: Record<string, string>,
  bk: {bucket: string; objectKey: string},
  database: string,
) {
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  const owner = env.DB2_USERNAME!
  await checkUserNameAgent(job, owner)
  await createRestoreCopy(clusterId, owner, database, job.log)
  try {
    await job.agent(
      'restoreDatabase',
      {
        restoreDatabase: {
          code,
          host: env.DB2_HOST!,
          port: Number(env.DB2_PORT),
          database,
          username: owner,
          password: env.DB2_PASSWORD!,
          ssl: env.DB2_SSL !== 'false',
          url: await downloadUrl(target, bk.bucket, bk.objectKey, 6 * 3600),
        },
      },
      6 * 3600_000,
    )
  } catch (e) {
    await dropDatabase(clusterId, database, job.log).catch(() => {})
    throw e
  }
}

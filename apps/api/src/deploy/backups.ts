// Database backups: the client's server runs pg_dump and streams it into the backup bucket (see spaces.ts). Each
// backup is a row in `backups`, kept after its client is deleted.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {allowServerOnCluster, deploymentEnv, loadDeployment} from './deployments.ts'
import {abortUpload, backupTarget, downloadUrl, finishUpload, startUpload} from './spaces.ts'
import {createRestoreCopy, dropDatabase, swapInCopy} from './postgres.ts'
import {decryptSecret} from '../crypto.ts'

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
  return dumpToBucket(job, runner.id, {
    key: `${target.prefix}/${code}/${code}-${stamp()}-${reason}.dump`,
    row: {
      deploymentId,
      codename: code,
      databaseName: d.deployment.databaseName,
      dbClusterId: d.deployment.dbClusterId,
      clusterName: await clusterName(d.deployment.dbClusterId),
      reason,
      description,
      restoreOf,
      requestedBy: by,
    },
    spec: {
      code,
      host: env.DB2_HOST!,
      port: Number(env.DB2_PORT),
      database: env.DB2_DATABASE!,
      username: env.DB2_USERNAME!,
      password: env.DB2_PASSWORD!,
      ssl: env.DB2_SSL !== 'false',
      ...(excludeTableData.length ? {excludeTableData} : {}),
    },
  })
}

async function clusterName(id: string) {
  const [c] = await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.id, id))
  return c?.name ?? null
}

type DumpSpec = {code: string; host: string; port: number; database: string; username: string; password: string; ssl: boolean; excludeTableData?: string[]}

/**
 * Runs pg_dump on `runnerId` and streams it into the bucket at `key`, recorded as a row in `backups` (marked failed,
 * and the job failed, if anything goes wrong).
 */
async function dumpToBucket(
  job: Job,
  runnerId: string,
  o: {key: string; row: Omit<typeof schema.backups.$inferInsert, 'bucket' | 'objectKey' | 'taskId'>; spec: DumpSpec},
) {
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  const key = o.key
  const [row] = await db
    .insert(schema.backups)
    .values({...o.row, bucket: target.bucket, objectKey: key, taskId: job.taskId})
    .returning({id: schema.backups.id})
  const backupId = row!.id
  await job.log(`Destination: ${target.bucket}/${key} (${target.region})`)

  const {uploadId, urls} = await startUpload(target, key, MAX_PARTS, UPLOAD_HOURS * 3600)
  try {
    await job.agentOn(runnerId, 'backupDatabase', {backupDatabase: {...o.spec, partSize: PART_SIZE, partUrls: urls}}, UPLOAD_HOURS * 3600_000)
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

/** The name the agent gives its pg_dump / pg_restore container for a database no client uses (its reCode). */
export function containerCode(database: string) {
  const code = ('db-' + database.replace(/_/g, '-')).slice(0, 31).replace(/-+$/, '')
  return /^[a-z][a-z0-9-]{1,30}$/.test(code) ? code : 'db-backup'
}

/** What the agent accepts as a database name to dump (its reDBName). */
export const DUMPABLE_DB_NAME = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * Backs up a cluster database that no client uses, as the cluster's admin user, from `runner` (a cloud server). The
 * admin has to be able to read every table; one it can't (owned by a user it isn't a member of) is named up front
 * instead of pg_dump failing part way.
 */
export async function backupClusterDatabase(
  job: Job,
  clusterId: string,
  database: string,
  by: string,
  description: string,
  runner: {id: string; name: string; externalId: string | null; publicIp: string | null},
) {
  const [c] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  if (!c) throw new JobError('That cluster is no longer on the dashboard')
  if (!DUMPABLE_DB_NAME.test(database))
    throw new JobError(`${database} isn't a name backups can handle (lower-case letters, digits and _ only)`)
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  await job.log(`## Backup of ${database} on ${c.name} (no client uses it)\nRun from ${runner.name} as ${c.adminUser}.`)
  const {connect} = await import('../routers/clusters.ts')
  const client = await connect(clusterId, database)
  try {
    const r = await client.query<{name: string; owner: string}>(`
      select n.nspname || '.' || c.relname as name, pg_get_userbyid(c.relowner) as owner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'S', 'm') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\_toast%'
        and not has_table_privilege(c.oid, 'SELECT')`)
    if (r.rows.length) {
      const owners = [...new Set(r.rows.map((x) => x.owner))].join(', ')
      const some = r.rows.slice(0, 3).map((x) => x.name).join(', ')
      throw new JobError(
        `${c.adminUser} can't read ${r.rows.length} of the tables in ${database} (owned by ${owners}; ${some}…). Grant ${c.adminUser} membership of ${owners} on the cluster, then try again.`,
      )
    }
  } finally {
    await client.end().catch(() => {})
  }
  // The server picked may not be one of the cluster's trusted sources yet.
  await allowServerOnCluster(job, clusterId, runner)
  const slug = c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'cluster'
  return dumpToBucket(job, runner.id, {
    key: `${target.prefix}/_databases/${slug}/${database}-${stamp()}-manual.dump`,
    row: {deploymentId: null, codename: null, databaseName: database, dbClusterId: c.id, clusterName: c.name, reason: 'manual', description, requestedBy: by},
    spec: {
      code: containerCode(database),
      host: c.host,
      port: c.port,
      database,
      username: c.adminUser,
      password: decryptSecret(c.adminPasswordEnc),
      ssl: c.sslMode !== 'disable',
    },
  })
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

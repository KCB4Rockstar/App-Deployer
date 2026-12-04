// Backups of databases on local servers (Postgres on the machine at the client's site, used by its pm2 apps). The
// agent dumps the database to the machine's own disk with its own pg_dump, reading the connection and password from
// the app's .env there, then (when off-site copies are on for it) uploads the dump to the backup bucket in parts.
// A site's slow internet only slows the upload: the dump on the machine is there either way.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {abortUpload, backupTarget, downloadUrl, finishUpload, startUpload} from './spaces.ts'

export const LOCAL_BACKUP_AGENT_SINCE = '0.11.0'
const MIN_PART = 5 * 1024 * 1024
const MAX_PARTS = 9000
/** A slow site can take a long time to upload a big dump; the server runs nothing else meanwhile. */
const UPLOAD_HOURS = 12

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'server'

/** Backs up one local database as a job step: the dump on the server, then its upload when off-site copies are on. */
export async function backupLocalDatabase(
  job: Job,
  localDatabaseId: string,
  reason: 'nightly' | 'manual' | 'pre-restore',
  by: string,
  keepDays: number,
) {
  const [row] = await db
    .select({ldb: schema.localDatabases, server: schema.servers})
    .from(schema.localDatabases)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.localDatabases.serverId))
    .where(eq(schema.localDatabases.id, localDatabaseId))
  if (!row) throw new JobError('That database is no longer set up for backups')
  const {ldb, server} = row
  if (compareVersions(server.agentVersion ?? '0', LOCAL_BACKUP_AGENT_SINCE) < 0)
    throw new JobError(`Local backups need agent ${LOCAL_BACKUP_AGENT_SINCE} or later on ${server.name}. Update it on the server's page.`)
  const target = await backupTarget()
  const offsite = server.backupOffsite && !!target

  await job.log(`### Backup of ${ldb.database} on ${server.name} (${reason})`)
  const [bk] = await db
    .insert(schema.localBackups)
    .values({
      localDatabaseId: ldb.id,
      serverId: server.id,
      serverName: server.name,
      databaseName: ldb.database,
      port: ldb.port,
      reason,
      offsite: offsite ? 'waiting' : 'off',
      taskId: job.taskId,
      requestedBy: by,
    })
    .returning({id: schema.localBackups.id})
  const backupId = bk!.id

  let data: Record<string, string> | null
  try {
    data = await job.agent('localBackup', {localBackup: {pm2Name: ldb.pm2Name, database: ldb.database, reason, keepDays}}, 6 * 3600_000)
  } catch (e) {
    await db
      .update(schema.localBackups)
      .set({status: 'failed', error: (e as Error).message, offsite: 'off', finishedAt: new Date()})
      .where(eq(schema.localBackups.id, backupId))
    throw new JobError(`Backup failed: ${(e as Error).message}`)
  }
  const size = Number(data?.sizeBytes ?? 0)
  await db
    .update(schema.localBackups)
    .set({status: 'succeeded', file: data?.file ?? null, sizeBytes: size, finishedAt: new Date()})
    .where(eq(schema.localBackups.id, backupId))
  await job.log(`✓ Saved on ${server.name}: ${data?.file} (${(size / 1e6).toFixed(1)} MB)`)
  if (!offsite) {
    await job.log(server.backupOffsite ? 'Not uploaded: the backup bucket is not set up.' : `Not uploaded: off-site copies are off for ${server.name}.`)
    return
  }
  await uploadLocalBackup(job, backupId)
}

/** Uploads a dump kept on the server to the bucket. Used right after a backup, and to try a failed upload again. */
export async function uploadLocalBackup(job: Job, backupId: string) {
  const [bk] = await db.select().from(schema.localBackups).where(eq(schema.localBackups.id, backupId))
  if (!bk || bk.status !== 'succeeded' || !bk.file || !bk.sizeBytes) throw new JobError('That backup did not finish, so there is nothing to upload')
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  const partSize = Math.max(MIN_PART, Math.ceil(bk.sizeBytes / MAX_PARTS / 1048576) * 1048576)
  const parts = Math.max(1, Math.ceil(bk.sizeBytes / partSize))
  const key = `${target.prefix}/local/${slug(bk.serverName)}/${bk.databaseName}/${bk.file}`
  await job.log(`\n### Uploading to ${target.bucket}/${key}`)
  await db
    .update(schema.localBackups)
    .set({offsite: 'uploading', offsiteError: null, bucket: target.bucket, objectKey: key})
    .where(eq(schema.localBackups.id, backupId))
  const {uploadId, urls} = await startUpload(target, key, parts, UPLOAD_HOURS * 3600)
  try {
    await job.agent(
      'uploadLocalBackup',
      {uploadLocalBackup: {database: bk.databaseName, port: bk.port, file: bk.file, partSize, partUrls: urls}},
      UPLOAD_HOURS * 3600_000,
    )
    const stored = await finishUpload(target, key, uploadId)
    if (stored !== bk.sizeBytes) throw new Error(`the bucket holds ${stored} bytes, the dump is ${bk.sizeBytes}`)
    await db.update(schema.localBackups).set({offsite: 'uploaded', uploadedAt: new Date()}).where(eq(schema.localBackups.id, backupId))
    await job.log('✓ Off-site copy stored')
  } catch (e) {
    await abortUpload(target, key, uploadId).catch(() => {})
    await db
      .update(schema.localBackups)
      .set({offsite: 'failed', offsiteError: (e as Error).message, bucket: null, objectKey: null})
      .where(eq(schema.localBackups.id, backupId))
    throw new JobError(`The backup is saved on ${bk.serverName}, but the upload to the bucket failed: ${(e as Error).message}`)
  }
}

export const LOCAL_RESTORE_AGENT_SINCE = '0.14.0'

/**
 * Restores one of a local database's backups, the same way as a client's on the cloud servers: the database as it is
 * now is backed up first (on the machine, as "pre-restore"), then the backup is restored into an empty copy while the
 * pm2 apps keep running. Only once that has fully worked are the apps that use the database stopped, the copy renamed
 * into place and the apps started again, so a failed restore leaves the real database as it was. The dump on the
 * machine is used when it's still there, otherwise its off-site copy.
 */
export async function restoreLocalBackup(job: Job, backupId: string, by: string, keepDays: number) {
  const [bk] = await db.select().from(schema.localBackups).where(eq(schema.localBackups.id, backupId))
  if (!bk || bk.status !== 'succeeded') throw new JobError('That backup does not exist or did not finish')
  if (!bk.localDatabaseId || !bk.serverId) throw new JobError('That database is no longer set up for backups, so it has nowhere to be restored to')
  const [row] = await db
    .select({ldb: schema.localDatabases, server: schema.servers})
    .from(schema.localDatabases)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.localDatabases.serverId))
    .where(eq(schema.localDatabases.id, bk.localDatabaseId))
  if (!row) throw new JobError('That database is no longer set up for backups')
  const {ldb, server} = row
  if (compareVersions(server.agentVersion ?? '0', LOCAL_RESTORE_AGENT_SINCE) < 0)
    throw new JobError(`Restoring local backups needs agent ${LOCAL_RESTORE_AGENT_SINCE} or later on ${server.name}. Update it on the server's page.`)
  const found = (server.inventory?.databases ?? []).find((f) => f.database === ldb.database && f.port === ldb.port && f.host === ldb.host)
  if (!found) throw new JobError(`The agent doesn't report ${ldb.database} on ${server.name} any more`)
  if (found.windows) throw new JobError(`${ldb.database} is Windows' own Postgres; restoring it from here isn't supported`)
  if (!found.onMachine) throw new JobError(`${ldb.database} is on ${found.host}, not ${server.name} itself; only databases on the machine can be restored`)
  // The apps that use it (a Meilisearch started from the same folder doesn't).
  const apps = found.pm2Names.filter((n) => !/^meil/i.test(n))
  const moved = (
    await db
      .select({pm2Name: schema.migrations.pm2Name, stage: schema.migrations.stage})
      .from(schema.migrations)
      .where(eq(schema.migrations.sourceServerId, server.id))
  ).find((m) => apps.includes(m.pm2Name) && m.stage === 'live')
  if (moved) throw new JobError(`${moved.pm2Name} has moved to containers, which use this database now; this restore only stops pm2 apps`)

  const onServer = !!bk.file && found.dumps.some((d) => d.file === bk.file)
  let source: {file: string} | {url: string}
  if (onServer) source = {file: bk.file!}
  else if (bk.offsite === 'uploaded' && bk.bucket && bk.objectKey) {
    const target = await backupTarget()
    if (!target) throw new JobError(`The dump is no longer on ${server.name} and the backup bucket is not set up`)
    source = {url: await downloadUrl(target, bk.bucket, bk.objectKey, 3600)}
  } else throw new JobError(`The dump is no longer on ${server.name} and has no off-site copy`)

  const live = ldb.database
  const when = bk.createdAt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
  const cmd = (action: 'restore' | 'swap' | 'cleanup', extra: object = {}) =>
    job.agent('localDatabase', {localDatabase: {action, pm2Name: ldb.pm2Name, database: live, ...extra}}, action === 'restore' ? 6 * 3600_000 : 5 * 60_000)

  await job.log(`## Restoring ${live} on ${server.name} from the backup of ${when}`)
  await job.log('file' in source ? `From the dump on the machine: ${bk.file}` : 'From its off-site copy (the dump is no longer on the machine)')

  // 1. Whatever is there now is kept, so the restore itself can be undone.
  await backupLocalDatabase(job, ldb.id, 'pre-restore', by, keepDays)

  // 2. Restore into an empty copy; the real database and the apps carry on meanwhile.
  await job.log(`\n### Restoring into ${live}_restoring`)
  try {
    await cmd('restore', source)
  } catch (e) {
    throw new JobError(`Restore failed, so the real database was left as it was: ${(e as Error).message}`)
  }

  // 3. Swap it in with the apps stopped, so nothing writes to the old database during the switch.
  await job.log('\n### Switching to the restored database')
  const online = new Set((server.inventory?.pm2 ?? []).filter((p) => p.status === 'online').map((p) => p.name))
  const running = apps.filter((a) => online.has(a))
  const pm2 = (name: string, action: 'stop' | 'start') => job.agent('pm2Action', {pm2Action: {pm2Name: name, action}}, 2 * 60_000)
  let swapped = false
  let startError: Error | null = null
  try {
    for (const a of running) await pm2(a, 'stop')
    await cmd('swap')
    swapped = true
  } finally {
    for (const a of running) {
      await pm2(a, 'start').catch((e: Error) => {
        startError ??= e
      })
    }
    if (!swapped) await cmd('cleanup').catch(() => {})
  }
  if (startError) {
    await job.log(`The previous database is kept as ${live}_before_restore for now.`)
    throw new JobError(`The database was restored, but pm2 didn't start the app again: ${(startError as Error).message}. Start it on the server.`)
  }
  await cmd('cleanup')
  await job.log(`✓ ${live} now holds the backup of ${when}. What was there before is in the "pre-restore" backup.`)
}

// Backups of databases on local servers (Postgres on the machine at the client's site, used by its pm2 apps). The
// agent dumps the database to the machine's own disk with its own pg_dump, reading the connection and password from
// the app's .env there, then (when off-site copies are on for it) uploads the dump to the backup bucket in parts.
// A site's slow internet only slows the upload: the dump on the machine is there either way.
import {eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {type Job, JobError} from './jobs.ts'
import {abortUpload, backupTarget, finishUpload, startUpload} from './spaces.ts'

export const LOCAL_BACKUP_AGENT_SINCE = '0.11.0'
const MIN_PART = 5 * 1024 * 1024
const MAX_PARTS = 9000
/** A slow site can take a long time to upload a big dump; the server runs nothing else meanwhile. */
const UPLOAD_HOURS = 12

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'server'

/** Backs up one local database as a job step: the dump on the server, then its upload when off-site copies are on. */
export async function backupLocalDatabase(job: Job, localDatabaseId: string, reason: 'nightly' | 'manual', by: string, keepDays: number) {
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

// Database backups. Every deployment's database is on its server's own Postgres, so a backup is a local one (see
// localbackups.ts): dumped on the machine, kept there, and uploaded to the backup bucket when off-site copies are on.
// The `backups` table keeps the bucket backups made before that (from database clusters, now gone), listed on the
// Backups page.
import {type Job, JobError} from './jobs.ts'
import {loadDeployment} from './deployments.ts'
import {schema} from '../db/index.ts'

export type BackupReason = (typeof schema.backups.$inferInsert)['reason']

export const BACKUP_AGENT_SINCE = '0.5.1'
export const RESTORE_AGENT_SINCE = '0.6.1'

/**
 * Backs up a deployment's database as one step of a job. Throws (and records the failure) if anything goes wrong,
 * so a step that depends on the backup, like deleting the deployment, doesn't go ahead.
 */
export async function backupDeployment(job: Job, deploymentId: string, reason: BackupReason, by: string, description: string) {
  const d = await loadDeployment(deploymentId)
  if (!d.deployment.databaseName) throw new JobError('This deployment has no database to back up')
  const {backupLocalClient} = await import('./localbackups.ts')
  await backupLocalClient(job, deploymentId, reason === 'nightly', by, description)
  return null
}

/** "2 Dec 2026, 16:30:55 UTC": how a backup is named in logs and descriptions. */
export function backupTime(d: Date) {
  return d.toLocaleString('en-GB', {dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC'}) + ' UTC'
}


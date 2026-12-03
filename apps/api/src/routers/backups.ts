import {z} from 'zod'
import {and, desc, eq, inArray, ne} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {startJob} from '../deploy/jobs.ts'
import {loadDeployment, serverNotReady} from '../deploy/deployments.ts'
import {backupDeployment, restoreDeployment} from '../deploy/backups.ts'
import {backupTarget, deleteObject, downloadUrl} from '../deploy/spaces.ts'
import {openMigration} from '../deploy/migrations.ts'

const b = schema.backups
const columns = {
  id: b.id,
  deploymentId: b.deploymentId,
  codename: b.codename,
  databaseName: b.databaseName,
  reason: b.reason,
  description: b.description,
  restoreOf: b.restoreOf,
  bucket: b.bucket,
  objectKey: b.objectKey,
  sizeBytes: b.sizeBytes,
  status: b.status,
  error: b.error,
  taskId: b.taskId,
  requestedBy: b.requestedBy,
  createdAt: b.createdAt,
  finishedAt: b.finishedAt,
}

export const backupsRouter = router({
  /**
   * One deployment's backups, or every backup (including those of deleted clients) when no deployment is given.
   * Failed attempts are left out: they're in the server's task history.
   */
  list: protectedProcedure.input(z.object({deploymentId: z.string().uuid().optional()})).query(({input}) =>
    db
      .select(columns)
      .from(b)
      .where(and(ne(b.status, 'failed'), input.deploymentId ? eq(b.deploymentId, input.deploymentId) : undefined))
      .orderBy(desc(b.createdAt))
      .limit(1000),
  ),

  create: protectedProcedure
    .input(z.object({deploymentId: z.string().uuid(), description: z.string().trim().min(3, 'Say why this backup is being made').max(500)}))
    .mutation(async ({ctx, input}) => {
      if (!(await backupTarget()))
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up the backup bucket in Settings → Deploy → Backups first'})
      let d
      try {
        d = await loadDeployment(input.deploymentId)
      } catch (e) {
        throw new TRPCError({code: 'NOT_FOUND', message: (e as Error).message})
      }
      const notReady = serverNotReady(d.server)
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      if (await openMigration(input.deploymentId))
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This client is being migrated; the migration takes its own backups until it switches over'})
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.deploymentId, kind: 'backup', args: {}, requestedBy: ctx.user.email},
        async (job) => {
          await backupDeployment(job, input.deploymentId, 'manual', ctx.user.email, input.description)
        },
      )
      await audit(ctx.user, 'deployment.backup', `deployment:${input.deploymentId}`, {task: r.taskId, description: input.description}, ctx.ip)
      return r
    }),

  /**
   * Replaces a client's database with one of its own backups. The caller must type the client's codename. The
   * current database is backed up first; see restoreDeployment for the steps.
   */
  restore: protectedProcedure.input(z.object({id: z.string().uuid(), confirm: z.string()})).mutation(async ({ctx, input}) => {
    const [row] = await db.select().from(b).where(eq(b.id, input.id))
    if (!row || row.status !== 'succeeded') throw new TRPCError({code: 'NOT_FOUND', message: 'No finished backup with that id'})
    if (!row.deploymentId) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'That client has been deleted; its backups can only be downloaded'})
    if (input.confirm !== row.codename) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${row.codename} to confirm`})
    if (!(await backupTarget())) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
    const deploymentId = row.deploymentId
    const d = await loadDeployment(deploymentId)
    const notReady = serverNotReady(d.server)
    if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
    if (await openMigration(deploymentId))
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This client is still being migrated; restores work once it has switched over'})
    const r = await startJob(
      {serverId: d.server.id, deploymentId, kind: 'restore', args: {}, requestedBy: ctx.user.email},
      async (job) => {
        await restoreDeployment(job, deploymentId, row.id, ctx.user.email)
      },
    )
    await audit(ctx.user, 'backup.restore', `backup:${row.id}`, {codename: row.codename, task: r.taskId}, ctx.ip)
    return r
  }),

  /** A link that downloads the dump for the next 15 minutes. Recorded in the audit log. */
  download: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [row] = await db.select().from(b).where(eq(b.id, input.id))
    if (!row || row.status !== 'succeeded') throw new TRPCError({code: 'NOT_FOUND', message: 'No finished backup with that id'})
    const target = await backupTarget()
    if (!target) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
    await audit(ctx.user, 'backup.download', `backup:${row.id}`, {codename: row.codename, key: row.objectKey}, ctx.ip)
    return {url: await downloadUrl(target, row.bucket, row.objectKey)}
  }),

  /** Deletes backups from the bucket and the list for good. Backups still being made are skipped. */
  remove: protectedProcedure.input(z.object({ids: z.array(z.string().uuid()).min(1).max(200)})).mutation(async ({ctx, input}) => {
    const target = await backupTarget()
    if (!target) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
    const rows = await db.select().from(b).where(inArray(b.id, input.ids))
    let deleted = 0
    let freed = 0
    const failed: string[] = []
    for (const row of rows) {
      if (row.status === 'running') continue
      try {
        if (row.status === 'succeeded') await deleteObject(target, row.bucket, row.objectKey)
        await db.delete(b).where(eq(b.id, row.id))
        await audit(ctx.user, 'backup.delete', `backup:${row.id}`, {codename: row.codename, key: row.objectKey, size: row.sizeBytes}, ctx.ip)
        deleted++
        freed += row.sizeBytes ?? 0
      } catch (e) {
        failed.push(`${row.objectKey}: ${(e as Error).message}`)
      }
    }
    if (failed.length && !deleted) throw new TRPCError({code: 'INTERNAL_SERVER_ERROR', message: `Couldn't delete: ${failed[0]}`})
    return {deleted, freed, failed}
  }),
})

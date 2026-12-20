// Local servers' databases: the ones the agent found in the pm2 apps' .env files, which of them are backed up, and
// their backups. See deploy/localbackups.ts.
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {and, desc, eq, inArray} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {startJob} from '../deploy/jobs.ts'
import {backupTarget, deleteObject, downloadUrl} from '../deploy/bucket.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {nightlyConfig} from '../deploy/nightly.ts'
import {compareVersions} from '../agent/release.ts'
import {LOCAL_BACKUP_AGENT_SINCE, LOCAL_DELETE_DUMP_AGENT_SINCE, LOCAL_RESTORE_AGENT_SINCE, backupLocalDatabase, restoreLocalBackup, uploadLocalBackup} from '../deploy/localbackups.ts'

const ld = schema.localDatabases
const lb = schema.localBackups

async function loadServer(id: string) {
  const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, id))
  if (!s) throw new TRPCError({code: 'NOT_FOUND', message: 'No such server'})
  return s
}

async function loadTracked(id: string) {
  const [row] = await db.select().from(ld).where(eq(ld.id, id))
  if (!row) throw new TRPCError({code: 'NOT_FOUND', message: 'That database is not set up for backups'})
  return row
}

export const localBackupsRouter = router({
  /** Everything the server page's Databases card shows. */
  server: protectedProcedure.input(z.object({serverId: z.string().uuid()})).query(async ({input}) => {
    const s = await loadServer(input.serverId)
    const tracked = await db.select().from(ld).where(eq(ld.serverId, s.id)).orderBy(ld.database)
    const backups = await db.select().from(lb).where(eq(lb.serverId, s.id)).orderBy(desc(lb.createdAt)).limit(200)
    const found = s.inventory?.databases ?? []
    const cfg = await nightlyConfig()
    const same = (t: {host: string; port: number; database: string}, f: {host: string; port: number; database: string}) =>
      t.host === f.host && t.port === f.port && t.database === f.database
    return {
      agentReady: compareVersions(s.agentVersion ?? '0', LOCAL_BACKUP_AGENT_SINCE) >= 0,
      since: LOCAL_BACKUP_AGENT_SINCE,
      restoreReady: compareVersions(s.agentVersion ?? '0', LOCAL_RESTORE_AGENT_SINCE) >= 0,
      restoreSince: LOCAL_RESTORE_AGENT_SINCE,
      pgDump: s.inventory?.pgDump ?? null,
      bucket: !!(await backupTarget()),
      nightly: {enabled: cfg.enabled, hourUtc: cfg.hourUtc, keepDays: cfg.keepDays, localKeepDays: cfg.localKeepDays},
      /** This server's own switches. */
      serverNightly: s.backupNightly,
      serverOffsite: s.backupOffsite,
      databases: [
        ...tracked.map((t) => {
          const f = found.find((f) => same(t, f)) ?? null
          const mine = backups.filter((b) => b.localDatabaseId === t.id)
          return {
            key: `${t.host}/${t.port}/${t.database}`,
            tracked: t,
            found: f,
            lastBackup: mine.find((b) => b.status === 'succeeded') ?? null,
            lastOffsite: mine.find((b) => b.offsite === 'uploaded') ?? null,
            lastFailed: mine[0]?.status === 'failed' || mine[0]?.offsite === 'failed' ? mine[0] : null,
          }
        }),
        ...found
          .filter((f) => !tracked.some((t) => same(t, f)))
          .map((f) => ({key: `${f.host}/${f.port}/${f.database}`, tracked: null, found: f, lastBackup: null, lastOffsite: null, lastFailed: null})),
      ],
      backups: backups.map((b) => ({
        ...b,
        /** The dump is still on the server (the agent's last inventory lists it). */
        onServer: !!b.file && found.some((f) => f.database === b.databaseName && f.port === b.port && f.dumps.some((d) => d.file === b.file)),
      })),
    }
  }),

  /** Turns nightly backups, or uploading them off-site, on or off for every database on the server. */
  setServer: protectedProcedure
    .input(z.object({serverId: z.string().uuid(), nightly: z.boolean().optional(), offsite: z.boolean().optional()}))
    .mutation(async ({ctx, input}) => {
      const s = await loadServer(input.serverId)
      await db
        .update(schema.servers)
        .set({backupNightly: input.nightly ?? s.backupNightly, backupOffsite: input.offsite ?? s.backupOffsite})
        .where(eq(schema.servers.id, s.id))
      await audit(ctx.user, 'server.backups', `server:${s.id}`, {nightly: input.nightly, offsite: input.offsite}, ctx.ip)
    }),

  /** Starts backing up a database the agent found, under the server's nightly and off-site switches. */
  add: protectedProcedure
    .input(
      z.object({
        serverId: z.string().uuid(),
        database: z.string(),
        host: z.string(),
        port: z.number().int(),
        label: z.string().trim().max(80).optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const s = await loadServer(input.serverId)
      const f = (s.inventory?.databases ?? []).find((d) => d.database === input.database && d.host === input.host && d.port === input.port)
      if (!f) throw new TRPCError({code: 'NOT_FOUND', message: "The agent doesn't report that database any more; refresh the inventory"})
      // Several apps can share one .env's database (on one machine, Meilisearch was started from the folder holding
      // the backend's .env); read the backend's own.
      // A client in containers here (its pm2 app may be gone) is backed up from its deployment's settings.
      const code = f.deployments?.[0]
      const [dep] = code
        ? await db
            .select({id: schema.deployments.id})
            .from(schema.deployments)
            .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
            .where(and(eq(schema.clients.codename, code), eq(schema.deployments.serverId, s.id)))
        : []
      const app = f.pm2Names.find((n) => !/meili/i.test(n)) ?? f.pm2Names[0] ?? code
      if (!app) throw new TRPCError({code: 'NOT_FOUND', message: 'No app on the server uses that database'})
      const [row] = await db
        .insert(ld)
        .values({serverId: s.id, pm2Name: app, host: f.host, port: f.port, database: f.database, deploymentId: dep?.id ?? null, label: input.label || null})
        .onConflictDoNothing()
        .returning({id: ld.id})
      if (!row) throw new TRPCError({code: 'CONFLICT', message: 'That database is already backed up'})
      await audit(ctx.user, 'localdb.add', `server:${s.id}`, {database: f.database, host: f.host, port: f.port, app}, ctx.ip)
      return row
    }),

  /** Renames a database's label. */
  update: protectedProcedure
    .input(z.object({id: z.string().uuid(), label: z.string().trim().max(80).nullable()}))
    .mutation(async ({ctx, input}) => {
      const t = await loadTracked(input.id)
      const {id, ...set} = input
      if (set.label === '') set.label = null
      await db.update(ld).set(set).where(eq(ld.id, id))
      await audit(ctx.user, 'localdb.update', `server:${t.serverId}`, {database: t.database, ...set}, ctx.ip)
    }),

  /** Stops backing it up. Its backups stay listed, and its dumps stay on the server until deleted there. */
  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const t = await loadTracked(input.id)
    await db.delete(ld).where(eq(ld.id, t.id))
    await audit(ctx.user, 'localdb.remove', `server:${t.serverId}`, {database: t.database}, ctx.ip)
  }),

  backupNow: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const t = await loadTracked(input.id)
    const s = await loadServer(t.serverId)
    if (compareVersions(s.agentVersion ?? '0', LOCAL_BACKUP_AGENT_SINCE) < 0)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Local backups need agent ${LOCAL_BACKUP_AGENT_SINCE} or later. Update it first.`})
    const {localKeepDays} = await nightlyConfig()
    const r = await startJob(
      {
        serverId: s.id,
        deploymentId: t.deploymentId ?? null,
        kind: 'backup',
        args: {localBackup: {pm2Name: t.pm2Name, database: t.database, reason: 'manual', keepDays: localKeepDays}},
        requestedBy: ctx.user.label,
      },
      (job) => backupLocalDatabase(job, t.id, 'manual', ctx.user.label, localKeepDays).then(() => {}),
    )
    await audit(ctx.user, 'localdb.backup', `server:${s.id}`, {database: t.database, task: r.taskId}, ctx.ip)
    return r
  }),

  /** Uploads a dump that's on the server but whose upload failed (or that was made with off-site copies off), by hand. */
  upload: protectedProcedure.input(z.object({backupId: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [b] = await db.select().from(lb).where(eq(lb.id, input.backupId))
    if (!b || b.status !== 'succeeded' || !b.serverId) throw new TRPCError({code: 'NOT_FOUND', message: 'No finished backup with that id'})
    if (b.offsite === 'uploaded' || b.offsite === 'uploading') throw new TRPCError({code: 'CONFLICT', message: 'That backup is already uploaded or uploading'})
    if (!(await backupTarget())) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up the backup bucket in Settings → Deploy → Backups first'})
    const s = await loadServer(b.serverId)
    if (compareVersions(s.agentVersion ?? '0', LOCAL_BACKUP_AGENT_SINCE) < 0)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Needs agent ${LOCAL_BACKUP_AGENT_SINCE} or later`})
    const r = await startJob(
      {serverId: s.id, deploymentId: b.localDatabaseId ? ((await loadTracked(b.localDatabaseId).catch(() => null))?.deploymentId ?? null) : null, kind: 'backup', args: {}, requestedBy: ctx.user.label},
      (job) => uploadLocalBackup(job, b.id),
    )
    await audit(ctx.user, 'localdb.upload', `server:${s.id}`, {database: b.databaseName, file: b.file, task: r.taskId}, ctx.ip)
    return r
  }),

  /** Restores a backup over the database it was made of; see restoreLocalBackup. `confirm` is the database's name. */
  restore: protectedProcedure.input(z.object({backupId: z.string().uuid(), confirm: z.string()})).mutation(async ({ctx, input}) => {
    const [b] = await db.select().from(lb).where(eq(lb.id, input.backupId))
    if (!b || b.status !== 'succeeded' || !b.serverId) throw new TRPCError({code: 'NOT_FOUND', message: 'No finished backup with that id'})
    if (input.confirm !== b.databaseName) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${b.databaseName} to confirm`})
    if (!b.localDatabaseId) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'That database is no longer set up for backups'})
    const t = await loadTracked(b.localDatabaseId)
    const s = await loadServer(b.serverId)
    if (compareVersions(s.agentVersion ?? '0', LOCAL_RESTORE_AGENT_SINCE) < 0)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Restoring needs agent ${LOCAL_RESTORE_AGENT_SINCE} or later. Update it first.`})
    const {localKeepDays} = await nightlyConfig()
    const r = await startJob(
      {serverId: s.id, deploymentId: t.deploymentId ?? null, kind: 'restore', args: {localDatabase: {action: 'restore', pm2Name: t.pm2Name, database: b.databaseName}}, requestedBy: ctx.user.label},
      (job) => restoreLocalBackup(job, b.id, ctx.user.label, localKeepDays),
    )
    await audit(ctx.user, 'localdb.restore', `server:${s.id}`, {database: b.databaseName, file: b.file, task: r.taskId}, ctx.ip)
    return r
  }),

  /** A link that downloads an off-site copy for the next 15 minutes. Recorded in the audit log. */
  download: protectedProcedure.input(z.object({backupId: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [b] = await db.select().from(lb).where(and(eq(lb.id, input.backupId), eq(lb.offsite, 'uploaded')))
    if (!b?.bucket || !b.objectKey) throw new TRPCError({code: 'NOT_FOUND', message: 'That backup has no off-site copy'})
    const target = await backupTarget()
    if (!target) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
    await audit(ctx.user, 'localdb.download', `server:${b.serverId}`, {database: b.databaseName, key: b.objectKey}, ctx.ip)
    return {url: await downloadUrl(target, b.bucket, b.objectKey)}
  }),

  /**
   * Deletes local machines' backups (from the Backups page): the dump on the machine (agents from 0.30.0, while the
   * machine is online), the off-site copy, then the record. A dump the machine can't delete now stays there and is
   * removed by age like any other; keptOnMachine names those. Backups still running or uploading, and those of a
   * server restoring a database right now, are left alone.
   */
  removeBackups: protectedProcedure.input(z.object({ids: z.array(z.string().uuid()).min(1).max(200)})).mutation(async ({ctx, input}) => {
    const rows = await db.select().from(lb).where(inArray(lb.id, input.ids))
    const servers = new Map((await db.select().from(schema.servers)).map((s) => [s.id, s]))
    const restoring = new Set(
      (await db.select({id: schema.serverTasks.serverId}).from(schema.serverTasks).where(and(eq(schema.serverTasks.status, 'running'), eq(schema.serverTasks.kind, 'restore')))).map((r) => r.id),
    )
    const target = await backupTarget()
    let deleted = 0
    let freed = 0
    const failed: string[] = []
    const keptOnMachine: string[] = []
    for (const row of rows) {
      const label = row.file ?? row.databaseName
      if (row.status === 'running' || row.offsite === 'waiting' || row.offsite === 'uploading') {
        failed.push(`${label}: still being made or uploaded`)
        continue
      }
      if (row.serverId && restoring.has(row.serverId)) {
        failed.push(`${label}: ${row.serverName} is restoring a database right now`)
        continue
      }
      try {
        // 1. The dump on the machine.
        const server = row.serverId ? servers.get(row.serverId) : undefined
        let machine: 'deleted' | 'gone' | 'kept' | 'none' = 'none'
        if (row.file && row.status === 'succeeded') {
          if (server && isConnected(server.id) && compareVersions(server.agentVersion ?? '0', LOCAL_DELETE_DUMP_AGENT_SINCE) >= 0) {
            const r = await runCommand(server.id, randomUUID(), 'deleteLocalDump', {deleteLocalDump: {database: row.databaseName, port: row.port, file: row.file}}, 60_000)
            if (!r.ok) throw new Error(`couldn't delete it on ${row.serverName}: ${r.error}`)
            machine = r.data?.deleted === 'true' ? 'deleted' : 'gone'
          } else {
            machine = 'kept'
          }
        }
        // 2. The off-site copy.
        if (row.offsite === 'uploaded' && row.bucket && row.objectKey) {
          if (!target) throw new Error("the backup bucket is not set up, so its off-site copy can't be deleted")
          await deleteObject(target, row.bucket, row.objectKey)
        }
        // 3. The record.
        await db.delete(lb).where(eq(lb.id, row.id))
        await audit(ctx.user, 'localdb.backup.delete', `server:${row.serverId}`, {database: row.databaseName, file: row.file, key: row.objectKey, size: row.sizeBytes, machine}, ctx.ip)
        if (machine === 'kept') keptOnMachine.push(`${row.file} (${row.serverName})`)
        deleted++
        freed += row.sizeBytes ?? 0
      } catch (e) {
        failed.push(`${label}: ${(e as Error).message}`)
      }
    }
    if (failed.length && !deleted) throw new TRPCError({code: 'BAD_REQUEST', message: `Couldn't delete: ${failed[0]}`})
    return {deleted, freed, failed, keptOnMachine}
  }),
})

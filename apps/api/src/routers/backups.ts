import {z} from 'zod'
import {and, desc, eq, inArray, ne, or} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {startJob} from '../deploy/jobs.ts'
import {loadDeployment, serverNotReady} from '../deploy/deployments.ts'
import {backupDeployment, restoreDeployment} from '../deploy/backups.ts'
import {backupTarget, deleteObject, downloadUrl, listObjects} from '../deploy/spaces.ts'
import {openMigration} from '../deploy/migrations.ts'
import {pickedHelper} from '../deploy/dbmoves.ts'
import {newDatabaseNameBlocker, restoreToNewDatabase} from '../deploy/clusterdbs.ts'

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
  dbClusterId: b.dbClusterId,
  clusterName: b.clusterName,
}

type User = {id: string; email: string; label: string}

/** Starts a manual backup of a client's database (from its page, or its row on the DB clusters page). */
export async function startClientBackup(user: User, ip: string | null, deploymentId: string, description: string) {
  if (!(await backupTarget())) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up the backup bucket in Settings → Deploy → Backups first'})
  let d
  try {
    d = await loadDeployment(deploymentId)
  } catch (e) {
    throw new TRPCError({code: 'NOT_FOUND', message: (e as Error).message})
  }
  const notReady = serverNotReady(d.server)
  if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
  if (await openMigration(deploymentId))
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This client is being migrated; the migration takes its own backups until it switches over'})
  const r = await startJob({serverId: d.server.id, deploymentId, kind: 'backup', args: {}, requestedBy: user.label}, async (job) => {
    await backupDeployment(job, deploymentId, 'manual', user.label, description)
  })
  await audit(user, 'deployment.backup', `deployment:${deploymentId}`, {task: r.taskId, description}, ip)
  return r
}

/** A file in the bucket that the dashboard has no record of. Only keys under the backup prefix are accepted. */
async function bucketFile(key: string) {
  const target = await backupTarget()
  if (!target) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
  if (!key.startsWith(`${target.prefix}/`) || key.includes('..')) throw new TRPCError({code: 'BAD_REQUEST', message: 'Not a file in the backup folder'})
  return target
}

export const backupsRouter = router({
  /**
   * One deployment's backups, or every backup (including those of deleted clients) when no deployment is given.
   * Failed attempts are left out: they're in the server's task history.
   */
  list: protectedProcedure
    .input(z.object({deploymentId: z.string().uuid().optional(), clusterId: z.string().uuid().optional(), database: z.string().max(100).optional()}))
    .query(async ({input}) => {
      // A cluster database's backups: those recorded against it, and (for a client's database) the client's own
      // backups of it from before the cluster was recorded.
      let where
      if (input.clusterId && input.database) {
        const [owner] = await db
          .select({id: schema.deployments.id})
          .from(schema.deployments)
          .where(and(eq(schema.deployments.dbClusterId, input.clusterId), eq(schema.deployments.databaseName, input.database)))
        where = or(
          and(eq(b.dbClusterId, input.clusterId), eq(b.databaseName, input.database)),
          owner ? and(eq(b.deploymentId, owner.id), eq(b.databaseName, input.database)) : undefined,
        )
      } else if (input.deploymentId) where = eq(b.deploymentId, input.deploymentId)
      return db
        .select(columns)
        .from(b)
        .where(and(ne(b.status, 'failed'), where))
        .orderBy(desc(b.createdAt))
        .limit(1000)
    }),

  /**
   * Everything stored, for the Backups page: backups in the bucket, local machines' dumps (and their uploads), and
   * files in the bucket's backup folder the dashboard has no record of. Each with the client it belongs to, if any.
   */
  everything: protectedProcedure.query(async () => {
    const lb = schema.localBackups
    const ld = schema.localDatabases
    const target = await backupTarget()
    const [cloud, local, clients, servers] = await Promise.all([
      db
        .select({...columns, clientCode: schema.clients.codename, clientName: schema.clients.displayName})
        .from(b)
        .leftJoin(schema.deployments, eq(schema.deployments.id, b.deploymentId))
        .leftJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
        .where(ne(b.status, 'failed'))
        .orderBy(desc(b.createdAt)),
      db
        .select({
          id: lb.id,
          serverId: lb.serverId,
          serverName: lb.serverName,
          databaseName: lb.databaseName,
          port: lb.port,
          reason: lb.reason,
          file: lb.file,
          sizeBytes: lb.sizeBytes,
          status: lb.status,
          offsite: lb.offsite,
          objectKey: lb.objectKey,
          requestedBy: lb.requestedBy,
          createdAt: lb.createdAt,
          label: ld.label,
          pm2Name: ld.pm2Name,
          clientCode: schema.clients.codename,
          clientName: schema.clients.displayName,
        })
        .from(lb)
        .leftJoin(ld, eq(ld.id, lb.localDatabaseId))
        .leftJoin(schema.deployments, eq(schema.deployments.id, ld.deploymentId))
        .leftJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
        .where(ne(lb.status, 'failed'))
        .orderBy(desc(lb.createdAt)),
      db.select({codename: schema.clients.codename, displayName: schema.clients.displayName}).from(schema.clients),
      db.select({id: schema.servers.id, inventory: schema.servers.inventory}).from(schema.servers),
    ])
    let objects: Awaited<ReturnType<typeof listObjects>> | null = null
    let bucketError: string | null = null
    if (target)
      try {
        objects = await listObjects(target)
      } catch (e) {
        bucketError = (e as Error).message
      }
    const inBucket = objects ? new Set(objects.map((o) => o.key)) : null
    const nameOf = new Map(clients.map((c) => [c.codename, c.displayName]))
    const dumpsOn = new Map(servers.map((sv) => [sv.id, sv.inventory?.databases ?? []]))

    type Item = {
      id: string
      source: 'cloud' | 'local' | 'file'
      client: {code: string; name: string; deleted: boolean} | null
      /** For a local database with no client: who it belongs to, as typed in (or its pm2 app). */
      owner: string | null
      database: string | null
      /** The cluster, or the local machine, it was taken from. */
      place: string | null
      reason: string | null
      description: string | null
      requestedBy: string | null
      createdAt: Date
      sizeBytes: number | null
      status: 'running' | 'succeeded' | 'failed'
      /** Local backups: the dump is still on the machine (its last inventory lists it). */
      onServer: boolean | null
      /** Local backups: its copy in the bucket (off, waiting, uploading, uploaded, failed). */
      offsite: string | null
      /** The bucket has the file (null when there's no file there to look for, or the bucket couldn't be listed). */
      inBucket: boolean | null
      key: string | null
    }
    const items: Item[] = []
    const tracked = new Set<string>()
    for (const r of cloud) {
      tracked.add(r.objectKey)
      items.push({
        id: r.id,
        source: 'cloud',
        client: r.codename ? {code: r.codename, name: r.clientName ?? nameOf.get(r.codename) ?? r.codename, deleted: !r.deploymentId} : null,
        owner: null,
        database: r.databaseName,
        place: r.clusterName,
        reason: r.reason,
        description: r.description,
        requestedBy: r.requestedBy,
        createdAt: r.createdAt,
        sizeBytes: r.sizeBytes,
        status: r.status,
        onServer: null,
        offsite: null,
        inBucket: r.status === 'succeeded' && inBucket ? inBucket.has(r.objectKey) : null,
        key: r.objectKey,
      })
    }
    for (const r of local) {
      if (r.objectKey) tracked.add(r.objectKey)
      const dumps = r.serverId ? (dumpsOn.get(r.serverId) ?? []) : []
      items.push({
        id: r.id,
        source: 'local',
        client: r.clientCode ? {code: r.clientCode, name: r.clientName ?? r.clientCode, deleted: false} : null,
        owner: r.clientCode ? null : (r.label ?? r.pm2Name ?? null),
        database: r.databaseName,
        place: r.serverName,
        reason: r.reason,
        description: null,
        requestedBy: r.requestedBy,
        createdAt: r.createdAt,
        sizeBytes: r.sizeBytes,
        status: r.status,
        onServer: !!r.file && dumps.some((f) => f.database === r.databaseName && f.port === r.port && f.dumps.some((d) => d.file === r.file)),
        offsite: r.offsite,
        inBucket: r.offsite === 'uploaded' && r.objectKey && inBucket ? inBucket.has(r.objectKey) : null,
        key: r.objectKey,
      })
    }
    for (const o of objects ?? []) {
      if (tracked.has(o.key) || o.key.endsWith('/.app-deployer-check')) continue
      // A file in a client's folder (<prefix>/<codename>/…) is that client's.
      const folder = o.key.slice(target!.prefix.length + 1).split('/')
      const code = folder.length > 1 ? folder[0]! : null
      const name = code ? nameOf.get(code) : undefined
      const file = folder[folder.length - 1]!
      items.push({
        id: `file:${o.key}`,
        source: 'file',
        client: code && name ? {code, name, deleted: false} : null,
        owner: null,
        database: file.match(/^(?:[a-z0-9-]+-)?([a-z_][a-z0-9_]*)?/)?.[1] ?? null,
        place: null,
        reason: null,
        description: null,
        requestedBy: null,
        createdAt: o.lastModified ?? new Date(0),
        sizeBytes: o.size,
        status: 'succeeded',
        onServer: null,
        offsite: null,
        inBucket: true,
        key: o.key,
      })
    }
    items.sort((x, y) => +y.createdAt - +x.createdAt)
    return {
      items,
      bucket: target
        ? {name: target.bucket, prefix: target.prefix, files: objects?.length ?? null, sizeBytes: objects ? objects.reduce((n, o) => n + o.size, 0) : null, error: bucketError}
        : null,
    }
  }),

  /** A link that downloads a bucket file the dashboard has no record of, for 15 minutes. Recorded in the audit log. */
  downloadFile: protectedProcedure.input(z.object({key: z.string().min(1).max(1000)})).mutation(async ({ctx, input}) => {
    const target = await bucketFile(input.key)
    await audit(ctx.user, 'backup.download', `file:${input.key}`, {key: input.key}, ctx.ip)
    return {url: await downloadUrl(target, target.bucket, input.key)}
  }),

  /** Deletes bucket files the dashboard has no record of. Files it does have a record of go through `remove`. */
  removeFiles: protectedProcedure.input(z.object({keys: z.array(z.string().min(1).max(1000)).min(1).max(200)})).mutation(async ({ctx, input}) => {
    const target = await backupTarget()
    if (!target) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
    const known = new Set(
      [
        ...(await db.select({k: b.objectKey}).from(b).where(inArray(b.objectKey, input.keys))),
        ...(await db.select({k: schema.localBackups.objectKey}).from(schema.localBackups).where(inArray(schema.localBackups.objectKey, input.keys))),
      ].map((r) => r.k),
    )
    let deleted = 0
    const failed: string[] = []
    for (const key of input.keys) {
      if (known.has(key)) {
        failed.push(`${key}: it's on the dashboard's list; delete it from there`)
        continue
      }
      try {
        await bucketFile(key)
        await deleteObject(target, target.bucket, key)
        await audit(ctx.user, 'backup.delete', `file:${key}`, {key}, ctx.ip)
        deleted++
      } catch (e) {
        failed.push(`${key}: ${(e as Error).message}`)
      }
    }
    if (failed.length && !deleted) throw new TRPCError({code: 'BAD_REQUEST', message: `Couldn't delete: ${failed[0]}`})
    return {deleted, failed}
  }),

  create: protectedProcedure
    .input(z.object({deploymentId: z.string().uuid(), description: z.string().trim().min(3, 'Say why this backup is being made').max(500)}))
    .mutation(({ctx, input}) => startClientBackup(ctx.user, ctx.ip ?? null, input.deploymentId, input.description)),

  /**
   * Replaces a client's database with one of its own backups. The caller must type the client's codename. The
   * current database is backed up first; see restoreDeployment for the steps.
   */
  restore: protectedProcedure.input(z.object({id: z.string().uuid(), confirm: z.string()})).mutation(async ({ctx, input}) => {
    const [row] = await db.select().from(b).where(eq(b.id, input.id))
    if (!row || row.status !== 'succeeded') throw new TRPCError({code: 'NOT_FOUND', message: 'No finished backup with that id'})
    if (!row.deploymentId) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'That client has been deleted; its backups can only be downloaded'})
    if (!row.codename || input.confirm !== row.codename) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${row.codename} to confirm`})
    if (!(await backupTarget())) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backup bucket is not set up'})
    const deploymentId = row.deploymentId
    const d = await loadDeployment(deploymentId)
    const notReady = serverNotReady(d.server)
    if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
    if (await openMigration(deploymentId))
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This client is still being migrated; restores work once it has switched over'})
    const r = await startJob(
      {serverId: d.server.id, deploymentId, kind: 'restore', args: {}, requestedBy: ctx.user.label},
      async (job) => {
        await restoreDeployment(job, deploymentId, row.id, ctx.user.label)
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
  /** Why `name` can't be a new database on the cluster (a restore target), or null when it can. */
  newNameCheck: protectedProcedure
    .input(z.object({clusterId: z.string().uuid(), name: z.string().max(100)}))
    .query(async ({input}) => ({blocked: await newDatabaseNameBlocker(input.clusterId, input.name)})),

  /**
   * Restores any backup file in the bucket into a new database (and a login of the same name) on the cluster picked,
   * from the cloud server picked. Nothing that exists is touched.
   */
  restoreTo: protectedProcedure
    .input(z.object({key: z.string().min(1).max(1000), clusterId: z.string().uuid(), name: z.string().max(63), serverId: z.string().uuid()}))
    .mutation(async ({ctx, input}) => {
      await bucketFile(input.key)
      const [c] = await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.id, input.clusterId))
      if (!c) throw new TRPCError({code: 'NOT_FOUND', message: 'No such cluster'})
      const blocked = await newDatabaseNameBlocker(input.clusterId, input.name)
      if (blocked) throw new TRPCError({code: 'BAD_REQUEST', message: blocked})
      const runner = await pickedHelper(input.serverId, (message) => new TRPCError({code: 'PRECONDITION_FAILED', message}))
      const r = await startJob(
        {serverId: runner.id, deploymentId: null, kind: 'restore', args: {restoreTo: {database: input.name, cluster: c.name}} as never, requestedBy: ctx.user.label},
        (job) => restoreToNewDatabase(job, {key: input.key, clusterId: input.clusterId, name: input.name, runner, by: ctx.user.label}),
      )
      await audit(ctx.user, 'backup.restore_to', `cluster:${input.clusterId}`, {key: input.key, database: input.name, server: runner.name, task: r.taskId}, ctx.ip)
      return r
    }),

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

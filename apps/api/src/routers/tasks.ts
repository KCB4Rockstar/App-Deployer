// Every server task in one list (deploys, backups, setup, agent updates...), filterable, and a retry for the ones
// that can simply be run again with what they were given.
import {z} from 'zod'
import {TRPCError} from '@trpc/server'
import {and, desc, eq, lt, or, sql} from 'drizzle-orm'
import type {CommandArgs} from '@deployer/shared'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {deploymentsRouter} from './deployments.ts'
import {serversRouter} from './servers.ts'
import {backupsRouter} from './backups.ts'
import {clustersRouter} from './clusters.ts'

const t = schema.serverTasks

/** Kinds that can be run again from their recorded args. The others need choices made on their own page. */
export const RETRYABLE = new Set(['deploy', 'componentAction', 'setup', 'agentUpdate', 'backup'])

export const tasksRouter = router({
  list: protectedProcedure
    .input(
      z.object({
        status: z.enum(['running', 'succeeded', 'failed']).optional(),
        kind: z.string().max(40).optional(),
        serverId: z.string().uuid().optional(),
        client: z.string().max(64).optional(),
        before: z.string().datetime().optional(),
      }),
    )
    .query(async ({input}) => {
      const PAGE = 50
      const codeInArgs = sql`coalesce(${t.args}->'deploy'->>'code', ${t.args}->'componentAction'->>'code', ${t.args}->'reportSeeds'->>'code', ${t.args}->'removeDeployment'->>'code', ${t.args}->'nightly'->>'code', ${t.args}->'domain'->>'code', ${t.args}->'move'->>'code')`
      const rows = await db
        .select({
          id: t.id,
          kind: t.kind,
          args: t.args,
          status: t.status,
          error: t.error,
          requestedBy: t.requestedBy,
          createdAt: t.createdAt,
          finishedAt: t.finishedAt,
          serverId: t.serverId,
          serverName: schema.servers.name,
          client: schema.clients.codename,
        })
        .from(t)
        .innerJoin(schema.servers, eq(schema.servers.id, t.serverId))
        .leftJoin(schema.deployments, eq(schema.deployments.id, t.deploymentId))
        .leftJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
        .where(
          and(
            input.status ? eq(t.status, input.status) : undefined,
            input.kind ? eq(t.kind, input.kind) : undefined,
            input.serverId ? eq(t.serverId, input.serverId) : undefined,
            input.client ? or(eq(schema.clients.codename, input.client), eq(codeInArgs, input.client)) : undefined,
            input.before ? lt(t.createdAt, new Date(input.before)) : undefined,
          ),
        )
        .orderBy(desc(t.createdAt))
        .limit(PAGE + 1)
      return {items: rows.slice(0, PAGE).map((r) => ({...r, retryable: r.status === 'failed' && RETRYABLE.has(r.kind)})), hasMore: rows.length > PAGE}
    }),

  /** The kinds and clients there are, for the filters. */
  facets: protectedProcedure.query(async () => {
    const kinds = await db.selectDistinct({kind: t.kind}).from(t)
    return {kinds: kinds.map((k) => k.kind).sort()}
  }),

  /**
   * Runs a failed task again with what it was given, through the same action a person would use (with its checks
   * and audit entry). Returns the new task's id.
   */
  retry: protectedProcedure.input(z.object({taskId: z.string().uuid()})).mutation(async ({ctx, input}): Promise<{taskId: string}> => {
    const [task] = await db.select().from(t).where(eq(t.id, input.taskId))
    if (!task) throw new TRPCError({code: 'NOT_FOUND'})
    if (task.status !== 'failed') throw new TRPCError({code: 'BAD_REQUEST', message: 'Only a failed task can be retried'})
    const a = (task.args ?? {}) as CommandArgs & {deploy?: {component: string; version: string; many?: {component: string; version: string}[]}; componentAction?: {component: string; action: 'restart' | 'stop' | 'start'}}
    const caller = {deployments: deploymentsRouter.createCaller(ctx), servers: serversRouter.createCaller(ctx), backups: backupsRouter.createCaller(ctx), clusters: clustersRouter.createCaller(ctx)}
    const needsDeployment = () => {
      if (!task.deploymentId) throw new TRPCError({code: 'PRECONDITION_FAILED', message: "This task's deployment no longer exists"})
      return task.deploymentId
    }
    let r: {taskId: string} | void = undefined
    switch (task.kind) {
      case 'deploy':
        if (!a.deploy) break
        if (a.deploy.many) {
          r = await caller.deployments.deployMany({id: needsDeployment(), components: a.deploy.many})
          break
        }
        r = await caller.deployments.deploy({id: needsDeployment(), component: a.deploy.component, version: a.deploy.version})
        break
      case 'componentAction':
        if (!a.componentAction) break
        r = await caller.deployments.action({id: needsDeployment(), component: a.componentAction.component, action: a.componentAction.action})
        break
      case 'setup':
        r = await caller.servers.runSetup({id: task.serverId, steps: a.steps as never})
        break
      case 'agentUpdate':
        r = await caller.servers.updateAgent({id: task.serverId})
        break
      case 'backup': {
        const description = `Retry of a failed backup from ${task.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`
        // A database no client uses, backed up from the DB clusters page.
        const cb = (a as {clusterBackup?: {cluster: string; clusterId?: string; database?: string; databases?: string[]}}).clusterBackup
        if (cb) {
          const [c] = await db
            .select({id: schema.dbClusters.id})
            .from(schema.dbClusters)
            .where(cb.clusterId ? eq(schema.dbClusters.id, cb.clusterId) : eq(schema.dbClusters.name, cb.cluster))
          if (!c) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `The cluster ${cb.cluster} is no longer on the dashboard`})
          r = cb.databases
            ? await caller.clusters.backupMany({id: c.id, databases: cb.databases, description, serverId: task.serverId})
            : await caller.clusters.backup({id: c.id, database: cb.database!, description, serverId: task.serverId})
          break
        }
        r = await caller.backups.create({deploymentId: needsDeployment(), description})
        break
      }
    }
    if (!r || !('taskId' in r)) throw new TRPCError({code: 'BAD_REQUEST', message: `A ${task.kind} task can't be retried from here. Run it again from its page.`})
    return {taskId: r.taskId}
  }),
})

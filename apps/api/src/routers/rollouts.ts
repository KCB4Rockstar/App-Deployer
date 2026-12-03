import {z} from 'zod'
import {and, desc, eq, inArray} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {rolloutCandidates, runRollout} from '../deploy/rollouts.ts'

const Version = z.string().regex(/^\d+\.\d+\.\d+$/, 'A release version like 1.2.3')
const fail = (code: 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT' | 'PRECONDITION_FAILED', message: string): never => {
  throw new TRPCError({code, message})
}

async function rolloutOrThrow(id: string) {
  const [r] = await db.select().from(schema.rollouts).where(eq(schema.rollouts.id, id))
  return r ?? fail('NOT_FOUND', 'No such rollout')
}

export const rolloutsRouter = router({
  /** The clients a rollout of this component and version would update, each with a suggested wave. */
  plan: protectedProcedure.input(z.object({component: z.string(), version: Version})).query(async ({input}) => {
    const {clients} = await rolloutCandidates(input.component, input.version)
    return clients
  }),

  list: protectedProcedure.query(async () => {
    const rows = await db
      .select({rollout: schema.rollouts, componentName: schema.components.name, componentKey: schema.components.key})
      .from(schema.rollouts)
      .innerJoin(schema.components, eq(schema.components.id, schema.rollouts.componentId))
      .orderBy(desc(schema.rollouts.createdAt))
      .limit(50)
    const targets = rows.length
      ? await db
          .select({rolloutId: schema.rolloutTargets.rolloutId, status: schema.rolloutTargets.status})
          .from(schema.rolloutTargets)
          .where(inArray(schema.rolloutTargets.rolloutId, rows.map((r) => r.rollout.id)))
      : []
    return rows.map((r) => {
      const mine = targets.filter((t) => t.rolloutId === r.rollout.id)
      const count = (s: string) => mine.filter((t) => t.status === s).length
      return {
        ...r.rollout,
        componentName: r.componentName,
        componentKey: r.componentKey,
        counts: {total: mine.length, succeeded: count('succeeded'), failed: count('failed'), skipped: count('skipped'), running: count('running'), pending: count('pending')},
      }
    })
  }),

  get: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const r = await rolloutOrThrow(input.id)
    const [component] = await db.select().from(schema.components).where(eq(schema.components.id, r.componentId))
    const targets = await db
      .select({
        deploymentId: schema.rolloutTargets.deploymentId,
        wave: schema.rolloutTargets.wave,
        status: schema.rolloutTargets.status,
        fromVersion: schema.rolloutTargets.fromVersion,
        taskId: schema.rolloutTargets.taskId,
        error: schema.rolloutTargets.error,
        finishedAt: schema.rolloutTargets.finishedAt,
        codename: schema.clients.codename,
        serverName: schema.servers.name,
        health: schema.deployments.status,
      })
      .from(schema.rolloutTargets)
      .innerJoin(schema.deployments, eq(schema.deployments.id, schema.rolloutTargets.deploymentId))
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .leftJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
      .where(eq(schema.rolloutTargets.rolloutId, r.id))
      .orderBy(schema.rolloutTargets.wave, schema.clients.codename)
    return {...r, componentName: component!.name, componentKey: component!.key, targets}
  }),

  create: protectedProcedure
    .input(
      z.object({
        component: z.string(),
        version: Version,
        targets: z.array(z.object({deploymentId: z.string().uuid(), wave: z.number().int().min(1).max(9)})).min(1).max(500),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const [active] = await db.select().from(schema.rollouts).where(inArray(schema.rollouts.status, ['running', 'paused']))
      if (active) fail('CONFLICT', 'Another rollout is still running or paused. Finish or cancel it first.')
      const {component, clients} = await rolloutCandidates(input.component, input.version)
      if (!component.image) fail('PRECONDITION_FAILED', `${component.name} can't be deployed from the dashboard`)
      for (const t of input.targets) {
        const c = clients.find((x) => x.deploymentId === t.deploymentId) ?? fail('BAD_REQUEST', 'A chosen client no longer runs this component')
        if (c.excluded) fail('BAD_REQUEST', `${c.codename} can't be included: ${c.excluded}`)
      }
      const id = await db.transaction(async (tx) => {
        const [r] = await tx
          .insert(schema.rollouts)
          .values({componentId: component.id, version: input.version, createdBy: ctx.user.email})
          .returning({id: schema.rollouts.id})
        await tx.insert(schema.rolloutTargets).values(
          input.targets.map((t) => ({
            rolloutId: r!.id,
            deploymentId: t.deploymentId,
            wave: t.wave,
            fromVersion: clients.find((c) => c.deploymentId === t.deploymentId)!.version,
          })),
        )
        // The waves chosen here become each client's default for the next rollout.
        for (const t of input.targets) await tx.update(schema.deployments).set({rolloutWave: t.wave}).where(eq(schema.deployments.id, t.deploymentId))
        return r!.id
      })
      await audit(ctx.user, 'rollout.start', `rollout:${id}`, {component: component.key, version: input.version, clients: input.targets.length}, ctx.ip)
      void runRollout(id)
      return {id}
    }),

  /** Stops starting new updates; the ones already running finish. */
  pause: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    await db.update(schema.rollouts).set({status: 'paused', error: null}).where(and(eq(schema.rollouts.id, input.id), eq(schema.rollouts.status, 'running')))
    await audit(ctx.user, 'rollout.pause', `rollout:${input.id}`, {}, ctx.ip)
  }),

  resume: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const r = await rolloutOrThrow(input.id)
    if (r.status !== 'paused') fail('PRECONDITION_FAILED', `The rollout is ${r.status}`)
    await db.update(schema.rollouts).set({status: 'running', error: null}).where(eq(schema.rollouts.id, r.id))
    await audit(ctx.user, 'rollout.resume', `rollout:${r.id}`, {}, ctx.ip)
    void runRollout(r.id)
  }),

  /** Ends the rollout: clients not yet updated are skipped. Updates already running finish. */
  cancel: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const r = await rolloutOrThrow(input.id)
    if (!['running', 'paused'].includes(r.status)) fail('PRECONDITION_FAILED', `The rollout is already ${r.status}`)
    await db.update(schema.rollouts).set({status: 'cancelled', finishedAt: new Date()}).where(eq(schema.rollouts.id, r.id))
    await db
      .update(schema.rolloutTargets)
      .set({status: 'skipped', error: 'Rollout cancelled'})
      .where(and(eq(schema.rolloutTargets.rolloutId, r.id), eq(schema.rolloutTargets.status, 'pending')))
    await audit(ctx.user, 'rollout.cancel', `rollout:${r.id}`, {}, ctx.ip)
  }),
})

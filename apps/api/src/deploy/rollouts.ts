// Rollouts: one component updated to one version on many clients, in waves. Wave 1 (the demos, say) goes first;
// each later wave only starts once every client of the one before updated and is healthy. Within a wave, servers
// work in parallel and each server updates its clients one after another (a server runs one task at a time).
//
// Each client's update is an ordinary deploy job, with the usual backup before a backend update, so it shows in
// the client's History. A failure stops the rollout after the wave's other updates finish; nothing is rolled back
// automatically. Pinned clients and clients mid-migration are never included.
import {and, eq, inArray} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {db, schema} from '../db/index.ts'
import {isConnected} from '../agent/hub.ts'
import {startJob} from './jobs.ts'
import {deployComponent, deploySummary, serverNotReady} from './deployments.ts'
import {defaultWave} from './helpers.ts'

const BUSY_WAIT_MS = 15_000
const BUSY_GIVE_UP_MS = 30 * 60_000


/** Every client running the component, with whether a rollout to `version` would include it. */
export async function rolloutCandidates(componentKey: string, version: string) {
  const [component] = await db.select().from(schema.components).where(eq(schema.components.key, componentKey))
  if (!component) throw new TRPCError({code: 'NOT_FOUND', message: `No component ${componentKey}`})
  const rows = await db
    .select({
      deploymentId: schema.deployments.id,
      status: schema.deployments.status,
      pinned: schema.deployments.pinned,
      rolloutWave: schema.deployments.rolloutWave,
      codename: schema.clients.codename,
      displayName: schema.clients.displayName,
      serverId: schema.servers.id,
      serverName: schema.servers.name,
      version: schema.deploymentComponents.version,
    })
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .innerJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
    .where(eq(schema.deploymentComponents.componentId, component.id))
    .orderBy(schema.clients.codename)
  const migrating = await db.select({deploymentId: schema.migrations.deploymentId, stage: schema.migrations.stage}).from(schema.migrations)
  return {
    component,
    clients: rows.map((r) => {
      const excluded = !r.version
        ? 'not deployed yet'
        : r.version === version
          ? `already on ${version}`
          : r.pinned
            ? 'pinned'
            : migrating.some((m) => m.deploymentId === r.deploymentId && m.stage !== 'live')
              ? 'being migrated'
              : null
      const {rolloutWave, ...rest} = r
      return {...rest, excluded, wave: rolloutWave ?? defaultWave(r.codename)}
    }),
  }
}

/** Starts a deploy job and waits for it to end. Waits for a busy server to free up. */
async function deployAndWait(rolloutId: string, deploymentId: string, serverId: string, codename: string, componentKey: string, version: string, by: string) {
  const startedAt = Date.now()
  for (;;) {
    try {
      let done!: (r: {ok: boolean; error: string | null}) => void
      const ended = new Promise<{ok: boolean; error: string | null}>((res) => (done = res))
      const {taskId} = await startJob(
        {serverId, deploymentId, kind: 'deploy', args: deploySummary(codename, componentKey, version), requestedBy: by},
        (job) => deployComponent(job, deploymentId, componentKey, version, by),
        async (ok, error) => done({ok, error}),
      )
      await db
        .update(schema.rolloutTargets)
        .set({taskId})
        .where(and(eq(schema.rolloutTargets.rolloutId, rolloutId), eq(schema.rolloutTargets.deploymentId, deploymentId)))
      return await ended
    } catch (e) {
      const busy = e instanceof TRPCError && e.code === 'CONFLICT'
      if (!busy || Date.now() - startedAt > BUSY_GIVE_UP_MS) return {ok: false, error: (e as Error).message}
      await new Promise((r) => setTimeout(r, BUSY_WAIT_MS))
    }
  }
}

const running = new Set<string>()

/** Works through a rollout's pending clients, wave by wave, until it's done, fails, or is paused or cancelled. */
export async function runRollout(rolloutId: string) {
  if (running.has(rolloutId)) return
  running.add(rolloutId)
  try {
    for (;;) {
      const [r] = await db.select().from(schema.rollouts).where(eq(schema.rollouts.id, rolloutId))
      if (!r || r.status !== 'running') return
      const [component] = await db.select().from(schema.components).where(eq(schema.components.id, r.componentId))
      const targets = await db
        .select({
          target: schema.rolloutTargets,
          codename: schema.clients.codename,
          serverId: schema.deployments.serverId,
          status: schema.deployments.status,
        })
        .from(schema.rolloutTargets)
        .innerJoin(schema.deployments, eq(schema.deployments.id, schema.rolloutTargets.deploymentId))
        .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
        .where(eq(schema.rolloutTargets.rolloutId, rolloutId))
      const pending = targets.filter((t) => t.target.status === 'pending')
      if (!pending.length) {
        await finish(rolloutId, 'succeeded', null)
        return
      }
      const wave = Math.min(...pending.map((t) => t.target.wave))

      // Every earlier wave must have ended well, and its clients still be healthy.
      const earlier = targets.filter((t) => t.target.wave < wave)
      const bad = earlier.find((t) => t.target.status === 'failed' || (t.target.status === 'succeeded' && t.status !== 'healthy'))
      if (bad) {
        await finish(rolloutId, 'failed', `${bad.codename} in wave ${bad.target.wave} ${bad.target.status === 'failed' ? 'failed to update' : `is ${bad.status}`}, so wave ${wave} wasn't started`)
        return
      }

      const byServer = new Map<string, typeof pending>()
      for (const t of pending.filter((t) => t.target.wave === wave)) {
        const key = t.serverId ?? 'none'
        byServer.set(key, [...(byServer.get(key) ?? []), t])
      }
      await Promise.all(
        [...byServer.values()].map(async (list) => {
          for (const t of list) {
            const [now] = await db.select({status: schema.rollouts.status}).from(schema.rollouts).where(eq(schema.rollouts.id, rolloutId))
            if (now?.status !== 'running') return
            await updateTarget(rolloutId, t.target.deploymentId, await runTarget(rolloutId, t.target.deploymentId, component!, r.version, r.createdBy ?? 'rollout'))
          }
        }),
      )
      const after = await db
        .select({status: schema.rolloutTargets.status})
        .from(schema.rolloutTargets)
        .where(and(eq(schema.rolloutTargets.rolloutId, rolloutId), eq(schema.rolloutTargets.wave, wave)))
      const failed = after.filter((t) => t.status === 'failed').length
      if (failed) {
        await finish(rolloutId, 'failed', `${failed} deployment${failed === 1 ? '' : 's'} in wave ${wave} failed to update; later waves weren't started`)
        return
      }
    }
  } catch (e) {
    console.error('rollout failed', e)
    await finish(rolloutId, 'failed', (e as Error).message).catch(() => {})
  } finally {
    running.delete(rolloutId)
  }
}

type Outcome = {status: 'succeeded' | 'failed' | 'skipped'; error: string | null}

/** Updates one client, after checking it still belongs in the rollout. */
async function runTarget(rolloutId: string, deploymentId: string, component: typeof schema.components.$inferSelect, version: string, by: string): Promise<Outcome> {
  const [row] = await db
    .select({deployment: schema.deployments, server: schema.servers, codename: schema.clients.codename, current: schema.deploymentComponents.version})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .innerJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
    .innerJoin(
      schema.deploymentComponents,
      and(eq(schema.deploymentComponents.deploymentId, schema.deployments.id), eq(schema.deploymentComponents.componentId, component.id)),
    )
    .where(eq(schema.deployments.id, deploymentId))
  if (!row) return {status: 'skipped', error: `No longer has ${component.name}`}
  if (row.current === version) return {status: 'skipped', error: `Already on ${version}`}
  if (row.deployment.pinned) return {status: 'skipped', error: 'Pinned since the rollout started'}
  const [m] = await db.select({stage: schema.migrations.stage}).from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  if (m && m.stage !== 'live') return {status: 'skipped', error: 'Being migrated'}
  const notReady = serverNotReady(row.server)
  if (notReady) return {status: 'failed', error: notReady}
  if (!isConnected(row.server.id)) return {status: 'failed', error: `${row.server.name}'s agent isn't connected`}

  await db
    .update(schema.rolloutTargets)
    .set({status: 'running', fromVersion: row.current})
    .where(and(eq(schema.rolloutTargets.rolloutId, rolloutId), eq(schema.rolloutTargets.deploymentId, deploymentId)))
  const r = await deployAndWait(rolloutId, deploymentId, row.server.id, row.codename, component.key, version, by)
  return r.ok ? {status: 'succeeded', error: null} : {status: 'failed', error: r.error}
}

async function updateTarget(rolloutId: string, deploymentId: string, o: Outcome) {
  await db
    .update(schema.rolloutTargets)
    .set({status: o.status, error: o.error, finishedAt: new Date()})
    .where(and(eq(schema.rolloutTargets.rolloutId, rolloutId), eq(schema.rolloutTargets.deploymentId, deploymentId)))
}

async function finish(rolloutId: string, status: 'succeeded' | 'failed', error: string | null) {
  await db
    .update(schema.rollouts)
    .set({status, error, finishedAt: new Date()})
    .where(and(eq(schema.rollouts.id, rolloutId), eq(schema.rollouts.status, 'running')))
}

/**
 * At startup: rollouts the last run was working on are paused, to be resumed by hand. A client that was mid-update
 * goes back to pending; resuming checks its version first, so a deploy that did finish isn't repeated.
 */
export async function pauseInterruptedRollouts() {
  const live = await db.select({id: schema.rollouts.id}).from(schema.rollouts).where(eq(schema.rollouts.status, 'running'))
  if (!live.length) return
  const ids = live.map((r) => r.id)
  await db
    .update(schema.rollouts)
    .set({status: 'paused', error: 'The dashboard restarted while this was running. Resume it to carry on.'})
    .where(inArray(schema.rollouts.id, ids))
  await db
    .update(schema.rolloutTargets)
    .set({status: 'pending'})
    .where(and(inArray(schema.rolloutTargets.rolloutId, ids), eq(schema.rolloutTargets.status, 'running')))
}

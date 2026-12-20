// A deploy of the dashboard itself. The agent starts the new version next to the running one, moves traffic to it
// once it's healthy, then stops the old one: the dashboard that started the deploy is gone before the agent reports
// the result. So the deploy's agent command carries its task's id, the new version leaves that task running when it
// starts (failOrphanedJobs), and when the agent reconnects and reports, the result lands on the task by that id and
// finishSelfDeploy records the new version, as the job would have.
import {and, eq, gt, lt, sql} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {env} from '../env.ts'
import {appendTaskOutput} from '../agent/hub.ts'

/** How long a deploy of the dashboard may take before its new version gives up waiting for the result. */
const SELF_DEPLOY_MS = 30 * 60_000

type SelfDeploy = {deploymentId: string; componentId: string; name: string; version: string; previous: string | null; keepPrevious: string | null; host: string | null}

/** Whether a component on these hostnames is this dashboard (its WEB_ORIGIN is one of them). */
export function isSelf(hostnames: string[]) {
  const own = new URL(env.WEB_ORIGIN).host
  return hostnames.includes(own)
}

/** Marks a deploy task as one of the dashboard itself, with what its successor needs to finish it. */
export async function markSelfDeploy(taskId: string, info: SelfDeploy) {
  await db
    .update(schema.serverTasks)
    .set({args: sql`coalesce(${schema.serverTasks.args}, '{}'::jsonb) || ${JSON.stringify({selfDeploy: info})}::jsonb`})
    .where(eq(schema.serverTasks.id, taskId))
}

const selfOf = (args: unknown) => (args as {selfDeploy?: SelfDeploy} | null)?.selfDeploy ?? null

/** Deploys of the dashboard itself still waiting for the agent's result (recent ones only). */
export async function selfDeploysInFlight() {
  const rows = await db
    .select({id: schema.serverTasks.id, deploymentId: schema.serverTasks.deploymentId, args: schema.serverTasks.args})
    .from(schema.serverTasks)
    .where(
      and(
        eq(schema.serverTasks.status, 'running'),
        eq(schema.serverTasks.kind, 'deploy'),
        gt(schema.serverTasks.createdAt, new Date(Date.now() - SELF_DEPLOY_MS)),
      ),
    )
  const found = rows.filter((r) => selfOf(r.args) && r.deploymentId)
  // One that never hears back gives up like any job would.
  if (found.length) setTimeout(() => void failStale().catch(() => {}), SELF_DEPLOY_MS).unref()
  return found
}

async function failStale() {
  const rows = await db
    .update(schema.serverTasks)
    .set({status: 'failed', error: 'No result from the agent for this deploy of the dashboard.', finishedAt: new Date()})
    .where(
      and(
        eq(schema.serverTasks.status, 'running'),
        eq(schema.serverTasks.kind, 'deploy'),
        lt(schema.serverTasks.createdAt, new Date(Date.now() - SELF_DEPLOY_MS + 60_000)),
        sql`${schema.serverTasks.args} ? 'selfDeploy'`,
      ),
    )
    .returning()
  for (const t of rows) await finishSelfDeploy(t, false, t.error)
}

/** Records the outcome of a deploy of the dashboard itself, after its result reached the task. */
export async function finishSelfDeploy(task: typeof schema.serverTasks.$inferSelect, ok: boolean, error: string | null) {
  const s = selfOf(task.args)
  if (task.kind !== 'deploy' || !s) return
  const setStatus = (status: typeof schema.deployments.$inferSelect.status) =>
    db.update(schema.deployments).set({status}).where(eq(schema.deployments.id, s.deploymentId))
  if (!ok) {
    // The old version keeps serving when a deploy fails, so there's still one running if there was before.
    await setStatus(s.previous ? 'healthy' : 'failed')
    await appendTaskOutput(task.id, `\n✗ ${error ?? 'The deploy failed.'}\n`)
    return
  }
  await db
    .update(schema.deploymentComponents)
    .set({version: s.version, deployedAt: new Date(), previousVersion: s.keepPrevious})
    .where(and(eq(schema.deploymentComponents.deploymentId, s.deploymentId), eq(schema.deploymentComponents.componentId, s.componentId)))
  await setStatus('healthy')
  await appendTaskOutput(
    task.id,
    `\n✓ ${s.name} ${s.version} is ${s.host ? `live on https://${s.host}` : 'running'} (recorded by the new version${env.APP_VERSION ? ` ${env.APP_VERSION}` : ''})\n`,
  )
}

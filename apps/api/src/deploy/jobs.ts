// Jobs: work the control plane does itself (create a database, add DNS, ask the agent to deploy), recorded as one
// server_tasks row whose output reads as a single log. Agent commands run inside a job stream into that same row.
import {and, eq, inArray, notInArray} from 'drizzle-orm'
import type {CommandArgs, CommandName} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {appendTaskOutput, isConnected, JOB_KINDS, runCommand} from '../agent/hub.ts'
import {serverBusy} from '../agent/tasks.ts'
import {TRPCError} from '@trpc/server'
import {selfDeploysInFlight} from './selfDeploy.ts'

export type Job = {
  taskId: string
  serverId: string
  log: (line: string) => Promise<void>
  /** Runs an agent command on the job's server and throws if it fails. Returns what the command handed back. */
  agent: (name: CommandName, args: CommandArgs, timeoutMs: number, commandId?: string) => Promise<Record<string, string> | null>
  /** The same on another server, e.g. a migration's old server. Its output doesn't reach this job's log. */
  agentOn: (serverId: string, name: CommandName, args: CommandArgs, timeoutMs: number) => Promise<Record<string, string> | null>
}

export class JobError extends Error {}

/**
 * Starts a job and returns its task id straight away; the work continues in the background. One task per server
 * at a time, same as agent tasks. `run` throws to fail the job; `onEnd` runs after the outcome is stored.
 */
export async function startJob(
  opts: {
    serverId: string
    deploymentId: string | null
    kind: (typeof JOB_KINDS)[number]
    args: CommandArgs
    requestedBy: string
    needsAgent?: boolean
  },
  run: (job: Job) => Promise<void>,
  onEnd?: (ok: boolean, error: string | null) => Promise<void>,
) {
  if (opts.needsAgent !== false && !isConnected(opts.serverId))
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: "The server's agent is not connected"})
  if (await serverBusy(opts.serverId))
    throw new TRPCError({code: 'CONFLICT', message: 'Another task is still running on this server'})
  const [task] = await db
    .insert(schema.serverTasks)
    .values({
      serverId: opts.serverId,
      deploymentId: opts.deploymentId,
      kind: opts.kind,
      args: opts.args,
      requestedBy: opts.requestedBy,
    })
    .returning({id: schema.serverTasks.id})
  const taskId = task!.id

  // Agents before 0.6.2 report a command finished a moment before they accept the next one, so a step sent
  // straight after another can be turned away as busy. It wasn't run, so it's safe to send again.
  async function command(serverId: string, name: CommandName, args: CommandArgs, timeoutMs: number, commandId?: string) {
    for (let attempt = 1; ; attempt++) {
      const r = await runCommand(serverId, taskId, name, args, timeoutMs, commandId)
      if (r.ok) return r.data ?? null
      if (attempt < 10 && r.error === 'another task is already running on this server') {
        await new Promise((res) => setTimeout(res, 500))
        continue
      }
      throw new JobError(r.error ?? `${name} failed`)
    }
  }

  const log = (line: string) => appendTaskOutput(taskId, line.endsWith('\n') ? line : line + '\n')
  const job: Job = {
    taskId,
    serverId: opts.serverId,
    log,
    agent: (name, args, timeoutMs, commandId) => command(opts.serverId, name, args, timeoutMs, commandId),
    agentOn: (serverId, name, args, timeoutMs) => command(serverId, name, args, timeoutMs),
  }

  void (async () => {
    let error: string | null = null
    try {
      await run(job)
    } catch (e) {
      error = (e as Error).message || String(e)
      await log(`\n✗ ${error}`).catch(() => {})
    }
    await db
      .update(schema.serverTasks)
      .set({status: error ? 'failed' : 'succeeded', error, finishedAt: new Date()})
      .where(eq(schema.serverTasks.id, taskId))
    await onEnd?.(!error, error).catch((e) => console.error('job onEnd failed', e))
  })()

  return {taskId}
}

/**
 * A restart of the control plane loses the jobs it was running. Their tasks are marked failed, and deployments
 * left mid-change get a status that doesn't claim work is still happening.
 */
export async function failOrphanedJobs() {
  // A deploy of the dashboard itself is still going when its new version starts: the agent reports it here (selfDeploy.ts).
  const self = await selfDeploysInFlight()
  await db
    .update(schema.serverTasks)
    .set({status: 'failed', error: 'The control plane restarted while this was running.', finishedAt: new Date()})
    .where(
      and(
        eq(schema.serverTasks.status, 'running'),
        inArray(schema.serverTasks.kind, [...JOB_KINDS]),
        self.length ? notInArray(schema.serverTasks.id, self.map((t) => t.id)) : undefined,
      ),
    )
  await db.update(schema.deployments).set({status: 'failed'}).where(eq(schema.deployments.status, 'provisioning'))
  // A deploy only moves traffic once the new version is healthy, so the old one may well still be serving.
  await db
    .update(schema.deployments)
    .set({status: 'degraded'})
    .where(
      and(
        eq(schema.deployments.status, 'deploying'),
        self.length ? notInArray(schema.deployments.id, self.map((t) => t.deploymentId!)) : undefined,
      ),
    )
  await db
    .update(schema.backups)
    .set({status: 'failed', error: 'The control plane restarted while this was running.', finishedAt: new Date()})
    .where(eq(schema.backups.status, 'running'))
  await db
    .update(schema.localBackups)
    .set({status: 'failed', error: 'The control plane restarted while this was running.', offsite: 'off', finishedAt: new Date()})
    .where(eq(schema.localBackups.status, 'running'))
  await db
    .update(schema.localBackups)
    .set({offsite: 'failed', offsiteError: 'The control plane restarted during the upload.', bucket: null, objectKey: null})
    .where(inArray(schema.localBackups.offsite, ['waiting', 'uploading']))
}

// Long-running agent commands, recorded as server_tasks rows that collect the command's output and result.
import {and, eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import type {CommandArgs, CommandName} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {isConnected, sendCommand} from './hub.ts'

export type TaskKind = 'setup' | 'agentUpdate' | 'provision' | 'deploy' | 'componentAction' | 'removeDeployment' | 'tunnel' | 'cleanup' | 'reportSync' | 'pruneImages'

export async function serverBusy(serverId: string) {
  const [busy] = await db
    .select({id: schema.serverTasks.id})
    .from(schema.serverTasks)
    .where(and(eq(schema.serverTasks.serverId, serverId), eq(schema.serverTasks.status, 'running')))
    .limit(1)
  return !!busy
}

/**
 * Records a task and sends it to the agent. One task per server at a time. `stored` is what goes in the task row
 * and must not contain secrets; `args` is what the agent gets.
 */
export async function startAgentTask(opts: {
  serverId: string
  kind: TaskKind
  command: CommandName
  args: CommandArgs
  stored?: CommandArgs
  deploymentId?: string | null
  requestedBy: string
}) {
  if (!isConnected(opts.serverId))
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The agent is not connected'})
  if (await serverBusy(opts.serverId))
    throw new TRPCError({code: 'CONFLICT', message: 'Another task is still running on this server'})
  const [task] = await db
    .insert(schema.serverTasks)
    .values({
      serverId: opts.serverId,
      deploymentId: opts.deploymentId ?? null,
      kind: opts.kind,
      args: opts.stored ?? opts.args,
      requestedBy: opts.requestedBy,
    })
    .returning({id: schema.serverTasks.id})
  if (!sendCommand(opts.serverId, opts.command, opts.args, task!.id)) {
    await db
      .update(schema.serverTasks)
      .set({status: 'failed', error: 'The agent disconnected before the task was sent.', finishedAt: new Date()})
      .where(eq(schema.serverTasks.id, task!.id))
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The agent is not connected'})
  }
  return {taskId: task!.id}
}

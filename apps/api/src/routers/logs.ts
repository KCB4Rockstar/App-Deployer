// The live log window: what a component's live container writes, read from its server a little at a time (the
// container is found again at every read, so a deploy that swaps containers doesn't end the stream).
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {LiveLog} from '@deployer/shared'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {compareVersions} from '../agent/release.ts'
import {loadDeployment} from '../deploy/deployments.ts'

export const LIVE_LOG_SINCE = '0.12.0'

const Target = z.object({deploymentId: z.string().uuid(), component: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/)})

/** Which server and log a target means, and what to call it in the window's title. */
async function resolve(target: z.infer<typeof Target>) {
  {
    const d = await loadDeployment(target.deploymentId).catch(() => null)
    if (!d) throw new TRPCError({code: 'NOT_FOUND', message: 'No such deployment'})
    const c = d.components.find((c) => c.component.key === target.component)
    if (!c) throw new TRPCError({code: 'NOT_FOUND', message: `${target.component} isn't part of ${d.deployment.codename}`})
    const live = d.server.inventory?.deployments?.find((x) => x.code === d.deployment.codename && x.component === target.component && x.live)
    return {
      server: d.server,
      title: `${d.deployment.codename} · ${c.component.name}`,
      source: live ? {kind: 'container' as const, name: live.container} : null,
      missing: `${c.component.name} has no running container on ${d.server.name}`,
    }
  }
}

export const logsRouter = router({
  /**
   * The next lines after `cursor` (empty: the last few hundred). The window calls this every couple of seconds and
   * passes back the cursor it got. Opening a log (empty cursor) is recorded in the audit log.
   */
  tail: protectedProcedure.input(z.object({target: Target, cursor: z.string().max(200)})).query(async ({ctx, input}) => {
    const r = await resolve(input.target)
    const base = {title: r.title, server: r.server.name}
    if (compareVersions(r.server.agentVersion ?? '0', LIVE_LOG_SINCE) < 0)
      return {...base, error: `Live logs need agent ${LIVE_LOG_SINCE} or later on ${r.server.name} (it runs ${r.server.agentVersion ?? 'an unknown version'}).`}
    if (!isConnected(r.server.id)) return {...base, error: `${r.server.name}'s agent isn't connected; waiting for it…`, retry: true}
    if (!r.source) return {...base, error: r.missing, retry: true}
    if (!input.cursor)
      await audit(ctx.user, 'logs.open', `server:${r.server.id}`, {kind: r.source.kind, name: r.source.name}, ctx.ip)
    const res = await runCommand(r.server.id, randomUUID(), 'readLiveLog', {readLiveLog: {...r.source, cursor: input.cursor}}, 30_000)
    if (!res.ok) return {...base, error: res.error ?? 'The agent could not read the log', retry: true}
    const log = LiveLog.parse(JSON.parse(res.data?.log ?? '{}'))
    return {...base, source: r.source, ...log}
  }),
})

// Local network access for a client on a machine at its site: Caddy serves its components on ports of the machine's
// own network as well as through the tunnel (see deploy/lan.ts). Set on the client's page, during a move from pm2 (saved
// for the switch-over) or any time after.
import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {startJob} from '../deploy/jobs.ts'
import {deployComponent, loadDeployment} from '../deploy/deployments.ts'
import {LAN_ADDRESS, LAN_AGENT_SINCE, applyLan, lanAgentProblem, suggestedAddresses, suggestedLan} from '../deploy/lan.ts'
import type {LanAccessSettings} from '../db/schema.ts'

const fail = (code: 'PRECONDITION_FAILED' | 'NOT_FOUND' | 'BAD_REQUEST', message: string): never => {
  throw new TRPCError({code, message})
}

/** SSH, and what the containers use on the machine. */
function lanPortAllowed(p: number) {
  return p !== 22 && p !== 7400 && p !== 7700 && p !== 7701 && p !== 8090 && !(p >= 3100 && p <= 3299)
}

/** The deployment and its move from pm2, if any. Before the switch-over, settings are only saved for it. */
async function lanContext(deploymentId: string) {
  const d = await loadDeployment(deploymentId).catch(() => fail('NOT_FOUND', 'Client not found'))
  const [m] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  const fromPm2 = !!m?.tunnelId
  return {d, m: fromPm2 ? m! : null, live: !fromPm2 || m!.stage === 'live'}
}

export const lanRouter = router({
  /** What's set, what's suggested (a move from pm2: the ports nginx and pm2 used), and the machine's addresses. Null off local servers. */
  get: protectedProcedure.input(z.object({deploymentId: z.string().uuid()})).query(async ({input}) => {
    const {d, m, live} = await lanContext(input.deploymentId)
    if (d.server.kind !== 'local') return null
    return {
      settings: d.deployment.lanAccess ?? null,
      suggested: m ? await suggestedLan(m) : null,
      addresses: suggestedAddresses(d.server.inventory),
      agentSince: LAN_AGENT_SINCE,
      agentReady: !lanAgentProblem(d),
      /** Applied now (it runs in containers here), or saved for a move's switch-over. */
      live,
      /** Moving (or moved) from pm2: nginx's sites on those ports are taken over, and given back on a switch back. */
      fromPm2: !!m,
    }
  }),

  /**
   * Sets it (null turns it off). Before a move's switch-over it's saved for it; otherwise it's applied now: the backend
   * is redeployed at its version (it must accept the local addresses), then Caddy takes the ports.
   */
  set: protectedProcedure
    .input(
      z.object({
        deploymentId: z.string().uuid(),
        settings: z
          .object({
            ports: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/), z.number().int().min(1).max(65535)),
            addresses: z.array(z.string().regex(LAN_ADDRESS, 'an address such as 192.168.2.100 or a name such as homeserver.local')).max(10),
          })
          .nullable(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const {d, live} = await lanContext(input.deploymentId)
      if (d.server.kind !== 'local') fail('BAD_REQUEST', 'Local network access is for clients on a machine at their site')
      const s = input.settings
      if (s) {
        const keys = new Set(d.components.map((c) => c.component.key))
        const unknown = Object.keys(s.ports).find((k) => !keys.has(k))
        if (unknown) fail('BAD_REQUEST', `${unknown} isn't one of this client's components`)
        const ports = Object.values(s.ports)
        if (!ports.length) fail('BAD_REQUEST', 'Give at least one port')
        if (new Set(ports).size !== ports.length) fail('BAD_REQUEST', 'Each component needs its own port')
        const bad = ports.find((p) => !lanPortAllowed(p))
        if (bad) fail('BAD_REQUEST', `Port ${bad} can't be used (SSH, or what the containers use: 3100-3299, 7400, 7700, 7701, 8090)`)
        if (live) {
          const problem = lanAgentProblem(d)
          if (problem) fail('PRECONDITION_FAILED', problem)
        }
      }
      // Off is kept as no ports, so it isn't mistaken for "never set" (on by default at a move's switch-over).
      const stored: LanAccessSettings = s ? {ports: s.ports, addresses: s.addresses.map((a) => a.toLowerCase())} : {ports: {}, addresses: []}
      await db.update(schema.deployments).set({lanAccess: stored}).where(eq(schema.deployments.id, input.deploymentId))
      await audit(ctx.user, 'deployment.lan', `deployment:${input.deploymentId}`, {settings: s}, ctx.ip)
      if (!live) return {taskId: null}
      const api = d.components.find((c) => c.component.kind === 'api' && c.link.version)
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.deploymentId, kind: 'deploy', args: {}, requestedBy: ctx.user.label},
        async (job) => {
          await job.log(`## Local network access for ${d.client.codename}`)
          if (api) await deployComponent(job, input.deploymentId, api.component.key, api.link.version!, ctx.user.label)
          await applyLan(job, input.deploymentId)
        },
      )
      return {taskId: r.taskId}
    }),
})

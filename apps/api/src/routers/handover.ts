// Settings → Hosting, "Move this dashboard": the sending side of a handover (deploy/handover.ts). The new dashboard is
// a deployment of the app-deployer app; this gives it this dashboard's keys, sends it the data, then points the agents
// at it.
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {and, desc, eq, inArray} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {env} from '../env.ts'
import {audit} from '../audit.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {compareVersions} from '../agent/release.ts'
import {exportData, handoverInfo, type HandoverInfo} from '../deploy/handover.ts'
import {loadDeployment, setDeploymentSetting} from '../deploy/deployments.ts'
import {startDeploy} from './deployments.ts'

/** The app the dashboard's own image is deployed as (its deployer.json key). */
export const DASHBOARD_APP_KEY = 'app-deployer'
const CONTROL_URLS_SINCE = '0.8.0'

/** A deployment of the dashboard: its web address, and the local agent address on its own server, if known. */
async function target(deploymentId: string) {
  const d = await loadDeployment(deploymentId).catch(() => null)
  const [app] = d ? await db.select().from(schema.apps).where(eq(schema.apps.id, d.deployment.appId!)) : []
  if (!d || app?.key !== DASHBOARD_APP_KEY) throw new TRPCError({code: 'NOT_FOUND', message: 'Not a deployment of the dashboard'})
  const c = d.components.find((x) => x.component.kind === 'service' && x.link.hostnames.length)
  if (!c) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This deployment has no address'})
  // The deploy log names the component's fixed address on its server (a Caddy listener that follows the live
  // container), which the agent there can reach without going out to the internet.
  const [last] = await db
    .select({output: schema.serverTasks.output})
    .from(schema.serverTasks)
    // A first deploy is a provision task; later ones are deploys.
    .where(
      and(
        eq(schema.serverTasks.deploymentId, deploymentId),
        inArray(schema.serverTasks.kind, ['provision', 'deploy']),
        eq(schema.serverTasks.status, 'succeeded'),
      ),
    )
    .orderBy(desc(schema.serverTasks.createdAt))
    .limit(1)
  const port = [...(last?.output ?? '').matchAll(/Internal address: http:\/\/127\.0\.0\.1:(\d+)/g)].pop()?.[1]
  const host = c.link.hostnames[0]!
  return {
    d,
    c,
    host,
    origin: `https://${host}`,
    agentUrl: `wss://${host}/agent/ws`,
    localAgentUrl: port ? `ws://127.0.0.1:${port}/agent/ws` : null,
  }
}

async function remoteInfo(origin: string): Promise<{info: HandoverInfo | null; error: string | null}> {
  try {
    const r = await fetch(`${origin}/api/handover`, {signal: AbortSignal.timeout(8000)})
    if (!r.ok) return {info: null, error: `It answered ${r.status}`}
    return {info: (await r.json()) as HandoverInfo, error: null}
  } catch (e) {
    return {info: null, error: `Not reachable: ${(e as Error).message}`}
  }
}

export const handoverRouter = router({
  /** This dashboard, and each deployment of the dashboard with what it says about itself. */
  targets: protectedProcedure.query(async () => {
    const own = await handoverInfo()
    const rows = await db
      .select({id: schema.deployments.id})
      .from(schema.deployments)
      .innerJoin(schema.apps, eq(schema.apps.id, schema.deployments.appId))
      .where(eq(schema.apps.key, DASHBOARD_APP_KEY))
    const targets = await Promise.all(
      rows.map(async ({id}) => {
        const t = await target(id).catch(() => null)
        if (!t) return null
        const {info, error} = t.c.link.version ? await remoteInfo(t.origin) : {info: null, error: 'Not deployed yet'}
        return {
          deploymentId: id,
          name: t.d.deployment.name,
          codename: t.d.deployment.codename,
          server: t.d.server.name,
          origin: t.origin,
          agentUrl: t.agentUrl,
          localAgentUrl: t.localAgentUrl,
          version: t.c.link.version,
          self: new URL(env.WEB_ORIGIN).host === t.host,
          remote: info,
          remoteError: error,
          keysMatch: !!info && info.keyId === own.keyId,
          sameSchema: !!info && info.migrations === own.migrations,
        }
      }),
    )
    return {own: {...own, webOrigin: env.WEB_ORIGIN}, targets: targets.filter((t) => !!t)}
  }),

  /** Step 1: the new dashboard gets this one's MASTER_KEY and BETTER_AUTH_SECRET, and is deployed again with them. */
  giveKeys: protectedProcedure.input(z.object({deploymentId: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const t = await target(input.deploymentId)
    if (!t.c.link.version) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Deploy it first'})
    await setDeploymentSetting(input.deploymentId, 'MASTER_KEY', env.MASTER_KEY, true, ctx.user.label)
    await setDeploymentSetting(input.deploymentId, 'BETTER_AUTH_SECRET', env.BETTER_AUTH_SECRET, true, ctx.user.label)
    await audit(ctx.user, 'handover.keys', `deployment:${input.deploymentId}`, {}, ctx.ip)
    return startDeploy(ctx, input.deploymentId, t.c.component.key, t.c.link.version)
  }),

  /**
   * Step 2: sends every table to the new dashboard (which takes it only while empty, then restarts), then has each
   * agent connect to it first: on its own server through its local address, then through its web address.
   */
  copy: protectedProcedure.input(z.object({deploymentId: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const t = await target(input.deploymentId)
    const own = await handoverInfo()
    const {info, error} = await remoteInfo(t.origin)
    if (!info) throw new TRPCError({code: 'PRECONDITION_FAILED', message: error ?? 'Not reachable'})
    if (info.keyId !== own.keyId) throw new TRPCError({code: 'PRECONDITION_FAILED', message: "It doesn't have this dashboard's master key yet: give it the keys first"})
    if (info.migrations !== own.migrations)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Different schemas (${info.migrations} migrations there, ${own.migrations} here): run the same version on both`})
    if (!info.fresh) throw new TRPCError({code: 'CONFLICT', message: 'It already has servers or deployments, so it takes no handover'})
    if (new URL(env.WEB_ORIGIN).host === t.host) throw new TRPCError({code: 'BAD_REQUEST', message: "That's this dashboard"})

    // Agents are pointed only once the data is there, so none connects to an empty dashboard.
    const data = await exportData()
    const r = await fetch(`${t.origin}/api/handover`, {
      method: 'POST',
      headers: {'content-type': 'application/octet-stream'},
      body: new Uint8Array(data.sealed),
      signal: AbortSignal.timeout(120_000),
    })
    const body = (await r.json().catch(() => ({}))) as {ok?: boolean; error?: string; tables?: number; rows?: number}
    if (!r.ok || !body.ok) throw new TRPCError({code: 'INTERNAL_SERVER_ERROR', message: `The new dashboard refused the data: ${body.error ?? r.status}`})

    const servers = await db.select({id: schema.servers.id, name: schema.servers.name, agentVersion: schema.servers.agentVersion}).from(schema.servers)
    const agents = await Promise.all(
      servers.map(async (s) => {
        // No way back to this dashboard in the list: once it stops, nothing should find it again.
        const urls = s.id === t.d.server.id && t.localAgentUrl ? [t.localAgentUrl, t.agentUrl] : [t.agentUrl]
        if (compareVersions(s.agentVersion ?? '0', CONTROL_URLS_SINCE) < 0) return {name: s.name, urls, ok: false, error: `Needs agent ${CONTROL_URLS_SINCE} or later`}
        if (!isConnected(s.id)) return {name: s.name, urls, ok: false, error: 'Not connected'}
        const res = await runCommand(s.id, randomUUID(), 'setControlUrls', {controlUrls: urls}, 30_000)
        return {name: s.name, urls, ok: res.ok, error: res.error}
      }),
    )
    await audit(ctx.user, 'handover.copy', `deployment:${input.deploymentId}`, {to: t.origin, tables: data.tables, rows: data.rows, agents}, ctx.ip)
    return {origin: t.origin, tables: data.tables, rows: data.rows, agents}
  }),
})

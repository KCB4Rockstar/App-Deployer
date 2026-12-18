// Tunnel names for local servers: list with live status, add, change, remove, and the
// shared tunnel settings (frps address, token, public domain).
import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {Codename, TunnelName} from '@deployer/shared'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {isConnected} from '../agent/hub.ts'
import {removeShared, setShared} from '../deploy/settings.ts'
import {compareVersions} from '../agent/release.ts'
import {decryptSecret} from '../crypto.ts'
import {cloudflare} from '../providers/cloudflare.ts'
import {startJob} from '../deploy/jobs.ts'
import {CF_TUNNEL_AGENT_SINCE, applyCloudflareTunnel, cloudflareBaseZone, cloudflareTunnelOf} from '../deploy/cftunnel.ts'
import {
  FRP_VERSION,
  TUNNEL_AGENT_SINCE,
  applyTunnels,
  clientIdFor,
  nameClash,
  nextPorts,
  portTaken,
  serverTunnels,
  tunnelHosts,
  tunnelSettings,
} from '../deploy/tunnels.ts'

const Port = z.number().int().min(1).max(65535)

/** Applies right away when the agent is there; otherwise the change waits for the next Apply. */
async function tryApply(serverId: string, requestedBy: string) {
  if (!isConnected(serverId)) return {taskId: null, applyError: 'The agent is offline, so this applies the next time you press Apply.'}
  try {
    const {taskId} = await applyTunnels(serverId, {requestedBy})
    return {taskId, applyError: null}
  } catch (e) {
    return {taskId: null, applyError: e instanceof Error ? e.message : String(e)}
  }
}

export const tunnelsRouter = router({
  settings: protectedProcedure.query(async () => {
    const s = await tunnelSettings()
    return {server: s.server, serverPort: s.serverPort, domain: s.domain, tokenSet: !!s.token, frpVersion: FRP_VERSION, agentSince: TUNNEL_AGENT_SINCE}
  }),

  saveSettings: protectedProcedure
    .input(
      z.object({
        server: z.string().regex(/^[a-z0-9.-]+$/).max(253).optional(),
        serverPort: Port.optional(),
        domain: z.string().regex(/^[a-z0-9.-]+$/).max(200).optional(),
        /** Empty string clears it. Never sent back. */
        token: z.string().max(200).regex(/^[^"\\\s]*$/, 'No quotes, backslashes or spaces').optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      if (input.server) await setShared('tunnel', 'server', input.server, false, ctx.user.label)
      if (input.serverPort) await setShared('tunnel', 'serverPort', String(input.serverPort), false, ctx.user.label)
      if (input.domain) await setShared('tunnel', 'domain', input.domain, false, ctx.user.label)
      if (input.token !== undefined) {
        if (input.token) await setShared('tunnel', 'token', input.token, true, ctx.user.label)
        else await removeShared('tunnel', 'token')
      }
      await audit(ctx.user, 'tunnel.settings', 'tunnel', {changed: Object.keys(input)}, ctx.ip)
    }),

  /** A server's tunnels, each with what frpc reports for its two names. */
  list: protectedProcedure.input(z.object({serverId: z.string().uuid()})).query(async ({input}) => {
    const [server] = await db
      .select({inventory: schema.servers.inventory, agentVersion: schema.servers.agentVersion})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.serverId))
    if (!server) throw new TRPCError({code: 'NOT_FOUND'})
    const settings = await tunnelSettings()
    const status = server.inventory?.tunnel ?? null
    const proxy = (name: string) => status?.proxies.find((p) => p.name === name) ?? null
    const rows = await serverTunnels(input.serverId)
    return {
      domain: settings.domain,
      tokenSet: !!settings.token,
      agentVersion: server.agentVersion,
      agentReady: !!server.agentVersion && compareVersions(server.agentVersion, TUNNEL_AGENT_SINCE) >= 0,
      frpc: status ? {version: status.frpcVersion, active: status.active, error: status.error} : null,
      next: await nextPorts(input.serverId),
      tunnels: rows.map((r) => {
        const hosts = tunnelHosts(r.name, settings.domain)
        return {...r, hosts, web: proxy(`${r.name}-web`), api: proxy(`${r.name}-api`)}
      }),
    }
  }),

  add: protectedProcedure
    .input(
      z.object({
        serverId: z.string().uuid(),
        name: TunnelName,
        client: Codename.optional(),
        frontendPort: Port.optional(),
        backendPort: Port.optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const clash = await nameClash(input.name)
      if (clash)
        throw new TRPCError({
          code: 'CONFLICT',
          message: clash === input.name ? `${input.name} is already used by another tunnel` : `${input.name} would clash with ${clash} (whose API is ${clash}api)`,
        })
      const free = await nextPorts(input.serverId)
      const frontendPort = input.frontendPort ?? free.frontendPort
      const backendPort = input.backendPort ?? free.backendPort
      if (frontendPort === backendPort) throw new TRPCError({code: 'BAD_REQUEST', message: 'The front end and backend need different ports'})
      const taken = await portTaken(input.serverId, [frontendPort, backendPort])
      if (taken) throw new TRPCError({code: 'CONFLICT', message: `Port ${taken.port} is already used by ${taken.name} on this server`})
      const [row] = await db
        .insert(schema.tunnels)
        .values({serverId: input.serverId, name: input.name, clientId: await clientIdFor(input.client), frontendPort, backendPort, createdBy: ctx.user.label})
        .returning({id: schema.tunnels.id})
      await audit(ctx.user, 'tunnel.add', `server:${input.serverId}`, {name: input.name, client: input.client, frontendPort, backendPort}, ctx.ip)
      return {id: row!.id, ...(await tryApply(input.serverId, ctx.user.label))}
    }),

  update: protectedProcedure
    .input(z.object({id: z.string().uuid(), client: Codename.nullable().optional(), frontendPort: Port.optional(), backendPort: Port.optional()}))
    .mutation(async ({ctx, input}) => {
      const [t] = await db.select().from(schema.tunnels).where(eq(schema.tunnels.id, input.id))
      if (!t) throw new TRPCError({code: 'NOT_FOUND'})
      const frontendPort = input.frontendPort ?? t.frontendPort
      const backendPort = input.backendPort ?? t.backendPort
      if (frontendPort === backendPort) throw new TRPCError({code: 'BAD_REQUEST', message: 'The front end and backend need different ports'})
      const taken = await portTaken(t.serverId, [frontendPort, backendPort], t.id)
      if (taken) throw new TRPCError({code: 'CONFLICT', message: `Port ${taken.port} is already used by ${taken.name} on this server`})
      const clientId = input.client === undefined ? t.clientId : await clientIdFor(input.client)
      await db.update(schema.tunnels).set({frontendPort, backendPort, clientId}).where(eq(schema.tunnels.id, t.id))
      await audit(ctx.user, 'tunnel.update', `server:${t.serverId}`, {name: t.name, client: input.client, frontendPort, backendPort}, ctx.ip)
      const portsChanged = frontendPort !== t.frontendPort || backendPort !== t.backendPort
      return portsChanged ? await tryApply(t.serverId, ctx.user.label) : {taskId: null, applyError: null}
    }),

  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [t] = await db.delete(schema.tunnels).where(eq(schema.tunnels.id, input.id)).returning()
    if (!t) throw new TRPCError({code: 'NOT_FOUND'})
    await audit(ctx.user, 'tunnel.remove', `server:${t.serverId}`, {name: t.name}, ctx.ip)
    return tryApply(t.serverId, ctx.user.label)
  }),

  /** Sends the server's tunnel list to its agent again (after an offline change, or to restart frpc). */
  republish: protectedProcedure.input(z.object({serverId: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const r = await applyTunnels(input.serverId, {requestedBy: ctx.user.label})
    await audit(ctx.user, 'tunnel.apply', `server:${input.serverId}`, null, ctx.ip)
    return r
  }),

  /**
   * A local server's Cloudflare Tunnel: whether local servers use it (the base zone is on Cloudflare), the tunnel the
   * dashboard made, what Cloudflare says about it, and cloudflared on the machine.
   */
  cloudflare: protectedProcedure.input(z.object({serverId: z.string().uuid()})).query(async ({input}) => {
    const zone = await cloudflareBaseZone()
    const [server] = await db
      .select({kind: schema.servers.kind, agentVersion: schema.servers.agentVersion, inventory: schema.servers.inventory})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.serverId))
    if (!server) throw new TRPCError({code: 'NOT_FOUND'})
    const tunnel = await cloudflareTunnelOf(input.serverId)
    let edge: {status: string; connections: number} | null = null
    let edgeError: string | null = null
    if (tunnel) {
      try {
        const [p] = await db.select().from(schema.providers).where(eq(schema.providers.id, tunnel.providerId))
        const t = await cloudflare.tunnel(decryptSecret(p!.credentialsEnc!), tunnel.accountId, tunnel.tunnelId)
        edge = {status: t.status, connections: t.connections?.length ?? 0}
      } catch (e) {
        edgeError = (e as Error).message
      }
    }
    return {
      enabled: !!zone,
      zone: zone?.domain ?? null,
      agentOk: !!server.agentVersion && compareVersions(server.agentVersion, CF_TUNNEL_AGENT_SINCE) >= 0,
      agentSince: CF_TUNNEL_AGENT_SINCE,
      tunnel: tunnel && {name: tunnel.name, tunnelId: tunnel.tunnelId, hostnames: tunnel.hostnames, appliedAt: tunnel.appliedAt},
      edge,
      edgeError,
      cloudflared: server.inventory?.cloudflared ?? null,
    }
  }),

  /** Publishes the server's app hostnames through its Cloudflare Tunnel again (creating the tunnel the first time). */
  applyCloudflare: protectedProcedure.input(z.object({serverId: z.string().uuid()})).mutation(async ({ctx, input}) => {
    if (!(await cloudflareBaseZone()))
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Cloudflare Tunnel needs the base zone on a Cloudflare account (Settings → Providers)'})
    const r = await startJob(
      {serverId: input.serverId, deploymentId: null, kind: 'cfTunnel', args: {}, requestedBy: ctx.user.label},
      (job) => applyCloudflareTunnel(job, input.serverId),
    )
    await audit(ctx.user, 'tunnel.cloudflare_apply', `server:${input.serverId}`, {task: r.taskId}, ctx.ip)
    return r
  }),
})

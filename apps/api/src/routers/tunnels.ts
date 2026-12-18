// Tunnel names for local servers: list with live status, add, change, remove, take over a hand-installed one, and the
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
import {startAgentTask} from '../agent/tasks.ts'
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
/** Removing a taken-over tunnel's old install (its service or Windows task, and the installer's generated files). */
const CLEANUP_AGENT_SINCE = '0.16.2'
const LegacyUnit = z.string().regex(/^(varion-tunnel|VarionTunnel)-[a-z0-9-]{1,60}$/)

/** Applies right away when the agent is there; otherwise the change waits for the next Apply. */
async function tryApply(serverId: string, requestedBy: string, adopt?: string[]) {
  if (!isConnected(serverId)) return {taskId: null, applyError: 'The agent is offline, so this applies the next time you press Apply.'}
  try {
    const {taskId} = await applyTunnels(serverId, {requestedBy, adopt})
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

  /** A server's tunnels, each with what frpc reports for its two names, plus hand-installed tunnels found there. */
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
    const known = new Set(rows.map((r) => r.name))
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
      legacy: (status?.legacy ?? []).map((l) => {
        const isKnown = known.has(l.name)
        // Taken over and the agent's tunnel serves both names: the old install can go.
        const serving = proxy(`${l.name}-web`)?.status === 'running' && proxy(`${l.name}-api`)?.status === 'running'
        return {...l, hosts: tunnelHosts(l.name, settings.domain), known: isKnown, cleanupReady: isKnown && !l.active && serving}
      }),
      cleanupAgentReady: !!server.agentVersion && compareVersions(server.agentVersion, CLEANUP_AGENT_SINCE) >= 0,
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
   * Takes over a tunnel installed by hand (varion-tunnel-<name>, or the Windows task VarionTunnel-<name>): records its name and ports, then the agent stops the
   * old unit and publishes the same names from deployer-tunnel. The site is unreachable for the few seconds in between.
   */
  adopt: protectedProcedure
    .input(z.object({serverId: z.string().uuid(), unit: z.string().regex(/^(varion-tunnel|VarionTunnel)-[a-z0-9-]{1,60}$/), client: Codename.optional()}))
    .mutation(async ({ctx, input}) => {
      const [server] = await db.select({inventory: schema.servers.inventory}).from(schema.servers).where(eq(schema.servers.id, input.serverId))
      const legacy = server?.inventory?.tunnel?.legacy.find((l) => l.unit === input.unit)
      if (!legacy) throw new TRPCError({code: 'NOT_FOUND', message: `${input.unit} isn't on this server (refresh the inventory?)`})
      if (!TunnelName.safeParse(legacy.name).success) throw new TRPCError({code: 'BAD_REQUEST', message: `${legacy.name} isn't a valid tunnel name`})
      const [existing] = await db.select().from(schema.tunnels).where(eq(schema.tunnels.name, legacy.name))
      if (existing && existing.serverId !== input.serverId)
        throw new TRPCError({code: 'CONFLICT', message: `${legacy.name} is already a tunnel on another server`})
      if (!existing) {
        const clash = await nameClash(legacy.name)
        if (clash) throw new TRPCError({code: 'CONFLICT', message: `${legacy.name} would clash with ${clash}`})
        const frontendPort = legacy.frontendPort ?? 1000
        const backendPort = legacy.backendPort ?? 3015
        const taken = await portTaken(input.serverId, [frontendPort, backendPort])
        if (taken) throw new TRPCError({code: 'CONFLICT', message: `Port ${taken.port} is already used by ${taken.name} on this server`})
        // The old tunnel's name is usually the client's codename.
        let clientId = await clientIdFor(input.client)
        if (!clientId) {
          const [c] = await db.select({id: schema.clients.id}).from(schema.clients).where(eq(schema.clients.codename, legacy.name))
          clientId = c?.id ?? null
        }
        await db.insert(schema.tunnels).values({serverId: input.serverId, name: legacy.name, clientId, frontendPort, backendPort, createdBy: ctx.user.label})
      }
      await audit(ctx.user, 'tunnel.adopt', `server:${input.serverId}`, {unit: input.unit, name: legacy.name}, ctx.ip)
      const {taskId} = await applyTunnels(input.serverId, {requestedBy: ctx.user.label, adopt: [input.unit]})
      return {taskId}
    }),

  /**
   * Removes the old install of a tunnel that was taken over: its systemd unit or Windows scheduled task, and what the
   * old installer made in its folder (configs with the token, logs, its frpc). The agent refuses unless its own
   * tunnel serves both names.
   */
  removeOld: protectedProcedure.input(z.object({serverId: z.string().uuid(), unit: LegacyUnit})).mutation(async ({ctx, input}) => {
    const [server] = await db
      .select({inventory: schema.servers.inventory, agentVersion: schema.servers.agentVersion})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.serverId))
    if (!server) throw new TRPCError({code: 'NOT_FOUND'})
    if (!server.agentVersion || compareVersions(server.agentVersion, CLEANUP_AGENT_SINCE) < 0)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Removing an old tunnel needs agent ${CLEANUP_AGENT_SINCE} or later. Update the agent first.`})
    const legacy = server.inventory?.tunnel?.legacy.find((l) => l.unit === input.unit)
    if (!legacy) throw new TRPCError({code: 'NOT_FOUND', message: `${input.unit} isn't on this server any more`})
    if (legacy.active) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${input.unit} is still running; take it over first`})
    const [row] = await db.select({id: schema.tunnels.id}).from(schema.tunnels).where(eq(schema.tunnels.name, legacy.name))
    if (!row) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${legacy.name} hasn't been taken over`})
    const {taskId} = await startAgentTask({
      serverId: input.serverId,
      kind: 'tunnel',
      command: 'cleanupLegacyTunnel',
      args: {cleanupLegacyTunnel: {unit: input.unit}},
      requestedBy: ctx.user.label,
    })
    await audit(ctx.user, 'tunnel.remove_old', `server:${input.serverId}`, {unit: input.unit, name: legacy.name}, ctx.ip)
    return {taskId}
  }),
})

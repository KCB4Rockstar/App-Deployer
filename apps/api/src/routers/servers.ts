import {z} from 'zod'
import {desc, eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {hashToken, newAgentToken} from '../crypto.ts'
import {audit} from '../audit.ts'
import {env} from '../env.ts'
import {isConnected, sendCommand} from '../agent/hub.ts'

/** What to paste on the server. The token is shown once and only its hash is stored. */
function installCommand(token: string) {
  // The agent endpoint also serves the install script and binary, so a new server only needs to reach one host.
  const base = env.AGENT_PUBLIC_URL.replace(/^ws/, 'http').replace(/\/agent\/ws$/, '')
  return `curl -fsSL ${base}/agent/install.sh | sudo bash -s -- --token ${token}`
}

const serverColumns = {
  id: schema.servers.id,
  name: schema.servers.name,
  providerId: schema.servers.providerId,
  externalId: schema.servers.externalId,
  region: schema.servers.region,
  publicIp: schema.servers.publicIp,
  agentStatus: schema.servers.agentStatus,
  agentVersion: schema.servers.agentVersion,
  facts: schema.servers.facts,
  heartbeat: schema.servers.heartbeat,
  lastSeenAt: schema.servers.lastSeenAt,
  inventoryAt: schema.servers.inventoryAt,
  createdAt: schema.servers.createdAt,
}

export const serversRouter = router({
  list: protectedProcedure.query(async () => {
    const rows = await db
      .select({...serverColumns, inventory: schema.servers.inventory})
      .from(schema.servers)
      .orderBy(schema.servers.name)
    // The list page only needs counts, not the full inventory.
    return rows.map(({inventory, ...r}) => ({
      ...r,
      pm2Count: inventory?.pm2.length ?? null,
      pm2Unhealthy: inventory?.pm2.filter((p) => p.status !== 'online').length ?? null,
      siteCount: inventory?.nginx.length ?? null,
    }))
  }),

  get: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [row] = await db
      .select({...serverColumns, inventory: schema.servers.inventory})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.id))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    return {...row, connected: isConnected(row.id)}
  }),

  register: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(64),
        publicIp: z.union([z.ipv4(), z.literal('')]).optional(),
        providerId: z.string().uuid().optional(),
        externalId: z.string().optional(),
        region: z.string().optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const token = newAgentToken()
      const [row] = await db
        .insert(schema.servers)
        .values({...input, publicIp: input.publicIp || null, agentTokenHash: hashToken(token)})
        .returning({id: schema.servers.id})
        .catch((e) => {
          if (String(e?.cause?.code ?? e?.code) === '23505')
            throw new TRPCError({code: 'CONFLICT', message: `A server named ${input.name} already exists`})
          throw e
        })
      await audit(ctx.user, 'server.register', `server:${row!.id}`, {name: input.name}, ctx.ip)
      return {id: row!.id, token, installCommand: installCommand(token)}
    }),

  /** Issues a new agent token. The old one stops working immediately and its live connection is dropped. */
  rotateToken: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const token = newAgentToken()
    await db.update(schema.servers).set({agentTokenHash: hashToken(token)}).where(eq(schema.servers.id, input.id))
    await audit(ctx.user, 'server.rotate_token', `server:${input.id}`, null, ctx.ip)
    return {token, installCommand: installCommand(token)}
  }),

  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [row] = await db.delete(schema.servers).where(eq(schema.servers.id, input.id)).returning({name: schema.servers.name})
    await audit(ctx.user, 'server.remove', `server:${input.id}`, {name: row?.name}, ctx.ip)
  }),

  refreshInventory: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(({input}) => {
    if (!sendCommand(input.id, 'refreshInventory'))
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The agent is not connected'})
    return {sent: true}
  }),

  recentActivity: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) =>
    db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.target, `server:${input.id}`))
      .orderBy(desc(schema.auditLog.at))
      .limit(20),
  ),
})

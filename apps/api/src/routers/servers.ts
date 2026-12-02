import {z} from 'zod'
import {and, desc, eq} from 'drizzle-orm'
import {SetupStep, type CommandArgs, type CommandName, type Inventory} from '@vec/shared'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {hashToken, newAgentToken} from '../crypto.ts'
import {audit} from '../audit.ts'
import {env} from '../env.ts'
import {isConnected, sendCommand} from '../agent/hub.ts'
import {agentRelease, compareVersions} from '../agent/release.ts'

/** Missing setup steps that can run now. Null when the agent is too old to report setup. */
function pendingSetup(inventory: Omit<Inventory, 'type'> | null) {
  if (!inventory?.setup) return null
  return inventory.setup.filter((c) => c.state === 'missing').map((c) => c.step)
}

/** Agents from 0.2.0 can replace themselves when asked; older ones need the install command run once. */
const SELF_UPDATE_SINCE = '0.2.0'
const canSelfUpdate = (v: string | null) => !!v && compareVersions(v, SELF_UPDATE_SINCE) >= 0

function updateAvailable(current: string | null, latest: string | null) {
  return !!current && !!latest && compareVersions(latest, current) > 0
}

/** Records a long-running task and sends it to the agent. One task per server at a time. */
async function startTask(
  ctx: {user: {id: string; email: string}; ip: string},
  serverId: string,
  kind: 'setup' | 'agentUpdate',
  command: CommandName,
  args: CommandArgs,
) {
  if (!isConnected(serverId)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The agent is not connected'})
  const [busy] = await db
    .select({id: schema.serverTasks.id})
    .from(schema.serverTasks)
    .where(and(eq(schema.serverTasks.serverId, serverId), eq(schema.serverTasks.status, 'running')))
    .limit(1)
  if (busy) throw new TRPCError({code: 'CONFLICT', message: 'Another task is still running on this server'})
  const [task] = await db
    .insert(schema.serverTasks)
    .values({serverId, kind, args, requestedBy: ctx.user.email})
    .returning({id: schema.serverTasks.id})
  if (!sendCommand(serverId, command, args, task!.id)) {
    await db
      .update(schema.serverTasks)
      .set({status: 'failed', error: 'The agent disconnected before the task was sent.', finishedAt: new Date()})
      .where(eq(schema.serverTasks.id, task!.id))
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The agent is not connected'})
  }
  await audit(ctx.user, `server.${kind === 'setup' ? 'setup' : 'agent_update'}`, `server:${serverId}`, {task: task!.id, ...args, sha256: undefined}, ctx.ip)
  return {taskId: task!.id}
}

/** What to paste on the server. The token is shown once and only its hash is stored. */
function installCommand(token: string) {
  return `curl -fsSL ${agentBase()}/agent/install.sh | sudo bash -s -- --token ${token}`
}

/** The agent endpoint also serves the install script and binary, so a new server only needs to reach one host. */
function agentBase() {
  return env.AGENT_PUBLIC_URL.replace(/^ws/, 'http').replace(/\/agent\/ws$/, '')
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
    const latest = (await agentRelease())?.version ?? null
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
      setupPending: pendingSetup(inventory)?.length ?? null,
      agentUpdateAvailable: updateAvailable(r.agentVersion, latest),
    }))
  }),

  get: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const [row] = await db
      .select({...serverColumns, inventory: schema.servers.inventory})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.id))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    const latest = (await agentRelease())?.version ?? null
    return {
      ...row,
      connected: isConnected(row.id),
      latestAgentVersion: latest,
      agentUpdateAvailable: updateAvailable(row.agentVersion, latest),
      agentCanSelfUpdate: canSelfUpdate(row.agentVersion),
      /** Updates an installed agent in place, keeping its token. For agents too old to update themselves. */
      manualUpdateCommand: `curl -fsSL ${agentBase()}/agent/install.sh | sudo bash`,
    }
  }),

  /** Runs setup steps on the server: the ones given, or every missing one. Blocked steps are refused. */
  runSetup: protectedProcedure
    .input(z.object({id: z.string().uuid(), steps: z.array(SetupStep).min(1).optional()}))
    .mutation(async ({ctx, input}) => {
      const [row] = await db
        .select({inventory: schema.servers.inventory})
        .from(schema.servers)
        .where(eq(schema.servers.id, input.id))
      if (!row) throw new TRPCError({code: 'NOT_FOUND'})
      const checks = row.inventory?.setup
      if (!checks)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'This agent is too old to run setup. Update the agent first.'})
      const steps = input.steps ?? pendingSetup(row.inventory)!
      if (!steps.length) throw new TRPCError({code: 'BAD_REQUEST', message: 'Nothing to set up'})
      for (const step of steps) {
        const c = checks.find((x) => x.step === step)
        if (c?.state === 'blocked') throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${step}: ${c.detail}`})
      }
      return startTask(ctx, input.id, 'setup', 'runSetup', {steps})
    }),

  /** Has the agent replace itself with the version this control plane serves, then restart. */
  updateAgent: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [row] = await db
      .select({facts: schema.servers.facts, agentVersion: schema.servers.agentVersion})
      .from(schema.servers)
      .where(eq(schema.servers.id, input.id))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    const release = await agentRelease()
    if (!release) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'No agent build found. Run build.ps1 in apps/agent.'})
    const arch = row.facts?.arch as keyof typeof release.sha256 | undefined
    const sha256 = arch ? release.sha256[arch] : undefined
    if (!sha256) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `No agent build for ${row.facts?.arch ?? 'this architecture'}`})
    if (!canSelfUpdate(row.agentVersion))
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Agents older than ${SELF_UPDATE_SINCE} can't update themselves. Run the install command on the server once.`})
    if (row.agentVersion && compareVersions(release.version, row.agentVersion) < 0)
      throw new TRPCError({code: 'BAD_REQUEST', message: `The server runs ${row.agentVersion}, newer than ${release.version}`})
    return startTask(ctx, input.id, 'agentUpdate', 'updateAgent', {version: release.version, sha256})
  }),

  /** Recent tasks, without their output. */
  tasks: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) => {
    const t = schema.serverTasks
    return db
      .select({
        id: t.id,
        kind: t.kind,
        args: t.args,
        status: t.status,
        error: t.error,
        requestedBy: t.requestedBy,
        createdAt: t.createdAt,
        finishedAt: t.finishedAt,
      })
      .from(t)
      .where(eq(t.serverId, input.id))
      .orderBy(desc(t.createdAt))
      .limit(15)
  }),

  task: protectedProcedure.input(z.object({taskId: z.string().uuid()})).query(async ({input}) => {
    const [row] = await db.select().from(schema.serverTasks).where(eq(schema.serverTasks.id, input.taskId))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    return row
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

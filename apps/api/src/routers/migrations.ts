import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {and, eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {Codename, TableName} from '@vec/shared'
import {oldSearchOn, stopOldSearch} from '../deploy/oldSearch.ts'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {compareVersions} from '../agent/release.ts'
import {startJob} from '../deploy/jobs.ts'
import {serverNotReady, setDeploymentSetting} from '../deploy/deployments.ts'
import {nameClash, tunnelSettings} from '../deploy/tunnels.ts'
import {LOCAL_MIGRATE_AGENT_SINCE, stagingTunnelName} from '../deploy/localMigrations.ts'
import {windowsNotReady} from '../deploy/localbackups.ts'
import {LAN_ADDRESS, LAN_AGENT_SINCE, applyLan, lanAgentProblem, suggestedAddresses, suggestedLan} from '../deploy/lan.ts'
import {connect} from './clusters.ts'
import {deployComponent, loadDeployment} from '../deploy/deployments.ts'
import type {LanAccessSettings} from '../db/schema.ts'
import {capacityProblem, migrationChecks} from '../deploy/usage.ts'
import {registryCredentials, sharedEnv} from '../deploy/settings.ts'
import {
  MIGRATE_AGENT_SINCE,
  cancelMigration,
  checkLegacyEnv,
  legacyApps,
  loadMigration,
  reviewSettings,
  stageMigration,
  switchBack,
  switchOver,
} from '../deploy/migrations.ts'

const fail = (code: 'PRECONDITION_FAILED' | 'NOT_FOUND' | 'CONFLICT' | 'BAD_REQUEST', message: string): never => {
  throw new TRPCError({code, message})
}

/**
 * Leaves optional components out of a migration before anything of theirs is deployed: they're taken off the
 * deployment and out of the migration's hostnames, so staging and the switch don't touch them. Their old site is left
 * as it is on the old server. They can be added from the client's page later.
 */
async function skipComponents(m: Awaited<ReturnType<typeof loadMigration>>, keys: string[]) {
  const links = await db
    .select({id: schema.components.id, key: schema.components.key, name: schema.components.name, required: schema.components.required, kind: schema.components.kind, version: schema.deploymentComponents.version})
    .from(schema.deploymentComponents)
    .innerJoin(schema.components, eq(schema.components.id, schema.deploymentComponents.componentId))
    .where(eq(schema.deploymentComponents.deploymentId, m.deploymentId))
  for (const key of keys) {
    const c = links.find((l) => l.key === key)
    if (!c) continue
    if (c.required || c.kind === 'api') fail('BAD_REQUEST', `${c.name} is needed and can't be left out`)
    if (c.version) fail('PRECONDITION_FAILED', `${c.name} is already deployed on staging; remove it from the Components list instead`)
    await db
      .delete(schema.deploymentComponents)
      .where(and(eq(schema.deploymentComponents.deploymentId, m.deploymentId), eq(schema.deploymentComponents.componentId, c.id)))
  }
  const drop = <T,>(h: Record<string, T>) => Object.fromEntries(Object.entries(h).filter(([k]) => !keys.includes(k)))
  await db
    .update(schema.migrations)
    .set({stagingHostnames: drop(m.stagingHostnames), liveHostnames: drop(m.liveHostnames)})
    .where(eq(schema.migrations.id, m.id))
}

async function migrationOrThrow(id: string) {
  try {
    return await loadMigration(id)
  } catch {
    return fail('NOT_FOUND', 'Migration not found')
  }
}

async function serverOrThrow(id: string) {
  const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, id))
  return s ?? fail('NOT_FOUND', 'Server not found')
}

/** Why an old server can't be migrated from yet, or null. */
function sourceNotReady(s: {id: string; name: string; agentVersion: string | null}) {
  if (!isConnected(s.id)) return `${s.name}'s agent isn't connected`
  if (!s.agentVersion || compareVersions(s.agentVersion, MIGRATE_AGENT_SINCE) < 0)
    return `${s.name}'s agent is ${s.agentVersion ?? 'unknown'}; migrating needs ${MIGRATE_AGENT_SINCE}. Update it on the server's page when it's safe to.`
  return null
}

export const migrationsRouter = router({
  /**
   * Every old server's pm2 apps that look like client backends, with the hostnames nginx sends to them, whether
   * they're already being migrated, and the servers ready to receive them.
   */
  overview: protectedProcedure.query(async () => {
    const servers = await db.select().from(schema.servers)
    const started = await db
      .select({
        id: schema.migrations.id,
        sourceServerId: schema.migrations.sourceServerId,
        pm2Name: schema.migrations.pm2Name,
        stage: schema.migrations.stage,
        codename: schema.clients.codename,
        targetServerId: schema.deployments.serverId,
        createdAt: schema.migrations.createdAt,
      })
      .from(schema.migrations)
      .innerJoin(schema.deployments, eq(schema.deployments.id, schema.migrations.deploymentId))
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    const tunnels = await db.select().from(schema.tunnels)
    const sources = servers
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        agentVersion: s.agentVersion,
        // A local server's clients move to containers on the same machine, so it must be ready for them itself.
        notReady: sourceNotReady(s) ?? (s.kind === 'local' ? serverNotReady(s) : null),
        apps: legacyApps(s.inventory).map((a) => ({
          ...a,
          /** A local server's app: the tunnel publishing it (its API name goes to the app's port). */
          tunnel: s.kind === 'local' ? (tunnels.find((t) => t.serverId === s.id && a.port && t.backendPort === a.port)?.name ?? null) : null,
          migration: started.find((m) => m.sourceServerId === s.id && m.pm2Name === a.pm2Name) ?? null,
          /** Why a pm2 for Windows app can't move yet (agent, WSL's networking), or null. */
          windowsBlocked: a.windows ? windowsNotReady(s) : null,
        })),
      }))
      .filter((s) => s.apps.length)
    const targets = servers
      .filter((s) => s.kind !== 'local' && !serverNotReady(s) && isConnected(s.id))
      .map((s) => ({id: s.id, name: s.name, publicIp: s.publicIp}))
    return {sources, targets, migrations: started, agentSince: MIGRATE_AGENT_SINCE, localAgentSince: LOCAL_MIGRATE_AGENT_SINCE}
  }),

  /**
   * Step 1: reads the old backend's .env through the old server's agent and creates the client on the new server
   * with those settings, ready for review. Nothing is deployed and nothing on the old server changes.
   */
  prepare: protectedProcedure
    .input(
      z.object({
        sourceServerId: z.string().uuid(),
        pm2Name: z.string().min(1).max(64),
        targetServerId: z.string().uuid(),
        codename: Codename,
        displayName: z.string().trim().min(1).max(100),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const source = await serverOrThrow(input.sourceServerId)
      const target = await serverOrThrow(input.targetServerId)
      if (source.kind === 'local') return prepareLocal(ctx, source, input)
      if (target.kind === 'local') fail('BAD_REQUEST', "A client can't move onto a local server; local servers run their own clients")
      if (source.id === target.id) fail('BAD_REQUEST', 'Pick a different, already set up server to move to')
      const notReady = sourceNotReady(source) ?? serverNotReady(target)
      if (notReady) fail('PRECONDITION_FAILED', notReady)
      if (!isConnected(target.id)) fail('PRECONDITION_FAILED', `${target.name}'s agent isn't connected`)
      if (!(await registryCredentials())) fail('PRECONDITION_FAILED', 'Add a GHCR pull token in Settings → Deploy first')
      const app = legacyApps(source.inventory).find((a) => a.pm2Name === input.pm2Name) ?? fail('NOT_FOUND', `No pm2 app ${input.pm2Name} on ${source.name}`)
      if (!app.apiHost) fail('PRECONDITION_FAILED', `No nginx site on ${source.name} sends traffic to ${input.pm2Name}'s port, so its address is unknown`)
      const [exists] = await db.select().from(schema.clients).where(eq(schema.clients.codename, input.codename))
      if (exists) fail('CONFLICT', `${input.codename} already exists`)
      const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
      if (!zone) fail('PRECONDITION_FAILED', 'Set a base DNS zone in Settings first')

      const read = await runCommand(source.id, randomUUID(), 'readLegacyEnv', {readLegacyEnv: {pm2Name: input.pm2Name}}, 60_000)
      if (!read.ok || !read.data) fail('PRECONDITION_FAILED', `Couldn't read ${input.pm2Name}'s .env: ${read.error ?? 'nothing came back'}`)
      const env = read.data!
      try {
        checkLegacyEnv(env)
      } catch (e) {
        fail('PRECONDITION_FAILED', (e as Error).message)
      }
      const [cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.host, env.DB2_HOST!))
      if (!cluster) fail('PRECONDITION_FAILED', `The database server ${env.DB2_HOST} isn't in the dashboard. Add it under Databases first.`)

      const components = await db.select().from(schema.components)
      const backend = components.find((c) => c.key === 'backend')!
      const admin = components.find((c) => c.key === 'admin')
      const via = components.find((c) => c.key === 'inventory-assistant' && c.image)
      const parts = [
        {comp: backend, live: app.apiHost!},
        ...(admin && app.adminHost ? [{comp: admin, live: app.adminHost}] : []),
        ...(via && app.viaHost ? [{comp: via, live: app.viaHost}] : []),
      ]
      // A client on its own domain (api.posecosmetics.co) also gets its varion.one name, which stays the main one;
      // its own name becomes a custom domain of the new deployment.
      const liveHostnames = Object.fromEntries(
        parts.map((p) => [
          p.comp.key,
          p.live.endsWith('.' + zone!.domain) ? [p.live] : [`${p.comp.defaultPrefix}.${input.codename}.${zone!.domain}`, p.live],
        ]),
      )
      const stagingHostnames = Object.fromEntries(parts.map((p) => [p.comp.key, [`${p.comp.defaultPrefix}.${input.codename}staging.${zone!.domain}`]]))
      const {store, review} = reviewSettings(env, await sharedEnv(), input.codename)

      const {deploymentId, migrationId} = await db.transaction(async (tx) => {
        const [client] = await tx.insert(schema.clients).values({codename: input.codename, displayName: input.displayName}).returning({id: schema.clients.id})
        const [dep] = await tx
          .insert(schema.deployments)
          .values({clientId: client!.id, serverId: target.id, dbClusterId: cluster!.id, databaseName: env.DB2_DATABASE!, status: 'legacy'})
          .returning({id: schema.deployments.id})
        for (const p of parts)
          await tx.insert(schema.deploymentComponents).values({deploymentId: dep!.id, componentId: p.comp.id, hostnames: stagingHostnames[p.comp.key]!})
        const [m] = await tx
          .insert(schema.migrations)
          .values({
            deploymentId: dep!.id,
            sourceServerId: source.id,
            pm2Name: input.pm2Name,
            liveHostnames,
            stagingHostnames,
            liveDatabase: env.DB2_DATABASE!,
            stagingDatabase: `${env.DB2_DATABASE}_staging`,
            liveSettings: {ADMIN_URI: env.ADMIN_URI ?? ''},
            settingsReview: review,
            createdBy: ctx.user.label,
          })
          .returning({id: schema.migrations.id})
        return {deploymentId: dep!.id, migrationId: m!.id}
      })
      for (const [k, v] of Object.entries(store)) await setDeploymentSetting(deploymentId, k, v.value, v.secret, ctx.user.label)
      await audit(
        ctx.user,
        'migration.prepare',
        `deployment:${deploymentId}`,
        {from: source.name, pm2: input.pm2Name, to: target.name, extra: review.filter((r) => r.kind === 'extra').map((r) => r.key)},
        ctx.ip,
      )
      return {deploymentId, migrationId, codename: input.codename}
    }),

  /** Whether the new server and the database have room for staging (a second backend and a copy of the database). */
  capacity: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) => migrationChecks(input.id)),

  /** The migration of one deployment, if any. */
  get: protectedProcedure.input(z.object({deploymentId: z.string().uuid()})).query(async ({input}) => {
    const [m] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, input.deploymentId))
    if (!m) return null
    const [source] = m.sourceServerId ? await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId)) : []
    const [dep] = await db.select().from(schema.deployments).where(eq(schema.deployments.id, m.deploymentId))
    const [target] = dep?.serverId ? await db.select().from(schema.servers).where(eq(schema.servers.id, dep.serverId)) : []
    return {
      ...m,
      source: source ? {id: source.id, name: source.name, publicIp: source.publicIp, notReady: sourceNotReady(source)} : null,
      /** Local network access (local migrations): what's set, what the tunnel suggests, and the machine's addresses. */
      lan: m.tunnelId
        ? {
            settings: dep?.lanAccess ?? null,
            suggested: await suggestedLan(m),
            addresses: suggestedAddresses(target?.inventory),
            agentSince: LAN_AGENT_SINCE,
            agentReady: target ? !lanAgentProblem({server: target}) : false,
          }
        : null,
      /** Light staging copies need agent 0.18.0 on the server staging runs on. */
      lightReady: compareVersions(target?.agentVersion ?? '0', '0.18.0') >= 0,
      /** After the switch-over: the source server's pm2 Meilisearch, and the pm2 apps there that may still use it. */
      oldSearch: m.stage === 'live' && source ? await oldSearchOn(source) : null,
    }
  }),

  /** Moves a switched-over migration's card to the bottom of the client's page (or back to the top). */
  dismiss: protectedProcedure.input(z.object({id: z.string().uuid(), dismissed: z.boolean()})).mutation(async ({ctx, input}) => {
    const m = await migrationOrThrow(input.id)
    if (input.dismissed && m.stage !== 'live') fail('PRECONDITION_FAILED', 'Only a migration that has switched over can be dismissed')
    await db.update(schema.migrations).set({dismissedAt: input.dismissed ? new Date() : null}).where(eq(schema.migrations.id, m.id))
    await audit(ctx.user, input.dismissed ? 'migration.dismiss' : 'migration.undismiss', `deployment:${m.deploymentId}`, null, ctx.ip)
  }),

  /** Stops the old pm2 Meilisearch on the source server once nothing running there uses it; switching back starts it. */
  stopOldSearch: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const m = await migrationOrThrow(input.id)
    if (m.stage !== 'live') fail('PRECONDITION_FAILED', 'This client has not switched over')
    const source = await serverOrThrow(m.sourceServerId ?? fail('PRECONDITION_FAILED', 'The old server is gone'))
    const notReady = sourceNotReady(source)
    if (notReady) fail('PRECONDITION_FAILED', notReady)
    const old = await oldSearchOn(source)
    if (old?.usedBy.length) fail('PRECONDITION_FAILED', `Still running on ${source.name} and may use it: ${old.usedBy.join(', ')}`)
    const r = await startJob(
      {serverId: source.id, deploymentId: m.deploymentId, kind: 'migration', args: {}, requestedBy: ctx.user.label},
      (job) => stopOldSearch(job, m.id),
    )
    await audit(ctx.user, 'migration.stopOldSearch', `deployment:${m.deploymentId}`, {on: source.name, apps: old?.apps.map((a) => a.name), task: r.taskId}, ctx.ip)
    return r
  }),

  /** Step 2 (and refresh): copy the live database and deploy on the staging hostnames. */
  stage: protectedProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        versions: z.record(z.string(), z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)),
        /** Optional components not to bring along (such as the inventory assistant); they can be added later. */
        skip: z.array(z.string().regex(/^[a-z0-9-]{1,40}$/)).max(10).default([]),
        /** Go ahead although the capacity checks say it doesn't fit (first staging only). */
        ignoreCapacity: z.boolean().default(false),
        /** full: a copy of the live database; light: without the rows of lightTables; skip: no staging at all. */
        mode: z.enum(['full', 'light', 'skip']).default('full'),
        lightTables: z.array(TableName).max(25).default([]),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const m = await migrationOrThrow(input.id)
      if (m.stage === 'live') fail('PRECONDITION_FAILED', 'This client has already switched over')
      const [dep] = await db.select().from(schema.deployments).where(eq(schema.deployments.id, m.deploymentId))
      const target = await serverOrThrow(dep!.serverId!)
      const notReady = serverNotReady(target)
      if (notReady) fail('PRECONDITION_FAILED', notReady)
      if (input.mode === 'light' && !input.lightTables.length) fail('BAD_REQUEST', 'Pick the tables whose rows the light copy leaves out')
      if (input.mode === 'light') {
        // Only tables nothing points at: the copy's foreign keys would fail otherwise.
        const sizes = await tableSizes(m)
        const blocked = input.lightTables.filter((t) => sizes.find((x) => x.name === t)?.referenced !== false)
        if (blocked.length) fail('BAD_REQUEST', `Other tables point at the rows of ${blocked.join(', ')}, so they can't be left out`)
      }
      if (m.stage === 'review' && input.mode !== 'skip' && !input.ignoreCapacity) {
        const tight = capacityProblem(await migrationChecks(m.id))
        if (tight) fail('PRECONDITION_FAILED', tight)
      }
      if (input.skip.length) await skipComponents(m, input.skip)
      const r = await startJob(
        {serverId: target.id, deploymentId: m.deploymentId, kind: 'migration', args: {}, requestedBy: ctx.user.label},
        (job) => stageMigration(job, m.id, input.versions, ctx.user.label, {mode: input.mode, lightTables: input.lightTables}),
      )
      await audit(
        ctx.user,
        'migration.stage',
        `deployment:${m.deploymentId}`,
        {versions: input.versions, skip: input.skip, mode: input.mode, lightTables: input.lightTables, task: r.taskId},
        ctx.ip,
      )
      return r
    }),

  /** The biggest tables of the live database, for choosing what a light staging copy leaves out. */
  tables: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => tableSizes(await migrationOrThrow(input.id))),

  /**
   * Local network access for a client on a machine at its site (null turns it off). Saved for the switch-over; once
   * the client runs in containers it's applied now: the backend is redeployed at its version (it must accept the
   * local addresses), then Caddy takes the ports.
   */
  setLan: protectedProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        settings: z
          .object({
            ports: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/), z.number().int().min(1).max(65535)),
            addresses: z.array(z.string().regex(LAN_ADDRESS, 'an address such as 192.168.2.100 or a name such as varion-vec.local')).max(10),
          })
          .nullable(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const m = await migrationOrThrow(input.id)
      if (!m.tunnelId) fail('BAD_REQUEST', 'Local network access is for clients on a machine at their site')
      const s = input.settings
      if (s) {
        const ports = Object.values(s.ports)
        if (!ports.length) fail('BAD_REQUEST', 'Give at least one port')
        if (new Set(ports).size !== ports.length) fail('BAD_REQUEST', 'Each component needs its own port')
        const bad = ports.find((p) => !lanPortAllowed(p))
        if (bad) fail('BAD_REQUEST', `Port ${bad} can't be used (SSH, or what the containers use: 3100-3199, 7400, 7700, 7701, 8090)`)
      }
      const d = await loadDeployment(m.deploymentId)
      if (s && m.stage === 'live') {
        const problem = lanAgentProblem(d)
        if (problem) fail('PRECONDITION_FAILED', problem)
      }
      // Off is kept as no ports, so it isn't mistaken for "never set" (on by default at the switch-over).
      const stored: LanAccessSettings = s ? {ports: s.ports, addresses: s.addresses.map((a) => a.toLowerCase())} : {ports: {}, addresses: []}
      await db.update(schema.deployments).set({lanAccess: stored}).where(eq(schema.deployments.id, m.deploymentId))
      await audit(ctx.user, 'migration.lan', `deployment:${m.deploymentId}`, {settings: s}, ctx.ip)
      if (m.stage !== 'live') return {taskId: null}
      const api = d.components.find((c) => c.component.kind === 'api' && c.link.version)
      const r = await startJob(
        {serverId: d.server.id, deploymentId: m.deploymentId, kind: 'deploy', args: {}, requestedBy: ctx.user.label},
        async (job) => {
          await job.log(`## Local network access for ${d.client.codename}`)
          if (api) await deployComponent(job, m.deploymentId, api.component.key, api.link.version!, ctx.user.label)
          await applyLan(job, m.deploymentId)
        },
      )
      return {taskId: r.taskId}
    }),

  /** Step 3: a person has checked staging. */
  verify: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const m = await migrationOrThrow(input.id)
    if (m.stage !== 'staging') fail('PRECONDITION_FAILED', 'Only a staged migration can be marked verified')
    await db.update(schema.migrations).set({stage: 'verified', verifiedBy: ctx.user.label, verifiedAt: new Date()}).where(eq(schema.migrations.id, m.id))
    await audit(ctx.user, 'migration.verify', `deployment:${m.deploymentId}`, {}, ctx.ip)
    return {ok: true}
  }),

  /** Step 4: the switch. The caller types the client's codename. */
  switchOver: protectedProcedure.input(z.object({id: z.string().uuid(), confirm: z.string()})).mutation(async ({ctx, input}) => {
    const m = await migrationOrThrow(input.id)
    if (m.stage !== 'verified') fail('PRECONDITION_FAILED', 'Staging has to be verified first')
    const [row] = await db
      .select({codename: schema.clients.codename, serverId: schema.deployments.serverId})
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .where(eq(schema.deployments.id, m.deploymentId))
    if (input.confirm !== row!.codename) fail('BAD_REQUEST', `Type ${row!.codename} to confirm`)
    const source = await serverOrThrow(m.sourceServerId ?? fail('PRECONDITION_FAILED', 'The old server is gone'))
    const notReady = sourceNotReady(source)
    if (notReady) fail('PRECONDITION_FAILED', notReady)
    const r = await startJob(
      {serverId: row!.serverId!, deploymentId: m.deploymentId, kind: 'migration', args: {}, requestedBy: ctx.user.label},
      (job) => switchOver(job, m.id, ctx.user.label),
    )
    await audit(ctx.user, 'migration.switch', `deployment:${m.deploymentId}`, {from: source.name, task: r.taskId}, ctx.ip)
    return r
  }),

  /** Undo the switch while the old server exists. The caller types the client's codename. */
  switchBack: protectedProcedure.input(z.object({id: z.string().uuid(), confirm: z.string()})).mutation(async ({ctx, input}) => {
    const m = await migrationOrThrow(input.id)
    if (m.stage !== 'live') fail('PRECONDITION_FAILED', 'This client has not switched over')
    const [row] = await db
      .select({codename: schema.clients.codename, serverId: schema.deployments.serverId})
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .where(eq(schema.deployments.id, m.deploymentId))
    if (input.confirm !== row!.codename) fail('BAD_REQUEST', `Type ${row!.codename} to confirm`)
    const source = await serverOrThrow(m.sourceServerId ?? fail('PRECONDITION_FAILED', 'The old server is gone'))
    const notReady = sourceNotReady(source)
    if (notReady) fail('PRECONDITION_FAILED', notReady)
    const r = await startJob(
      {serverId: row!.serverId!, deploymentId: m.deploymentId, kind: 'migration', args: {}, requestedBy: ctx.user.label},
      (job) => switchBack(job, m.id, ctx.user.label),
    )
    await audit(ctx.user, 'migration.switchBack', `deployment:${m.deploymentId}`, {to: source.name, task: r.taskId}, ctx.ip)
    return r
  }),

  /**
   * Abandons a migration before it switches over (or after switching back): everything made on the new side is
   * removed and the old server is left as it is, so the client can be migrated again later.
   */
  cancel: protectedProcedure.input(z.object({id: z.string().uuid(), confirm: z.string()})).mutation(async ({ctx, input}) => {
    const m = await migrationOrThrow(input.id)
    if (m.stage === 'live') fail('PRECONDITION_FAILED', 'This client runs on the new server; switch back first, then cancel')
    const [dep] = await db.select().from(schema.deployments).where(eq(schema.deployments.id, m.deploymentId))
    const [client] = await db.select().from(schema.clients).where(eq(schema.clients.id, dep!.clientId))
    if (input.confirm !== client!.codename) fail('BAD_REQUEST', `Type ${client!.codename} to confirm`)
    // Always the full clean-up: a staging attempt that failed partway leaves the stage at review with things made.
    const r = await startJob(
      {serverId: dep!.serverId!, deploymentId: m.deploymentId, kind: 'migration', args: {}, requestedBy: ctx.user.label},
      (job) => cancelMigration(job, m.id, ctx.user.label),
    )
    await audit(ctx.user, 'migration.cancel', `deployment:${m.deploymentId}`, {pm2: m.pm2Name, task: r.taskId}, ctx.ip)
    return {taskId: r.taskId}
  }),
})

type Ctx = {user: {id: string; email: string; label: string}; ip: string}
type Server = typeof schema.servers.$inferSelect

/**
 * Step 1 for a local server: the client moves to containers on the same machine. Its tunnel says its addresses
 * (<name>.<domain> and <name>api.<domain>); staging gets <name>staging. The database stays the machine's own.
 */
async function prepareLocal(ctx: Ctx, source: Server, input: {sourceServerId: string; pm2Name: string; targetServerId: string; codename: string; displayName: string}) {
  if (input.targetServerId !== source.id) fail('BAD_REQUEST', `${source.name} is a local server: its clients move to containers on the same machine`)
  const notReady = sourceNotReady(source) ?? serverNotReady(source)
  if (notReady) fail('PRECONDITION_FAILED', notReady)
  if (!(await registryCredentials())) fail('PRECONDITION_FAILED', 'Add a GHCR pull token in Settings → Deploy first')
  const app = legacyApps(source.inventory).find((a) => a.pm2Name === input.pm2Name) ?? fail('NOT_FOUND', `No pm2 app ${input.pm2Name} on ${source.name}`)
  const tunnel = app.port
    ? (await db.select().from(schema.tunnels).where(eq(schema.tunnels.serverId, source.id))).find((t) => t.backendPort === app.port)
    : undefined
  if (!tunnel) fail('PRECONDITION_FAILED', `No tunnel on ${source.name} publishes ${input.pm2Name} (port ${app.port ?? 'unknown'}). Add or take over its tunnel on the server's page first.`)
  const windows = app.windows ? windowsNotReady(source) : null
  if (windows) fail('PRECONDITION_FAILED', windows)
  const stagingName = stagingTunnelName(tunnel!.name)
  const clash = await nameClash(stagingName)
  if (clash && clash !== stagingName) fail('CONFLICT', `The staging name ${stagingName} would clash with the tunnel ${clash}`)
  const [exists] = await db.select().from(schema.clients).where(eq(schema.clients.codename, input.codename))
  if (exists) fail('CONFLICT', `${input.codename} already exists`)

  const read = await runCommand(source.id, randomUUID(), 'readLegacyEnv', {readLegacyEnv: {pm2Name: input.pm2Name}}, 60_000)
  if (!read.ok || !read.data) fail('PRECONDITION_FAILED', `Couldn't read ${input.pm2Name}'s .env: ${read.error ?? 'nothing came back'}`)
  const env = read.data!
  try {
    checkLegacyEnv(env)
  } catch (e) {
    fail('PRECONDITION_FAILED', (e as Error).message)
  }
  if (!['localhost', '127.0.0.1', '::1'].includes(env.DB2_HOST!))
    fail('PRECONDITION_FAILED', `${input.pm2Name}'s database is on ${env.DB2_HOST}, not this machine; only a database on the machine itself is supported here`)

  const {domain} = await tunnelSettings()
  const components = await db.select().from(schema.components)
  const backend = components.find((c) => c.key === 'backend')!
  const admin = components.find((c) => c.key === 'admin' && c.image)
  const hostsFor = (name: string) => ({
    [backend.key]: [`${name}api.${domain}`],
    ...(admin ? {[admin.key]: [`${name}.${domain}`]} : {}),
  })
  const liveHostnames = hostsFor(tunnel!.name)
  const stagingHostnames = hostsFor(stagingName)
  const {store, review} = reviewSettings(env, await sharedEnv(), input.codename)

  const {deploymentId, migrationId} = await db.transaction(async (tx) => {
    const [client] = await tx.insert(schema.clients).values({codename: input.codename, displayName: input.displayName}).returning({id: schema.clients.id})
    const [dep] = await tx
      .insert(schema.deployments)
      .values({clientId: client!.id, serverId: source.id, dbClusterId: null, databaseName: env.DB2_DATABASE!, status: 'legacy'})
      .returning({id: schema.deployments.id})
    for (const [key, hosts] of Object.entries(stagingHostnames)) {
      const comp = components.find((c) => c.key === key)!
      await tx.insert(schema.deploymentComponents).values({deploymentId: dep!.id, componentId: comp.id, hostnames: hosts})
    }
    await tx.update(schema.tunnels).set({clientId: client!.id}).where(eq(schema.tunnels.id, tunnel!.id))
    const [m] = await tx
      .insert(schema.migrations)
      .values({
        deploymentId: dep!.id,
        sourceServerId: source.id,
        pm2Name: input.pm2Name,
        tunnelId: tunnel!.id,
        liveHostnames,
        stagingHostnames,
        liveDatabase: env.DB2_DATABASE!,
        stagingDatabase: `${env.DB2_DATABASE}_staging`,
        liveSettings: {ADMIN_URI: env.ADMIN_URI ?? ''},
        settingsReview: review,
        createdBy: ctx.user.label,
      })
      .returning({id: schema.migrations.id})
    return {deploymentId: dep!.id, migrationId: m!.id}
  })
  for (const [k, v] of Object.entries(store)) await setDeploymentSetting(deploymentId, k, v.value, v.secret, ctx.user.label)
  // Served on the site's network by default, on the ports nginx and pm2 use now; it can be turned off before the switch.
  const lan = await suggestedLan({tunnelId: tunnel!.id, deploymentId})
  if (lan && Object.keys(lan.ports).length) await db.update(schema.deployments).set({lanAccess: lan}).where(eq(schema.deployments.id, deploymentId))
  await audit(
    ctx.user,
    'migration.prepare',
    `deployment:${deploymentId}`,
    {on: source.name, pm2: input.pm2Name, tunnel: tunnel!.name, local: true, extra: review.filter((r) => r.kind === 'extra').map((r) => r.key)},
    ctx.ip,
  )
  return {deploymentId, migrationId, codename: input.codename}
}

/** Ports local network access may never take; the agent checks the same. */
function lanPortAllowed(p: number) {
  return p !== 22 && p !== 7400 && p !== 7700 && p !== 7701 && p !== 8090 && !(p >= 3100 && p <= 3199)
}

type TableSize = {name: string; bytes: number; rows: number; referenced: boolean}

/** The live database's biggest tables: from the machine's agent for a local client, else straight from the cluster. */
async function tableSizes(m: Awaited<ReturnType<typeof loadMigration>>): Promise<TableSize[]> {
  const d = await loadDeployment(m.deploymentId)
  let rows: TableSize[] = []
  if (m.tunnelId) {
    if (compareVersions(d.server.agentVersion ?? '0', '0.18.0') < 0) fail('PRECONDITION_FAILED', `Listing tables needs agent 0.18.0 or later on ${d.server.name}`)
    const r = await runCommand(d.server.id, randomUUID(), 'readTableSizes', {readTableSizes: {pm2Name: m.pm2Name, database: m.liveDatabase}}, 60_000)
    if (!r.ok || !r.data) fail('PRECONDITION_FAILED', `Couldn't list the tables: ${r.error ?? 'nothing came back'}`)
    rows = Object.entries(r.data!).map(([name, v]) => {
      const [bytes, count, ref] = v.split(' ')
      return {name, bytes: Number(bytes), rows: Number(count), referenced: ref === '1'}
    })
  } else {
    if (!d.deployment.dbClusterId) fail('PRECONDITION_FAILED', 'This deployment has no database cluster')
    const client = await connect(d.deployment.dbClusterId!, m.liveDatabase)
    try {
      const res = await client.query<{name: string; bytes: string; rows: string; referenced: boolean}>(TABLE_SIZES_SQL)
      rows = res.rows.map((r) => ({name: r.name, bytes: Number(r.bytes), rows: Number(r.rows), referenced: r.referenced}))
    } finally {
      await client.end().catch(() => {})
    }
  }
  return rows.sort((a, b) => b.bytes - a.bytes)
}

const TABLE_SIZES_SQL = `SELECT n.nspname || '.' || c.relname AS name, pg_total_relation_size(c.oid) AS bytes, greatest(c.reltuples, 0)::bigint AS rows,
  EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND k.confrelid = c.oid AND k.conrelid <> c.oid) AS referenced
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
ORDER BY 2 DESC LIMIT 25`

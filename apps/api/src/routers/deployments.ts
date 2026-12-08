import {z} from 'zod'
import {defaultWave} from '../deploy/helpers.ts'
import {and, desc, eq, inArray} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {Codename, type DeployedContainer} from '@vec/shared'
import {router, protectedProcedure} from '../trpc.ts'
import {capacityProblem, deploymentUsage, newClientChecks} from '../deploy/usage.ts'
import {RESOLVERS, propagation} from '../deploy/propagation.ts'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {audit} from '../audit.ts'
import {isConnected} from '../agent/hub.ts'
import {startJob} from '../deploy/jobs.ts'
import {serverBusy, startAgentTask} from '../agent/tasks.ts'
import {checkReportSeeds, overrideBlocked, seedsTarget} from '../deploy/reportSeeds.ts'
import {moveBlocker, moveDeployment} from '../deploy/moves.ts'
import {dbMoveBlocker, dbMovesOf, helperServers, moveDatabase, moveNeedsHelper, pickedHelper, placeName, type DbMoveTarget} from '../deploy/dbmoves.ts'
import {switchBlocker, switchCandidates, switchDatabase} from '../deploy/clusterdbs.ts'
import {ENV_KEY, KNOWN_SHARED, MANAGED_KEYS, REGION_DEFAULTS, regionValueProblem, registryCredentials, sharedEnv} from '../deploy/settings.ts'
import {
  addComponent,
  componentAction,
  databaseNameFor,
  deployComponent,
  initialSettings,
  loadDeployment,
  provision,
  deploySummary,
  removeComponent,
  removeDeployment,
  REMOVE_COMPONENT_SINCE,
  serverNotReady, serverReadiness,
  setDeploymentSetting,
} from '../deploy/deployments.ts'
import {backupTarget} from '../deploy/spaces.ts'
import {compareVersions} from '../agent/release.ts'

/** Components the dashboard can deploy (each also needs an image). */
const DEPLOYABLE = new Set(['backend', 'admin', 'inventory-assistant'])

type Ctx = {user: {id: string; email: string; label: string}; ip: string}

async function deploymentOrThrow(id: string) {
  try {
    return await loadDeployment(id)
  } catch (e) {
    throw new TRPCError({code: 'NOT_FOUND', message: (e as Error).message})
  }
}

/** Live containers for one deployment, from its server's last inventory. */
function containersFor(inventory: typeof schema.servers.$inferSelect.inventory, code: string): DeployedContainer[] {
  return inventory?.deployments?.filter((c) => c.code === code) ?? []
}

async function startDeploy(ctx: Ctx, deploymentId: string, component: string, version: string, rollback = false) {
  const d = await deploymentOrThrow(deploymentId)
  const notReady = serverNotReady(d.server)
  if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
  const r = await startJob(
    {
      serverId: d.server.id,
      deploymentId,
      kind: 'deploy',
      args: deploySummary(d.client.codename, component, version),
      requestedBy: ctx.user.label,
    },
    (job) => deployComponent(job, deploymentId, component, version, ctx.user.label, {rollback}),
  )
  await audit(ctx.user, rollback ? 'deployment.rollback' : 'deployment.deploy', `deployment:${deploymentId}`, {component, version, task: r.taskId}, ctx.ip)
  return r
}

export const deploymentsRouter = router({
  /** Everything the new-client form offers. */
  formOptions: protectedProcedure.query(async () => {
    const [servers, clusters, components, zones] = await Promise.all([
      db.select().from(schema.servers).orderBy(schema.servers.name),
      db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters).orderBy(schema.dbClusters.name),
      db.select().from(schema.components).orderBy(schema.components.sort),
      db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base')),
    ])
    const deployments = await db
      .select({serverId: schema.deployments.serverId})
      .from(schema.deployments)
      .where(inArray(schema.deployments.status, ['provisioning', 'healthy', 'degraded', 'deploying', 'failed', 'stopped']))
    const shared = await sharedEnv()
    const missingShared = KNOWN_SHARED.filter((k) => k.key.startsWith('DEV') && !shared[k.key]).map((k) => k.key)
    return {
      baseDomain: zones[0]?.domain ?? null,
      registryReady: !!(await registryCredentials()),
      missingShared,
      servers: servers.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        online: isConnected(s.id),
        memTotalBytes: s.facts?.memTotalBytes ?? null,
        memUsedBytes: s.heartbeat?.memUsedBytes ?? null,
        pm2Count: s.inventory?.pm2.length ?? 0,
        deployments: deployments.filter((d) => d.serverId === s.id).length,
        notReady: serverNotReady(s),
        notReadyShort: serverReadiness(s)?.short ?? null,
      })),
      clusters,
      components: components.map((c) => ({
        key: c.key,
        name: c.name,
        kind: c.kind,
        defaultPrefix: c.defaultPrefix,
        required: c.required,
        deployable: DEPLOYABLE.has(c.key) && !!c.image,
      })),
    }
  }),

  /** Whether a server and a database cluster have room for one more client. */
  capacity: protectedProcedure.input(z.object({serverId: z.string().uuid(), clusterId: z.string().uuid()})).query(async ({input}) => {
    const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.serverId))
    if (!server) throw new TRPCError({code: 'NOT_FOUND', message: 'Server not found'})
    return newClientChecks(server, input.clusterId)
  }),

  /**
   * What public DNS resolvers answer for this client's addresses, next to the zone's own answer, to see whether a
   * changed address (after a move or a migration) has reached everyone yet.
   */
  dns: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const links = await db
      .select({hostnames: schema.deploymentComponents.hostnames})
      .from(schema.deploymentComponents)
      .where(eq(schema.deploymentComponents.deploymentId, input.id))
    const aliases = await db
      .select({hostname: schema.domainAliases.hostname})
      .from(schema.domainAliases)
      .where(eq(schema.domainAliases.deploymentId, input.id))
    const hosts = [...new Set([...links.flatMap((l) => l.hostnames), ...aliases.map((a) => a.hostname)])].slice(0, 12)
    const [dep] = await db
      .select({ip: schema.servers.publicIp, name: schema.servers.name, kind: schema.servers.kind})
      .from(schema.deployments)
      .innerJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
      .where(eq(schema.deployments.id, input.id))
    return {
      server: dep ? {name: dep.name, ip: dep.kind === 'local' ? null : dep.ip} : null,
      resolvers: RESOLVERS.map((r) => ({key: r.key, name: r.name})),
      hosts: await propagation(hosts),
      checkedAt: new Date(),
    }
  }),

  /** What this client takes on its server: memory, its own files, its database. */
  usage: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) => deploymentUsage(input.id)),

  list: protectedProcedure.query(async () => {
    const rows = await db
      .select({
        id: schema.deployments.id,
        status: schema.deployments.status,
        codename: schema.clients.codename,
        displayName: schema.clients.displayName,
        serverId: schema.servers.id,
        serverName: schema.servers.name,
        serverKind: schema.servers.kind,
        inventory: schema.servers.inventory,
        // Where its database is: a cluster, or (no cluster, on a local server) that machine's own Postgres.
        databaseName: schema.deployments.databaseName,
        clusterId: schema.dbClusters.id,
        clusterName: schema.dbClusters.name,
        createdAt: schema.deployments.createdAt,
      })
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .leftJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
      .leftJoin(schema.dbClusters, eq(schema.dbClusters.id, schema.deployments.dbClusterId))
      .orderBy(schema.clients.displayName)
    const comps = rows.length
      ? await db
          .select({
            deploymentId: schema.deploymentComponents.deploymentId,
            key: schema.components.key,
            name: schema.components.name,
            version: schema.deploymentComponents.version,
            hostnames: schema.deploymentComponents.hostnames,
          })
          .from(schema.deploymentComponents)
          .innerJoin(schema.components, eq(schema.components.id, schema.deploymentComponents.componentId))
          .where(inArray(schema.deploymentComponents.deploymentId, rows.map((r) => r.id)))
          // The same order on every row: the components' own order (Backend, Admin, …), as everywhere else.
          .orderBy(schema.components.sort, schema.components.name)
      : []
    return rows.map(({inventory, ...r}) => ({
      ...r,
      components: comps.filter((c) => c.deploymentId === r.id),
      containers: containersFor(inventory, r.codename),
    }))
  }),

  /** A client's display name. The codename stays: it's in its hostnames, containers, databases and tunnel. */
  rename: protectedProcedure
    .input(z.object({codename: z.string(), displayName: z.string().trim().min(1).max(100)}))
    .mutation(async ({ctx, input}) => {
      const [row] = await db
        .update(schema.clients)
        .set({displayName: input.displayName})
        .where(eq(schema.clients.codename, input.codename))
        .returning({id: schema.clients.id})
      if (!row) throw new TRPCError({code: 'NOT_FOUND'})
      await audit(ctx.user, 'client.rename', `client:${input.codename}`, {displayName: input.displayName}, ctx.ip)
      return {ok: true}
    }),

  /** Includes the client in the nightly backups or leaves it out (its other backups still happen). */
  setAutoBackup: protectedProcedure.input(z.object({id: z.string().uuid(), on: z.boolean()})).mutation(async ({ctx, input}) => {
    const [row] = await db.update(schema.deployments).set({autoBackup: input.on}).where(eq(schema.deployments.id, input.id)).returning({id: schema.deployments.id})
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    await audit(ctx.user, 'deployment.autoBackup', `deployment:${input.id}`, {on: input.on}, ctx.ip)
    return {ok: true}
  }),

  get: protectedProcedure.input(z.object({codename: z.string()})).query(async ({input}) => {
    const [row] = await db
      .select({id: schema.deployments.id})
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .where(eq(schema.clients.codename, input.codename))
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    const d = await deploymentOrThrow(row.id)
    const [cluster] = d.deployment.dbClusterId
      ? await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.id, d.deployment.dbClusterId))
      : []
    return {
      id: d.deployment.id,
      status: d.deployment.status,
      pinned: d.deployment.pinned,
      autoBackup: d.deployment.autoBackup,
      rolloutWave: d.deployment.rolloutWave ?? defaultWave(input.codename),
      createdAt: d.deployment.createdAt,
      databaseName: d.deployment.databaseName,
      clusterName: cluster?.name ?? null,
      client: d.client,
      server: {
        id: d.server.id,
        name: d.server.name,
        publicIp: d.server.publicIp,
        kind: d.server.kind,
        online: isConnected(d.server.id),
        notReady: serverNotReady(d.server),
      },
      /** The database is the machine's own Postgres (a client in containers on a local server): local backups. */
      localDatabase: d.server.kind === 'local' && !d.deployment.dbClusterId && !!d.deployment.databaseName,
      components: d.components.map((c) => ({
        key: c.component.key,
        name: c.component.name,
        kind: c.component.kind,
        required: c.component.required,
        deployable: DEPLOYABLE.has(c.component.key) && !!c.component.image,
        version: c.link.version,
        previousVersion: c.link.previousVersion,
        deployedAt: c.link.deployedAt,
        hostnames: c.link.hostnames,
      })),
      containers: containersFor(d.server.inventory, d.client.codename),
      /** Components the dashboard could add to this deployment. */
      addable: (await db.select().from(schema.components).orderBy(schema.components.sort))
        .filter((c) => DEPLOYABLE.has(c.key) && c.image && !d.components.some((x) => x.component.id === c.id))
        .map((c) => ({key: c.key, name: c.name, kind: c.kind, defaultPrefix: c.defaultPrefix})),
    }
  }),

  /**
   * Health of a deployment, fetched from its public addresses: the API's /healthz, and each frontend's
   * /version.json (which says which build the browser actually gets).
   */
  health: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const d = await deploymentOrThrow(input.id)
    const get = async (url: string) => {
      try {
        const res = await fetch(url, {signal: AbortSignal.timeout(8000), headers: {'cache-control': 'no-cache'}})
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
        return {ok: res.ok, status: res.status, body}
      } catch (e) {
        return {ok: false, status: 0, body: null, error: (e as Error).message}
      }
    }
    const live = d.components.filter((c) => c.link.version && c.link.hostnames[0])
    const api = live.find((c) => c.component.kind === 'api')
    const [apiHealth, ...frontends] = await Promise.all([
      api ? get(`https://${api.link.hostnames[0]}/healthz`) : null,
      ...live
        .filter((c) => c.component.kind === 'spa')
        .map(async (c) => {
          const r = await get(`https://${c.link.hostnames[0]}/version.json`)
          return {key: c.component.key, ...r, version: typeof r.body?.version === 'string' ? r.body.version : null}
        }),
    ])
    if (!apiHealth && !frontends.length) return null
    return {
      ...(apiHealth ?? {ok: false, status: 0, body: null}),
      api: !!apiHealth,
      frontends: frontends as {key: string; ok: boolean; status: number; version: string | null; error?: string}[],
      checkedAt: new Date().toISOString(),
    }
  }),

  /** Adds a component (e.g. the admin) to a deployment that's already running, and deploys it. */
  addComponent: protectedProcedure
    .input(z.object({id: z.string().uuid(), component: z.string(), version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)}))
    .mutation(async ({ctx, input}) => {
      if (!DEPLOYABLE.has(input.component))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${input.component} can't be deployed from the dashboard yet`})
      const d = await deploymentOrThrow(input.id)
      const notReady = serverNotReady(d.server)
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      const existing = d.components.find((c) => c.component.key === input.component)
      if (existing?.link.version)
        throw new TRPCError({code: 'CONFLICT', message: `${existing.component.name} is already deployed; deploy a new version instead`})
      if (!existing) {
        const [comp] = await db.select().from(schema.components).where(eq(schema.components.key, input.component))
        if (!comp?.image) throw new TRPCError({code: 'BAD_REQUEST', message: `${input.component} has no image`})
        const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
        if (!zone) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set a base DNS zone in Settings first'})
        await db.insert(schema.deploymentComponents).values({
          deploymentId: input.id,
          componentId: comp.id,
          hostnames: [`${comp.defaultPrefix}.${d.client.codename}.${zone.domain}`],
        })
      }
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.id, kind: 'deploy', args: deploySummary(d.client.codename, input.component, input.version), requestedBy: ctx.user.label},
        (job) => addComponent(job, input.id, input.component, input.version, ctx.user.label),
      )
      await audit(ctx.user, 'deployment.add_component', `deployment:${input.id}`, {component: input.component, version: input.version, task: r.taskId}, ctx.ip)
      return r
    }),

  /** Takes an optional component (not the backend or the admin) off a client. The caller types its name to confirm. */
  removeComponent: protectedProcedure
    .input(z.object({id: z.string().uuid(), component: z.string(), confirm: z.string()}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      const c = d.components.find((x) => x.component.key === input.component)
      if (!c) throw new TRPCError({code: 'NOT_FOUND', message: `${input.component} isn't part of this client`})
      if (c.component.required || c.component.kind === 'api')
        throw new TRPCError({code: 'BAD_REQUEST', message: `${c.component.name} is required; it can only go with the whole client`})
      if (input.confirm !== c.component.key) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${c.component.key} to confirm`})
      if (compareVersions(d.server.agentVersion ?? '0', REMOVE_COMPONENT_SINCE) < 0)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Removing a component needs agent ${REMOVE_COMPONENT_SINCE} or later on ${d.server.name}. Update it first.`})
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.id, kind: 'deploy', args: {removeComponent: {code: d.client.codename, component: input.component}}, requestedBy: ctx.user.label},
        (job) => removeComponent(job, input.id, input.component, ctx.user.label),
      )
      await audit(ctx.user, 'deployment.remove_component', `deployment:${input.id}`, {component: input.component, hostnames: c.link.hostnames, task: r.taskId}, ctx.ip)
      return r
    }),

  create: protectedProcedure
    .input(
      z.object({
        codename: Codename,
        displayName: z.string().min(1).max(100),
        serverId: z.string().uuid(),
        clusterId: z.string().uuid(),
        components: z.array(z.object({key: z.string(), version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)})).min(1),
        /** Go ahead although the capacity checks say it doesn't fit. */
        ignoreCapacity: z.boolean().default(false),
      }),
    )
    .mutation(async ({ctx, input}) => {
      for (const c of input.components)
        if (!DEPLOYABLE.has(c.key))
          throw new TRPCError({code: 'BAD_REQUEST', message: `${c.key} can't be deployed from the dashboard yet`})
      const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.serverId))
      if (!server) throw new TRPCError({code: 'NOT_FOUND', message: 'Server not found'})
      const notReady = serverNotReady(server)
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      if (!isConnected(server.id)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${server.name}'s agent isn't connected`})
      const [cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, input.clusterId))
      if (!cluster) throw new TRPCError({code: 'NOT_FOUND', message: 'Cluster not found'})
      if (!(await registryCredentials()))
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Add a GHCR pull token in Settings → Deploy first'})
      const shared = await sharedEnv()
      const missing = ['DEV1_PWD', 'DEV2_PWD'].filter((k) => !shared[k])
      if (missing.length)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Set ${missing.join(' and ')} in Settings → Deploy first; the seeders need them`})
      const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
      if (!zone) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set a base DNS zone in Settings first'})
      const [exists] = await db.select().from(schema.clients).where(eq(schema.clients.codename, input.codename))
      if (exists) throw new TRPCError({code: 'CONFLICT', message: `${input.codename} already exists`})
      const tight = capacityProblem(await newClientChecks(server, cluster.id))
      if (tight && !input.ignoreCapacity) throw new TRPCError({code: 'PRECONDITION_FAILED', message: tight})

      const allComponents = await db.select().from(schema.components)
      const hostFor = (key: string) => {
        const c = allComponents.find((x) => x.key === key)
        return c ? `${c.defaultPrefix}.${input.codename}.${zone.domain}` : null
      }

      const deploymentId = await db.transaction(async (tx) => {
        const [client] = await tx
          .insert(schema.clients)
          .values({codename: input.codename, displayName: input.displayName})
          .returning({id: schema.clients.id})
        const [dep] = await tx
          .insert(schema.deployments)
          .values({
            clientId: client!.id,
            serverId: server.id,
            dbClusterId: cluster.id,
            databaseName: databaseNameFor(input.codename),
            status: 'provisioning',
          })
          .returning({id: schema.deployments.id})
        for (const c of input.components) {
          const comp = allComponents.find((x) => x.key === c.key)!
          await tx.insert(schema.deploymentComponents).values({deploymentId: dep!.id, componentId: comp.id, hostnames: [hostFor(c.key)!]})
        }
        return dep!.id
      })
      await initialSettings(deploymentId, input.codename, cluster, hostFor('admin'), ctx.user.label)

      const versions = Object.fromEntries(input.components.map((c) => [c.key, c.version]))
      const r = await startJob(
        {serverId: server.id, deploymentId, kind: 'provision', args: {}, requestedBy: ctx.user.label},
        (job) => provision(job, deploymentId, versions, ctx.user.label),
      )
      await audit(ctx.user, 'client.create', `deployment:${deploymentId}`, {codename: input.codename, server: server.name, cluster: cluster.name, versions}, ctx.ip)
      return {deploymentId, taskId: r.taskId}
    }),

  /** Runs provisioning again (after a failure part-way). Every step is safe to repeat. */
  reprovision: protectedProcedure
    .input(z.object({id: z.string().uuid(), versions: z.record(z.string(), z.string())}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      const notReady = serverNotReady(d.server)
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.id, kind: 'provision', args: {}, requestedBy: ctx.user.label},
        (job) => provision(job, input.id, input.versions, ctx.user.label),
      )
      await audit(ctx.user, 'deployment.reprovision', `deployment:${input.id}`, {versions: input.versions, task: r.taskId}, ctx.ip)
      return r
    }),

  deploy: protectedProcedure
    .input(z.object({id: z.string().uuid(), component: z.string(), version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)}))
    .mutation(({ctx, input}) => startDeploy(ctx, input.id, input.component, input.version)),

  /** A pinned client is left out of rollouts, so it stays on the versions it has until updated by hand. */
  setPinned: protectedProcedure.input(z.object({id: z.string().uuid(), pinned: z.boolean()})).mutation(async ({ctx, input}) => {
    await db.update(schema.deployments).set({pinned: input.pinned}).where(eq(schema.deployments.id, input.id))
    await audit(ctx.user, input.pinned ? 'deployment.pin' : 'deployment.unpin', `deployment:${input.id}`, {}, ctx.ip)
  }),

  /** The wave rollouts put this client in by default; choosing another wave in a rollout changes it too. */
  setRolloutWave: protectedProcedure.input(z.object({id: z.string().uuid(), wave: z.number().int().min(1).max(9)})).mutation(async ({ctx, input}) => {
    await db.update(schema.deployments).set({rolloutWave: input.wave}).where(eq(schema.deployments.id, input.id))
    await audit(ctx.user, 'deployment.rolloutWave', `deployment:${input.id}`, {wave: input.wave}, ctx.ip)
  }),

  /** Goes back to the version a component ran before its last update, without running database migrations. */
  rollback: protectedProcedure.input(z.object({id: z.string().uuid(), component: z.string()})).mutation(async ({ctx, input}) => {
    const d = await deploymentOrThrow(input.id)
    const c = d.components.find((x) => x.component.key === input.component)
    if (!c?.link.previousVersion || c.link.previousVersion === c.link.version)
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'There is no earlier version to go back to'})
    return startDeploy(ctx, input.id, input.component, c.link.previousVersion, true)
  }),

  action: protectedProcedure
    .input(z.object({id: z.string().uuid(), component: z.string(), action: z.enum(['restart', 'stop', 'start'])}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      if (d.components.find((c) => c.component.key === input.component)?.component.kind !== 'api')
        throw new TRPCError({code: 'BAD_REQUEST', message: 'Only containers can be restarted, stopped or started; a frontend is static files'})
      const r = await startJob(
        {
          serverId: d.server.id,
          deploymentId: input.id,
          kind: 'componentAction',
          args: {componentAction: {code: d.client.codename, component: input.component, action: input.action}},
          requestedBy: ctx.user.label,
        },
        (job) => componentAction(job, input.id, input.component, input.action),
      )
      await audit(ctx.user, `deployment.${input.action}`, `deployment:${input.id}`, {component: input.component, task: r.taskId}, ctx.ip)
      return r
    }),

  /** Whether the client's seeded reports match its backend's (read only; runs in its backend container). */
  reportSeeds: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => checkReportSeeds(await deploymentOrThrow(input.id))),

  /**
   * Runs the backend's `node server/rb/seeds/sync.js`: creates missing seeded reports, updates ones nobody edited.
   * `force`: seeded reports edited in the builder to overwrite with the seed first (their edits stay in their history).
   */
  syncReports: protectedProcedure
    .input(z.object({id: z.string().uuid(), force: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/)).max(500).optional()}))
    .mutation(async ({ctx, input}) => {
    const d = await deploymentOrThrow(input.id)
    const target = seedsTarget(d)
    if ('reason' in target) throw new TRPCError({code: 'PRECONDITION_FAILED', message: target.reason})
    const force = [...new Set(input.force ?? [])]
    const blocked = force.length ? overrideBlocked(d) : null
    if (blocked) throw new TRPCError({code: 'PRECONDITION_FAILED', message: blocked})
    const r = await startAgentTask({
      serverId: d.server.id,
      deploymentId: input.id,
      kind: 'reportSync',
      command: 'reportSeeds',
      args: {reportSeeds: {code: d.client.codename, component: target.component, apply: true, ...(force.length ? {force} : {})}},
      requestedBy: ctx.user.label,
    })
    await audit(ctx.user, 'deployment.syncReports', `deployment:${input.id}`, {task: r.taskId, ...(force.length ? {force} : {})}, ctx.ip)
    return r
    }),

  /** Deletes the deployment and its database for good. The codename must be typed to confirm. */
  /** The servers this deployment could move to, each with why it can't right now (null when it can). */
  moveTargets: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const d = await deploymentOrThrow(input.id)
    const servers = await db.select().from(schema.servers).orderBy(schema.servers.name)
    return Promise.all(
      servers
        .filter((s) => s.id !== d.server?.id)
        .map(async (s) => ({
          id: s.id,
          name: s.name,
          publicIp: s.publicIp,
          blocked: (await moveBlocker(input.id, s)) ?? (!isConnected(s.id) ? "The agent isn't connected" : null),
        })),
    )
  }),

  /** Moves the client's containers, files and DNS to another server. Its database stays on its cluster. */
  move: protectedProcedure
    .input(z.object({id: z.string().uuid(), serverId: z.string().uuid(), confirm: z.string()}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      if (input.confirm !== d.client.codename) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${d.client.codename} to confirm`})
      const [target] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.serverId))
      const blocked = await moveBlocker(input.id, target)
      if (blocked) throw new TRPCError({code: 'PRECONDITION_FAILED', message: blocked})
      if (!d.server || !isConnected(d.server.id)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: "The current server's agent isn't connected, so the files can't be copied"})
      if (await serverBusy(d.server.id)) throw new TRPCError({code: 'CONFLICT', message: `Another task is still running on ${d.server.name}`})
      const r = await startJob(
        {serverId: input.serverId, deploymentId: input.id, kind: 'move', args: {move: {code: d.client.codename, from: d.server.name, to: target!.name}} as never, requestedBy: ctx.user.label},
        (job) => moveDeployment(job, input.id, input.serverId, ctx.user.label),
      )
      await audit(ctx.user, 'deployment.move', `deployment:${input.id}`, {codename: d.client.codename, from: d.server.name, to: target!.name, task: r.taskId}, ctx.ip)
      return r
    }),

  /**
   * Where this client's database could move: every other cluster, and (for a client on a machine at its site) that
   * machine's own Postgres, each with why it can't right now (null when it can). Also its earlier moves, and for a client
   * on a local machine the cloud servers one of which is picked to dump and fill the cluster.
   */
  dbMoveTargets: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const d = await deploymentOrThrow(input.id)
    const clusters = await db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters).orderBy(schema.dbClusters.name)
    const online = d.server && isConnected(d.server.id) ? null : "The client's server isn't connected"
    const targets: {key: string; target: DbMoveTarget; name: string; current: boolean; blocked: string | null}[] = []
    for (const c of clusters) {
      const target = {kind: 'cluster', clusterId: c.id} as const
      const current = d.deployment.dbClusterId === c.id
      targets.push({key: c.id, target, name: c.name, current, blocked: current ? null : ((await dbMoveBlocker(input.id, target)) ?? online)})
    }
    if (d.server?.kind === 'local') {
      const target = {kind: 'local'} as const
      const current = !d.deployment.dbClusterId
      targets.push({key: 'local', target, name: `${d.server.name}'s own Postgres`, current, blocked: current ? null : ((await dbMoveBlocker(input.id, target)) ?? online)})
    }
    const moves = (await dbMovesOf(input.id)).map((m) => ({...m, fromName: placeName(m.from), toName: placeName(m.to)}))
    const helpers = moveNeedsHelper(d.server) ? await helperServers() : null
    return {targets, moves, helpers}
  }),

  /** Moves the client's database to another cluster, or between a cluster and its own machine's Postgres. */
  moveDatabase: protectedProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        target: z.discriminatedUnion('kind', [z.object({kind: z.literal('cluster'), clusterId: z.string().uuid()}), z.object({kind: z.literal('local')})]),
        confirm: z.string(),
        /** The cloud server that dumps and fills the cluster, for a client on a local machine. */
        helperId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      if (input.confirm !== d.client.codename) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${d.client.codename} to confirm`})
      const helperId = moveNeedsHelper(d.server) ? (input.helperId ?? null) : null
      if (moveNeedsHelper(d.server)) {
        if (!helperId) throw new TRPCError({code: 'BAD_REQUEST', message: 'Pick the cloud server that dumps and fills the cluster'})
        await pickedHelper(helperId, (message) => new TRPCError({code: 'PRECONDITION_FAILED', message}))
      }
      const blocked = await dbMoveBlocker(input.id, input.target)
      if (blocked) throw new TRPCError({code: 'PRECONDITION_FAILED', message: blocked})
      if (!d.server || !isConnected(d.server.id)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: "The client's server isn't connected"})
      const [cluster] = input.target.kind === 'cluster' ? await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, input.target.clusterId)) : []
      const to = cluster ? cluster.name : `${d.server.name}'s own Postgres`
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.id, kind: 'dbmove', args: {dbMove: {code: d.client.codename, to}} as never, requestedBy: ctx.user.label},
        (job) => moveDatabase(job, input.id, input.target, ctx.user.label, helperId),
      )
      await audit(ctx.user, 'deployment.move_database', `deployment:${input.id}`, {codename: d.client.codename, from: d.deployment.databaseName, to, task: r.taskId}, ctx.ip)
      return r
    }),

  /** The databases on a cluster this client's backend could be pointed at, each with why it can't be (null when it can). */
  dbSwitchOptions: protectedProcedure.input(z.object({id: z.string().uuid(), clusterId: z.string().uuid()})).query(async ({input}) => {
    await deploymentOrThrow(input.id)
    const blocked = await switchBlocker(input.id)
    try {
      return {blocked, databases: await switchCandidates(input.id, input.clusterId), error: null}
    } catch (e) {
      return {blocked, databases: [], error: `Couldn't read the cluster: ${(e as Error).message}`}
    }
  }),

  /** Points the client's backend at a database already on a cluster (nothing is copied; the old one is left as it was). */
  switchDatabase: protectedProcedure
    .input(z.object({id: z.string().uuid(), clusterId: z.string().uuid(), database: z.string().min(1).max(63), confirm: z.string()}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      if (input.confirm !== d.client.codename) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${d.client.codename} to confirm`})
      const blocked = await switchBlocker(input.id)
      if (blocked) throw new TRPCError({code: 'PRECONDITION_FAILED', message: blocked})
      const target = (await switchCandidates(input.id, input.clusterId)).find((x) => x.name === input.database)
      if (!target) throw new TRPCError({code: 'NOT_FOUND', message: `There's no database named ${input.database} on that cluster`})
      if (target.blocked) throw new TRPCError({code: 'PRECONDITION_FAILED', message: target.blocked})
      const [cluster] = await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.id, input.clusterId))
      const to = `${input.database} on ${cluster!.name}`
      const r = await startJob(
        {serverId: d.server!.id, deploymentId: input.id, kind: 'dbmove', args: {dbMove: {code: d.client.codename, to, switch: true}} as never, requestedBy: ctx.user.label},
        (job) => switchDatabase(job, input.id, input.clusterId, input.database, ctx.user.label),
      )
      await audit(ctx.user, 'deployment.switch_database', `deployment:${input.id}`, {codename: d.client.codename, from: d.deployment.databaseName, to, task: r.taskId}, ctx.ip)
      return r
    }),

  remove: protectedProcedure
    .input(z.object({id: z.string().uuid(), confirm: z.string()}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      if (input.confirm !== d.client.codename)
        throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${d.client.codename} to confirm`})
      if (d.deployment.databaseName && !(await backupTarget()))
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Deleting backs up the database first. Set up the backup bucket in Settings → Deploy → Backups.',
        })
      const r = await startJob(
        {
          serverId: d.server.id,
          deploymentId: input.id,
          kind: 'removeDeployment',
          args: {removeDeployment: {code: d.client.codename, deleteFiles: true}},
          requestedBy: ctx.user.label,
        },
        (job) => removeDeployment(job, input.id, ctx.user.label),
      )
      await audit(ctx.user, 'client.remove', `deployment:${input.id}`, {codename: d.client.codename, database: d.deployment.databaseName, task: r.taskId}, ctx.ip)
      return r
    }),

  tasks: protectedProcedure.input(z.object({id: z.string().uuid()})).query(({input}) => {
    const t = schema.serverTasks
    return db
      .select({id: t.id, kind: t.kind, args: t.args, status: t.status, error: t.error, requestedBy: t.requestedBy, createdAt: t.createdAt, finishedAt: t.finishedAt})
      .from(t)
      .where(eq(t.deploymentId, input.id))
      .orderBy(desc(t.createdAt))
      .limit(30)
  }),

  /**
   * This deployment's own values plus the shared ones it inherits, and the region settings (time zone, locale,
   * currency) set nowhere, with the value the backend uses then (source 'default'). Secrets are masked.
   */
  settings: protectedProcedure.input(z.object({id: z.string().uuid()})).query(async ({input}) => {
    const own = await db.select().from(schema.deploymentSettings).where(eq(schema.deploymentSettings.deploymentId, input.id))
    const shared = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'env'))
    const rows = [
      ...own.map((r) => ({key: r.key, source: 'deployment' as const, secret: r.secret, managed: MANAGED_KEYS.has(r.key), valueEnc: r.valueEnc, updatedAt: r.updatedAt, updatedBy: r.updatedBy})),
      ...shared
        .filter((s) => !MANAGED_KEYS.has(s.key) && !own.some((o) => o.key === s.key))
        .map((r) => ({key: r.key, source: 'shared' as const, secret: r.secret, managed: false, valueEnc: r.valueEnc, updatedAt: r.updatedAt, updatedBy: r.updatedBy})),
    ]
    const defaults = Object.entries(REGION_DEFAULTS)
      .filter(([k]) => !rows.some((r) => r.key === k))
      .map(([key, value]) => ({key, source: 'default' as const, secret: false, managed: false, value, updatedAt: null, updatedBy: null}))
    return [...rows.map(({valueEnc, ...r}) => ({...r, value: r.secret ? null : decryptSecret(valueEnc)})), ...defaults].sort((a, b) =>
      a.key.localeCompare(b.key),
    )
  }),

  revealSetting: protectedProcedure
    .input(z.object({id: z.string().uuid(), key: z.string()}))
    .mutation(async ({ctx, input}) => {
      const [row] = await db
        .select()
        .from(schema.deploymentSettings)
        .where(and(eq(schema.deploymentSettings.deploymentId, input.id), eq(schema.deploymentSettings.key, input.key)))
      if (!row) throw new TRPCError({code: 'NOT_FOUND', message: 'Shared values are revealed on the Settings page'})
      await audit(ctx.user, 'deployment.setting_reveal', `deployment:${input.id}`, {key: input.key}, ctx.ip)
      return {value: decryptSecret(row.valueEnc)}
    }),

  /** Sets a value for this deployment only (overriding a shared one). Applies at the next deploy or restart. */
  setSetting: protectedProcedure
    .input(z.object({id: z.string().uuid(), key: z.string().regex(ENV_KEY), value: z.string().max(10_000), secret: z.boolean()}))
    .mutation(async ({ctx, input}) => {
      if (MANAGED_KEYS.has(input.key))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${input.key} is managed by the dashboard`})
      const problem = regionValueProblem(input.key, input.value)
      if (problem) throw new TRPCError({code: 'BAD_REQUEST', message: problem})
      await setDeploymentSetting(input.id, input.key, input.value, input.secret, ctx.user.label)
      await audit(ctx.user, 'deployment.setting_set', `deployment:${input.id}`, {key: input.key, secret: input.secret}, ctx.ip)
    }),

  removeSetting: protectedProcedure
    .input(z.object({id: z.string().uuid(), key: z.string()}))
    .mutation(async ({ctx, input}) => {
      if (MANAGED_KEYS.has(input.key))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${input.key} is managed by the dashboard`})
      await db
        .delete(schema.deploymentSettings)
        .where(and(eq(schema.deploymentSettings.deploymentId, input.id), eq(schema.deploymentSettings.key, input.key)))
      await audit(ctx.user, 'deployment.setting_remove', `deployment:${input.id}`, {key: input.key}, ctx.ip)
    }),
})

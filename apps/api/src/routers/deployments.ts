import type {CommandArgs} from '@deployer/shared'
import {vecAppId} from '../apps.ts'
import {z} from 'zod'
import {defaultWave} from '../deploy/helpers.ts'
import {and, desc, eq, inArray, ne} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {Codename, type DeployedContainer} from '@deployer/shared'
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
import {APP_AGENT_SINCE, appDatabaseName, initialAppSettings, localDatabasePlace, provisionApp} from '../deploy/appDeploy.ts'
import {LABEL, appLabels, hostDomain, hostnameProblems} from '../deploy/hostnames.ts'

/** The domain an app's hostnames go under on this server (see hostDomain), as a request error when there's none. */
const appDomain = (server: {kind: string}, baseDomain: string) =>
  hostDomain(server, baseDomain).catch((e: Error) => {
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: e.message})
  })

/** Refuses hostnames that don't fit (see hostnameProblems). */
async function assertHostnamesFit(...args: Parameters<typeof hostnameProblems>) {
  const problems = await hostnameProblems(...args)
  if (problems.length) throw new TRPCError({code: 'CONFLICT', message: problems.join('; ')})
}
import {compareVersions} from '../agent/release.ts'

/** VEC's components the dashboard can deploy (each also needs an image). Other apps' components all can. */
const DEPLOYABLE = new Set(['backend', 'admin', 'inventory-assistant'])
const deployable = (c: {key: string; image: string | null; appId: string}, vecId: string) =>
  !!c.image && (c.appId !== vecId || DEPLOYABLE.has(c.key))

type Ctx = {user: {id: string; email: string; label: string}; ip: string}

async function deploymentOrThrow(id: string) {
  try {
    return await loadDeployment(id)
  } catch (e) {
    throw new TRPCError({code: 'NOT_FOUND', message: (e as Error).message})
  }
}

/**
 * Live containers for one deployment, from its server's last inventory: the client's containers of this deployment's
 * components (a client can have several apps' deployments on one server).
 */
function containersFor(inventory: typeof schema.servers.$inferSelect.inventory, code: string, components?: string[]): DeployedContainer[] {
  return inventory?.deployments?.filter((c) => c.code === code && (!components || components.includes(c.component))) ?? []
}

async function startDeploy(ctx: Ctx, deploymentId: string, component: string, version: string, rollback = false) {
  const d = await deploymentOrThrow(deploymentId)
  const notReady = serverNotReady(d.server, d.deployment.appId !== (await vecAppId()))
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
    const vecId = await vecAppId()
    const apps = await db.select().from(schema.apps).orderBy(schema.apps.sort, schema.apps.name)
    const clients = await db
      .select({codename: schema.clients.codename, displayName: schema.clients.displayName, appId: schema.deployments.appId})
      .from(schema.clients)
      .leftJoin(schema.deployments, eq(schema.deployments.clientId, schema.clients.id))
      .orderBy(schema.clients.displayName)
    return {
      apps: apps.map((a) => ({id: a.id, key: a.key, name: a.name, vec: a.id === vecId})),
      /** Existing clients, with the apps each already has (another app can be added to one). */
      clients: Object.values(
        clients.reduce<Record<string, {codename: string; displayName: string; apps: string[]}>>((acc, c) => {
          const e = (acc[c.codename] ??= {codename: c.codename, displayName: c.displayName, apps: []})
          if (c.appId) e.apps.push(c.appId)
          return acc
        }, {}),
      ),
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
        /** The same for another app than VEC (no Meilisearch needed). */
        appNotReady: serverNotReady(s, true),
        appNotReadyShort: serverReadiness(s, true)?.short ?? null,
      })),
      clusters,
      components: components.map((c) => ({
        key: c.key,
        name: c.name,
        kind: c.kind,
        appId: c.appId,
        defaultPrefix: c.defaultPrefix,
        required: c.required,
        needsDatabase: c.needsDatabase,
        deployable: deployable(c, vecId),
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
        appKey: schema.apps.key,
        appName: schema.apps.name,
      })
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .innerJoin(schema.apps, eq(schema.apps.id, schema.deployments.appId))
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
    return rows.map(({inventory, ...r}) => {
      const own = comps.filter((c) => c.deploymentId === r.id)
      return {...r, vec: r.appKey === schema.VEC_APP_KEY, components: own, containers: containersFor(inventory, r.codename, own.map((c) => c.key))}
    })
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

  /** A client's deployment of one app (VEC unless `app` says another), with the client's other apps for switching. */
  get: protectedProcedure.input(z.object({codename: z.string(), app: z.string().optional()})).query(async ({input}) => {
    const rows = await db
      .select({id: schema.deployments.id, appKey: schema.apps.key, appName: schema.apps.name, sort: schema.apps.sort})
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .innerJoin(schema.apps, eq(schema.apps.id, schema.deployments.appId))
      .where(eq(schema.clients.codename, input.codename))
      .orderBy(schema.apps.sort, schema.apps.name)
    // Without an app: VEC, or the client's only app when it has no VEC deployment.
    const row = input.app ? rows.find((r) => r.appKey === input.app) : (rows.find((r) => r.appKey === schema.VEC_APP_KEY) ?? rows[0])
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    const d = await deploymentOrThrow(row.id)
    const vecId = await vecAppId()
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
      app: {key: row.appKey, name: row.appName, vec: row.appKey === schema.VEC_APP_KEY},
      /** The client's deployments of each app, for switching between them. */
      apps: rows.map((r) => ({key: r.appKey, name: r.appName})),
      client: d.client,
      server: {
        id: d.server.id,
        name: d.server.name,
        publicIp: d.server.publicIp,
        kind: d.server.kind,
        online: isConnected(d.server.id),
        notReady: serverNotReady(d.server, d.deployment.appId !== vecId),
      },
      /** The database is the machine's own Postgres (a client in containers on a local server): local backups. */
      localDatabase: d.server.kind === 'local' && !d.deployment.dbClusterId && !!d.deployment.databaseName,
      components: d.components.map((c) => ({
        key: c.component.key,
        name: c.component.name,
        kind: c.component.kind,
        required: c.component.required,
        deployable: deployable(c.component, vecId),
        version: c.link.version,
        previousVersion: c.link.previousVersion,
        deployedAt: c.link.deployedAt,
        hostnames: c.link.hostnames,
      })),
      containers: containersFor(d.server.inventory, d.client.codename, d.components.map((c) => c.component.key)),
      /** Components of the same app the dashboard could add to this deployment. */
      addable: (await db.select().from(schema.components).where(eq(schema.components.appId, d.deployment.appId)).orderBy(schema.components.sort))
        .filter((c) => deployable(c, vecId) && !d.components.some((x) => x.component.id === c.id))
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
      const d = await deploymentOrThrow(input.id)
      const [candidate] = await db.select().from(schema.components).where(eq(schema.components.key, input.component))
      if (!candidate || candidate.appId !== d.deployment.appId || !deployable(candidate, await vecAppId()))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${input.component} can't be deployed to this client from the dashboard`})
      const notReady = serverNotReady(d.server, d.deployment.appId !== (await vecAppId()))
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      const existing = d.components.find((c) => c.component.key === input.component)
      if (existing?.link.version)
        throw new TRPCError({code: 'CONFLICT', message: `${existing.component.name} is already deployed; deploy a new version instead`})
      if (!existing) {
        const [comp] = await db.select().from(schema.components).where(eq(schema.components.key, input.component))
        if (!comp?.image) throw new TRPCError({code: 'BAD_REQUEST', message: `${input.component} has no image`})
        const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
        if (!zone) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set a base DNS zone in Settings first'})
        const vec = d.deployment.appId === (await vecAppId())
        let hostnames: string[] = []
        if (comp.kind !== 'worker' && vec) hostnames = [`${comp.defaultPrefix}.${d.client.codename}.${zone.domain}`]
        else if (comp.kind !== 'worker') {
          const main = d.deployment.mainName ?? d.client.codename
          const taken = d.components.some((c) => c.link.hostnames.length > 0)
          const label = appLabels(main, [comp], taken).get(comp.id)!
          hostnames = [`${label}.${await appDomain(d.server, zone.domain)}`]
          await assertHostnamesFit(hostnames, {zone, server: d.server, exceptDeploymentId: input.id})
        }
        await db.insert(schema.deploymentComponents).values({deploymentId: input.id, componentId: comp.id, hostnames})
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
      if (c.component.required || c.component.kind !== 'spa')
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
      const vecComponents = await db.select().from(schema.components).where(eq(schema.components.appId, await vecAppId()))
      for (const c of input.components)
        if (!vecComponents.some((x) => x.key === c.key && DEPLOYABLE.has(x.key)))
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
            appId: await vecAppId(),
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

  /**
   * The hostnames a new app deployment would get from a main name, and what's wrong with them (nothing: they fit).
   * For the deploy form, as the name is typed.
   */
  checkName: protectedProcedure
    .input(
      z.object({
        appId: z.string().uuid(),
        mainName: z.string().max(63),
        serverId: z.string().uuid().nullable(),
        components: z.array(z.string()).max(50),
      }),
    )
    .query(async ({input}) => {
      const mainName = input.mainName.toLowerCase().trim()
      const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
      if (!zone) return {hosts: [], problems: ['Set a base DNS zone in Settings → Providers first']}
      const [server] = input.serverId ? await db.select().from(schema.servers).where(eq(schema.servers.id, input.serverId)) : []
      const place = server ?? {kind: 'droplet'}
      const comps = (await db.select().from(schema.components).where(eq(schema.components.appId, input.appId)))
        .filter((c) => input.components.includes(c.key))
        .sort((a, b) => input.components.indexOf(a.key) - input.components.indexOf(b.key))
      if (!LABEL.test(mainName)) return {hosts: [], problems: ['Letters, digits and dashes, up to 63, starting and ending with a letter or digit']}
      let domain: string
      try {
        domain = await hostDomain(place, zone.domain)
      } catch (e) {
        return {hosts: [], problems: [(e as Error).message]}
      }
      const labels = appLabels(mainName, comps)
      const hosts = comps.flatMap((c) => (labels.get(c.id) ? [{key: c.key, name: c.name, hostname: `${labels.get(c.id)}.${domain}`}] : []))
      return {hosts, problems: await hostnameProblems(hosts.map((h) => h.hostname), {zone, server: place})}
    }),

  /**
   * Deploys another app (not VEC) for a client, new or existing: on a cloud server with its database on a cluster, or
   * on a local server with its database on the machine's own Postgres. Hostnames come from the main name (see
   * deploy/hostnames.ts) and must fit.
   */
  createApp: protectedProcedure
    .input(
      z.object({
        appId: z.string().uuid(),
        codename: Codename,
        /** Its hostnames' main name (shop → shop.fellaguy.in, shop-api.fellaguy.in). Default: the codename. */
        mainName: z.string().regex(LABEL).optional(),
        /** Needed for a new client; an existing one keeps its name. */
        displayName: z.string().min(1).max(100).optional(),
        serverId: z.string().uuid(),
        /** For a component that needs the database on a cloud server. */
        clusterId: z.string().uuid().nullable(),
        components: z.array(z.object({key: z.string(), version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)})).min(1),
        /** Its first settings (the containers' environment), saved before the first deploy. Kept as secrets. */
        settings: z.array(z.object({key: z.string().regex(ENV_KEY), value: z.string().max(10_000)})).max(100).default([]),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const managed = input.settings.find((s) => MANAGED_KEYS.has(s.key) || /^DB2_/.test(s.key) || s.key === 'DATABASE_URL')
      if (managed) throw new TRPCError({code: 'BAD_REQUEST', message: `${managed.key} is set by the dashboard`})
      const vecId = await vecAppId()
      if (input.appId === vecId) throw new TRPCError({code: 'BAD_REQUEST', message: 'New VEC clients are created with the VEC form'})
      const [app] = await db.select().from(schema.apps).where(eq(schema.apps.id, input.appId))
      if (!app) throw new TRPCError({code: 'NOT_FOUND', message: 'App not found'})
      const appComponents = await db.select().from(schema.components).where(eq(schema.components.appId, app.id))
      const chosen = input.components.map((c) => {
        const comp = appComponents.find((x) => x.key === c.key)
        if (!comp || !deployable(comp, vecId)) throw new TRPCError({code: 'BAD_REQUEST', message: `${c.key} isn't a deployable component of ${app.name}`})
        return {comp, version: c.version}
      })
      for (const req of appComponents.filter((c) => c.required))
        if (!chosen.some((c) => c.comp.id === req.id)) throw new TRPCError({code: 'BAD_REQUEST', message: `${req.name} is required`})
      const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, input.serverId))
      if (!server) throw new TRPCError({code: 'NOT_FOUND', message: 'Server not found'})
      const notReady = serverNotReady(server, true)
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      if (!isConnected(server.id)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${server.name}'s agent isn't connected`})
      if (compareVersions(server.agentVersion ?? '0', APP_AGENT_SINCE) < 0)
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${app.name} needs agent ${APP_AGENT_SINCE} or later on ${server.name}. Update it first.`})
      if (!(await registryCredentials())) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Add a GHCR pull token in Settings → Deploy first'})
      const [zone] = await db.select().from(schema.dnsZones).where(eq(schema.dnsZones.role, 'base'))
      if (!zone) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set a base DNS zone in Settings first'})

      const needsDb = chosen.some((c) => c.comp.needsDatabase)
      let place: {host: string; port: number; ssl: boolean} | null = null
      let clusterId: string | null = null
      if (needsDb) {
        if (server.kind === 'local') {
          const pg = server.inventory?.setup?.find((c) => c.step === 'postgres-local')
          const linuxDb = (server.inventory?.databases ?? []).some((x) => x.onMachine && !x.windows)
          if (pg?.state !== 'done' && !linuxDb)
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: `${app.name} keeps its database on the machine, and ${server.name} has no Postgres yet: run "Postgres for apps" in its setup (server page) first.`,
            })
          place = localDatabasePlace(server)
        }
        else {
          if (!input.clusterId) throw new TRPCError({code: 'BAD_REQUEST', message: `${app.name} needs a database: choose a cluster`})
          const [cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, input.clusterId))
          if (!cluster) throw new TRPCError({code: 'NOT_FOUND', message: 'Cluster not found'})
          place = {host: cluster.host, port: cluster.port, ssl: true}
          clusterId = cluster.id
        }
      }

      const [client] = await db.select().from(schema.clients).where(eq(schema.clients.codename, input.codename))
      if (client) {
        const [same] = await db
          .select({id: schema.deployments.id})
          .from(schema.deployments)
          .where(and(eq(schema.deployments.clientId, client.id), eq(schema.deployments.appId, app.id)))
        if (same) throw new TRPCError({code: 'CONFLICT', message: `${input.codename} already has ${app.name}`})
      } else if (!input.displayName) throw new TRPCError({code: 'BAD_REQUEST', message: 'A new client needs a display name'})

      const databaseName = needsDb ? appDatabaseName(app.key, input.codename) : null
      const mainName = input.mainName ?? input.codename
      const domain = await appDomain(server, zone.domain)
      const labels = appLabels(mainName, chosen.map((c) => c.comp))
      const hosts = new Map(chosen.map((c) => [c.comp.id, labels.get(c.comp.id) ? [`${labels.get(c.comp.id)}.${domain}`] : []]))
      await assertHostnamesFit([...hosts.values()].flat(), {zone, server})
      const deploymentId = await db.transaction(async (tx) => {
        const clientId =
          client?.id ??
          (await tx.insert(schema.clients).values({codename: input.codename, displayName: input.displayName!}).returning({id: schema.clients.id}))[0]!.id
        const [dep] = await tx
          .insert(schema.deployments)
          .values({clientId, appId: app.id, serverId: server.id, dbClusterId: clusterId, databaseName, mainName, status: 'provisioning'})
          .returning({id: schema.deployments.id})
        for (const c of chosen)
          await tx.insert(schema.deploymentComponents).values({
            deploymentId: dep!.id,
            componentId: c.comp.id,
            hostnames: hosts.get(c.comp.id)!,
          })
        return dep!.id
      })
      if (place && databaseName) await initialAppSettings(deploymentId, databaseName, place, ctx.user.label)
      for (const s of input.settings) await setDeploymentSetting(deploymentId, s.key, s.value, true, ctx.user.label)

      const versions = Object.fromEntries(chosen.map((c) => [c.comp.key, c.version]))
      const r = await startJob(
        {serverId: server.id, deploymentId, kind: 'provision', args: {}, requestedBy: ctx.user.label},
        (job) => provisionApp(job, deploymentId, versions, ctx.user.label),
      )
      await audit(ctx.user, 'app.deploy', `deployment:${deploymentId}`, {app: app.key, codename: input.codename, server: server.name, versions}, ctx.ip)
      return {deploymentId, taskId: r.taskId, app: app.key}
    }),

  /** Runs provisioning again (after a failure part-way). Every step is safe to repeat. */
  reprovision: protectedProcedure
    .input(z.object({id: z.string().uuid(), versions: z.record(z.string(), z.string())}))
    .mutation(async ({ctx, input}) => {
      const d = await deploymentOrThrow(input.id)
      const notReady = serverNotReady(d.server, d.deployment.appId !== (await vecAppId()))
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      const r = await startJob(
        {serverId: d.server.id, deploymentId: input.id, kind: 'provision', args: {}, requestedBy: ctx.user.label},
        async (job) =>
          d.deployment.appId === (await vecAppId())
            ? provision(job, input.id, input.versions, ctx.user.label)
            : provisionApp(job, input.id, input.versions, ctx.user.label),
      )
      await audit(ctx.user, 'deployment.reprovision', `deployment:${input.id}`, {versions: input.versions, task: r.taskId}, ctx.ip)
      return r
    }),

  deploy: protectedProcedure
    .input(z.object({id: z.string().uuid(), component: z.string(), version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)}))
    .mutation(({ctx, input}) => startDeploy(ctx, input.id, input.component, input.version)),

  /**
   * Updates several components in one task, one after another in the deployment's order (the backend first: the
   * frontends point at it). The first failure stops the task; the components after it stay as they were.
   */
  deployMany: protectedProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        components: z.array(z.object({component: z.string(), version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)})).min(1).max(20),
      }),
    )
    .mutation(async ({ctx, input}) => {
      if (input.components.length === 1) return startDeploy(ctx, input.id, input.components[0]!.component, input.components[0]!.version)
      const d = await deploymentOrThrow(input.id)
      const notReady = serverNotReady(d.server, d.deployment.appId !== (await vecAppId()))
      if (notReady) throw new TRPCError({code: 'PRECONDITION_FAILED', message: notReady})
      const wanted = new Map(input.components.map((c) => [c.component, c.version]))
      if (wanted.size !== input.components.length) throw new TRPCError({code: 'BAD_REQUEST', message: 'A component is listed twice'})
      for (const key of wanted.keys()) {
        const c = d.components.find((x) => x.component.key === key)
        if (!c) throw new TRPCError({code: 'BAD_REQUEST', message: `${key} isn't part of this deployment`})
        if (!c.component.image) throw new TRPCError({code: 'BAD_REQUEST', message: `${c.component.name} can't be deployed from the dashboard`})
      }
      const steps = d.components.filter((c) => wanted.has(c.component.key)).map((c) => ({component: c.component.key, version: wanted.get(c.component.key)!}))
      const label = steps.map((s) => `${s.component} ${s.version}`).join(', ')
      const r = await startJob(
        {
          serverId: d.server.id,
          deploymentId: input.id,
          kind: 'deploy',
          // `many` lets a failed task be retried as a whole; component carries the label the task lists show.
          args: {deploy: {code: d.client.codename, component: label, version: '', many: steps}} as unknown as CommandArgs,
          requestedBy: ctx.user.label,
        },
        async (job) => {
          for (const s of steps) await deployComponent(job, input.id, s.component, s.version, ctx.user.label)
        },
      )
      await audit(ctx.user, 'deployment.deploy', `deployment:${input.id}`, {components: steps, task: r.taskId}, ctx.ip)
      return r
    }),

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
      if (!['api', 'service', 'worker'].includes(d.components.find((c) => c.component.key === input.component)?.component.kind ?? ''))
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
      if (d.deployment.appId === (await vecAppId())) {
        const others = await db
          .select({id: schema.deployments.id})
          .from(schema.deployments)
          .where(and(eq(schema.deployments.clientId, d.client.id), ne(schema.deployments.id, input.id)))
        if (others.length)
          throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${d.client.codename} also has other apps deployed; remove those first (switch to them at the top of the page)`})
      }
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
    // Another app's deployment gets only its own values: VEC's shared settings and defaults aren't passed to it.
    const [dep] = await db.select({appId: schema.deployments.appId}).from(schema.deployments).where(eq(schema.deployments.id, input.id))
    const isVec = dep?.appId === (await vecAppId())
    const shared = isVec ? await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'env')) : []
    const rows = [
      ...own.map((r) => ({key: r.key, source: 'deployment' as const, secret: r.secret, managed: MANAGED_KEYS.has(r.key), valueEnc: r.valueEnc, updatedAt: r.updatedAt, updatedBy: r.updatedBy})),
      ...shared
        .filter((s) => !MANAGED_KEYS.has(s.key) && !own.some((o) => o.key === s.key))
        .map((r) => ({key: r.key, source: 'shared' as const, secret: r.secret, managed: false, valueEnc: r.valueEnc, updatedAt: r.updatedAt, updatedBy: r.updatedBy})),
    ]
    const defaults = Object.entries(isVec ? REGION_DEFAULTS : {})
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

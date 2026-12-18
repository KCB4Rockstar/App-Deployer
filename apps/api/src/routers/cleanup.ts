// The cleanup report: what's still on each server and database cluster, and whether anything still depends on it,
// so the old pm2 servers can be emptied and deleted with confidence. Only reads: nothing here removes anything, and
// old Docker images are only pointed out for a person to check.
import {randomUUID} from 'node:crypto'
import {Resolver} from 'node:dns/promises'
import {and, eq, inArray} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {z} from 'zod'
import {DockerImage} from '@deployer/shared'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {connect} from './clusters.ts'
import {discoverClients} from './dns.ts'
import {portOf} from '../discovery.ts'
import {startAgentTask} from '../agent/tasks.ts'
import {audit} from '../audit.ts'

export const IMAGES_AGENT_SINCE = '0.8.0'

type Pm2Verdict = 'live' | 'migrated' | 'old_copy' | 'no_site' | 'system'
type ImageVerdict = 'in_use' | 'rollback' | 'unused' | 'dangling'
type DbVerdict = 'deployment' | 'staging' | 'pm2_live' | 'pm2_old' | 'unknown'

/** Resolves hostnames outside the base zone (custom domains) to see whether they still point at a server. */
async function resolveAll(names: string[]) {
  const r = new Resolver({timeout: 3000, tries: 1})
  const out = new Map<string, string[]>()
  await Promise.all(
    [...new Set(names)].map(async (n) => {
      try {
        out.set(n, await r.resolve4(n))
      } catch {
        out.set(n, [])
      }
    }),
  )
  return out
}

async function serverImages(serverId: string, agentVersion: string | null, dockerAvailable: boolean) {
  if (!dockerAvailable) return null
  if (compareVersions(agentVersion ?? '0', IMAGES_AGENT_SINCE) < 0)
    return {error: `Listing images needs agent ${IMAGES_AGENT_SINCE} or later (this one is on ${agentVersion ?? 'an unknown version'}).`, items: []}
  if (!isConnected(serverId)) return {error: "The agent isn't connected.", items: []}
  const r = await runCommand(serverId, randomUUID(), 'listImages', {}, 30_000)
  if (!r.ok || !r.data?.images) return {error: r.error ?? 'No answer from the agent.', items: []}
  return {error: null, items: z.array(DockerImage).parse(JSON.parse(r.data.images))}
}

/** The report, for every server (the Cleanup page) or one (a cleanup's plan, without images or databases). */
async function buildReport(opts: {serverId?: string; full: boolean}) {
    const [discovery, allServers, clusters, deployments, migrations] = await Promise.all([
      discoverClients(false),
      db
        .select({id: schema.servers.id, name: schema.servers.name, publicIp: schema.servers.publicIp, agentVersion: schema.servers.agentVersion, inventory: schema.servers.inventory})
        .from(schema.servers)
        .orderBy(schema.servers.name),
      db.select({id: schema.dbClusters.id, name: schema.dbClusters.name}).from(schema.dbClusters).orderBy(schema.dbClusters.name),
      db
        .select({clusterId: schema.deployments.dbClusterId, database: schema.deployments.databaseName, codename: schema.clients.codename})
        .from(schema.deployments)
        .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId)),
      db
        .select({
          sourceServerId: schema.migrations.sourceServerId,
          pm2Name: schema.migrations.pm2Name,
          stage: schema.migrations.stage,
          stagingDatabase: schema.migrations.stagingDatabase,
          clusterId: schema.deployments.dbClusterId,
          codename: schema.clients.codename,
        })
        .from(schema.migrations)
        .innerJoin(schema.deployments, eq(schema.deployments.id, schema.migrations.deploymentId))
        .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId)),
    ])
    const servers = opts.serverId ? allServers.filter((x) => x.id === opts.serverId) : allServers
    const rows = (discovery.result?.clients ?? []).flatMap((c) => c.hostnames.map((h) => ({...h, codename: c.codename})))
    const knownHosts = new Set(rows.map((r) => r.hostname.toLowerCase()))
    // Hostnames in nginx that the base zone doesn't cover (custom domains): resolved to see where they point now.
    const otherNames = servers.flatMap((s) =>
      (s.inventory?.nginx ?? []).flatMap((x) => x.serverNames.map((n) => n.toLowerCase())).filter((n) => n.includes('.') && n !== 'localhost' && !knownHosts.has(n)),
    )
    const resolved = await resolveAll(otherNames)

    const serverReports = await Promise.all(
      servers.map(async (s) => {
        const inv = s.inventory
        const pointsHere = (host: string) => {
          const h = host.toLowerCase()
          const row = rows.find((r) => r.hostname.toLowerCase() === h && r.serverId === s.id)
          if (row) return row.live
          return !!s.publicIp && (resolved.get(h) ?? []).includes(s.publicIp)
        }
        // nginx sites: which of their names still get traffic here.
        const sites = (inv?.nginx ?? []).map((x) => {
          const names = x.serverNames.filter((n) => n !== '_' && n !== 'localhost')
          const live = names.filter(pointsHere)
          return {file: x.file, serverNames: names, liveNames: live, port: portOf(x.proxyPass), root: x.root}
        })
        const livePorts = new Set(sites.filter((x) => x.liveNames.length && x.port).map((x) => x.port!))
        const pm2 = (inv?.pm2 ?? []).map((p) => {
          const mine = rows.filter((r) => r.serverId === s.id && r.pm2?.name === p.name)
          const migration = migrations.find((m) => m.sourceServerId === s.id && m.pm2Name === p.name) ?? null
          const client = mine[0]?.codename ?? migration?.codename ?? null
          const liveHosts = mine.filter((r) => r.live).map((r) => r.hostname)
          // A custom domain whose nginx site proxies to this app's port, still pointing here.
          const customLive = p.port !== null && livePorts.has(p.port) && !liveHosts.length
          let verdict: Pm2Verdict
          if (p.name.startsWith('pm2-')) verdict = 'system'
          else if (liveHosts.length || customLive) verdict = 'live'
          else if (migration?.stage === 'live') verdict = 'migrated'
          else if (mine.length) verdict = 'old_copy'
          else verdict = 'no_site'
          return {
            name: p.name,
            status: p.status,
            memoryBytes: p.memoryBytes,
            port: p.port,
            cwd: p.cwd,
            client,
            verdict,
            liveHostnames: customLive ? sites.filter((x) => x.port === p.port).flatMap((x) => x.liveNames) : liveHosts,
            migrationStage: migration?.stage ?? null,
          }
        })
        const images = opts.full ? await serverImages(s.id, s.agentVersion, !!inv?.docker.available) : null
        const liveContainers = new Set((inv?.deployments ?? []).filter((d) => d.live).map((d) => d.container))
        const imageItems = (images?.items ?? []).map((i) => {
          let verdict: ImageVerdict
          if (i.containers.some((c) => c.state === 'running' || liveContainers.has(c.name))) verdict = 'in_use'
          else if (i.containers.length) verdict = 'rollback'
          else if (!i.tags.length) verdict = 'dangling'
          else verdict = 'unused'
          return {...i, verdict}
        })
        const legacy = pm2.some((p) => p.verdict !== 'system') || sites.length > 0
        return {
          id: s.id,
          name: s.name,
          publicIp: s.publicIp,
          agentVersion: s.agentVersion,
          hasInventory: !!inv,
          legacy,
          pm2,
          sites,
          /** Clients (or hostnames with no client) that still get traffic here: what has to move before the server can go. */
          stillLive: [
            ...new Set(
              sites.flatMap((x) =>
                x.liveNames.map(
                  (n) =>
                    rows.find((r) => r.hostname.toLowerCase() === n.toLowerCase())?.codename ??
                    pm2.find((p) => p.port !== null && p.port === x.port && p.client)?.client ??
                    n,
                ),
              ),
            ),
          ].sort(),
          images: images ? {error: images.error, items: imageItems, unusedBytes: imageItems.filter((i) => i.verdict === 'unused' || i.verdict === 'dangling').reduce((a, i) => a + i.sizeBytes, 0)} : null,
        }
      }),
    )

    // Databases on each cluster and what uses them.
    const clientsByCode = new Map((discovery.result?.clients ?? []).map((c) => [c.codename, c]))
    const databaseReports = await Promise.all(
      (opts.full ? clusters : []).map(async (c) => {
        let client
        try {
          client = await connect(c.id)
          const r = await client.query<{name: string; size: string}>(
            `select datname as name, pg_database_size(datname)::bigint as size from pg_database
             where not datistemplate and datname not in ('postgres', '_dodb', 'defaultdb') order by datname`,
          )
          return {
            id: c.id,
            name: c.name,
            error: null,
            databases: r.rows.map((d) => {
              const dep = deployments.find((x) => x.clusterId === c.id && x.database === d.name)
              const staging = migrations.find((m) => m.clusterId === c.id && m.stagingDatabase === d.name)
              // Old databases are usually named after the client, often with "db" on the end (athdb).
              const code = [d.name, d.name.replace(/_?db$/i, '')].map((n) => n.toLowerCase().replace(/_/g, '-')).find((n) => clientsByCode.has(n))
              const found = code ? clientsByCode.get(code) : undefined
              let verdict: DbVerdict
              let client: string | null = null
              if (dep) [verdict, client] = ['deployment', dep.codename]
              else if (staging) [verdict, client] = ['staging', staging.codename]
              else if (found) [verdict, client] = [found.hostnames.some((h) => h.live && !h.managed) ? 'pm2_live' : 'pm2_old', code!]
              else verdict = 'unknown'
              return {name: d.name, sizeBytes: Number(d.size), verdict, client, migrationStage: staging?.stage ?? null}
            }),
          }
        } catch (e) {
          return {id: c.id, name: c.name, error: (e as Error).message, databases: []}
        } finally {
          await client?.end().catch(() => {})
        }
      }),
    )

    return {generatedAt: new Date().toISOString(), imagesSince: IMAGES_AGENT_SINCE, servers: serverReports, clusters: databaseReports}
}

/** Agents from 0.20.0 can clean up a server (serverCleanup). */
export const SERVER_CLEANUP_SINCE = '0.20.0'

const isSearch = (p: {name: string; port: number | null}) => /^meil/i.test(p.name) || p.port === 7700
const isServe = (p: {script?: string | null}) => /[\\/]pm2[\\/]lib[\\/]API[\\/]Serve\.js$/.test(p.script ?? '')

/**
 * What a cleanup of one server would remove, and what stops it. It runs only when nothing there is live: no client's
 * hostname still gets traffic, no migration from it is short of its switch-over, and no client's pm2 app runs (a
 * client on a local server is reached through its tunnel, not DNS, so a running app is what shows it's live).
 */
async function cleanupPlan(serverId: string) {
  const [server] = await db
    .select({id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind, agentVersion: schema.servers.agentVersion, inventory: schema.servers.inventory})
    .from(schema.servers)
    .where(eq(schema.servers.id, serverId))
  if (!server) throw new TRPCError({code: 'NOT_FOUND', message: 'Server not found'})
  const report = (await buildReport({serverId, full: false})).servers[0]!
  const inv = server.inventory
  const ms = await db
    .select({pm2Name: schema.migrations.pm2Name, stage: schema.migrations.stage, codename: schema.clients.codename, liveHostnames: schema.migrations.liveHostnames})
    .from(schema.migrations)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.migrations.deploymentId))
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(eq(schema.migrations.sourceServerId, serverId))

  const blockers: string[] = []
  if (!inv) blockers.push("The agent hasn't reported this server yet.")
  if (compareVersions(server.agentVersion ?? '0', SERVER_CLEANUP_SINCE) < 0)
    blockers.push(`Cleanup needs agent ${SERVER_CLEANUP_SINCE} or later (this one is on ${server.agentVersion ?? 'an unknown version'}). Update it on the server's page.`)
  else if (!isConnected(serverId)) blockers.push("The agent isn't connected.")
  if (report.stillLive.length) blockers.push(`Still live here: ${report.stillLive.join(', ')}. Move these first.`)
  for (const m of ms.filter((x) => x.stage !== 'live'))
    blockers.push(`${m.codename}'s migration hasn't switched over yet (it's at ${m.stage}). Finish or dismiss it first.`)

  const apps = (inv?.pm2 ?? [])
    .filter((p) => !p.name.startsWith('pm2-'))
    .map((p) => {
      const r = report.pm2.find((x) => x.name === p.name)
      const m = ms.find((x) => x.pm2Name === p.name)
      const kind: 'app' | 'search' | 'serve' = isSearch(p) ? 'search' : isServe(p) ? 'serve' : 'app'
      return {
        name: p.name,
        windows: p.windows ?? false,
        kind,
        status: p.status,
        port: p.port,
        cwd: p.cwd,
        client: r?.client ?? m?.codename ?? null,
        migrated: m?.stage === 'live',
      }
    })
  const running = apps.filter((a) => a.kind === 'app' && (a.status === 'online' || a.status === 'launching'))
  if (running.length)
    blockers.push(
      `Still running on pm2: ${running.map((a) => a.name + (a.client ? ` (${a.client})` : '')).join(', ')}. A client's old app is stopped at its switch-over; one still running may be serving people.`,
    )

  // nginx sites, one row per file: suggested when they belong to an app being removed.
  const migHosts = new Set(ms.flatMap((m) => Object.values(m.liveHostnames).flat()).map((h) => h.toLowerCase()))
  const codes = new Set(apps.map((a) => a.client).filter((c): c is string => !!c))
  const byFile = new Map<string, {file: string; names: string[]; ports: number[]; roots: string[]; live: string[]}>()
  for (const x of report.sites) {
    if (x.file.split('/').pop() === 'default') continue
    const f = byFile.get(x.file) ?? {file: x.file, names: [], ports: [], roots: [], live: []}
    f.names.push(...x.serverNames.filter((n) => !f.names.includes(n)))
    if (x.port && !f.ports.includes(x.port)) f.ports.push(x.port)
    if (x.root && !f.roots.includes(x.root)) f.roots.push(x.root)
    f.live.push(...x.liveNames)
    byFile.set(x.file, f)
  }
  const sites = [...byFile.values()].map((f) => {
    const ownPort = f.ports.find((p) => apps.some((a) => a.port === p))
    const ownName = f.names.find((n) => migHosts.has(n.toLowerCase()) || n.toLowerCase().split('.').some((part) => codes.has(part)))
    const ownRoot = f.roots.find((r) => apps.some((a) => a.cwd && (r + '/').startsWith(a.cwd + '/')))
    const reason = ownPort
      ? `proxies to port ${ownPort}, an app being removed`
      : ownName
        ? `${ownName} belongs to a client moved off this server`
        : ownRoot
          ? `serves files from an app being removed`
          : null
    return {file: f.file, names: f.names, ports: f.ports, roots: f.roots, live: f.live.length > 0, suggested: !!reason && !f.live.length, reason}
  })
  return {server: {id: server.id, name: server.name, kind: server.kind}, blockers, apps, sites, agentSince: SERVER_CLEANUP_SINCE}
}

export const cleanupRouter = router({
  report: protectedProcedure.query(() => buildReport({full: true})),

  /** What a cleanup of the server would do, and what stops it. */
  plan: protectedProcedure.input(z.object({serverId: z.string().uuid()})).query(({input}) => cleanupPlan(input.serverId)),

  /**
   * Cleans up a server whose clients all run in containers: the given pm2 apps (folders archived, then deleted) and
   * nginx sites. A dry run first; the real run needs the server's name typed, and ends switching back for its clients.
   */
  run: protectedProcedure
    .input(
      z.object({
        serverId: z.string().uuid(),
        dryRun: z.boolean(),
        apps: z.array(z.object({name: z.string(), windows: z.boolean()})),
        sites: z.array(z.string()),
        confirm: z.string().optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const plan = await cleanupPlan(input.serverId)
      if (plan.blockers.length) throw new TRPCError({code: 'PRECONDITION_FAILED', message: plan.blockers.join(' ')})
      const apps = input.apps.map((a) => {
        const p = plan.apps.find((x) => x.name === a.name && x.windows === a.windows)
        if (!p) throw new TRPCError({code: 'BAD_REQUEST', message: `${a.name} isn't in this server's pm2 list`})
        return {name: p.name, windows: p.windows, keepFiles: p.kind !== 'app'}
      })
      for (const f of input.sites) {
        const s = plan.sites.find((x) => x.file === f)
        if (!s) throw new TRPCError({code: 'BAD_REQUEST', message: `${f} isn't one of this server's nginx sites`})
        if (s.live) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${f} still gets traffic`})
      }
      if (!apps.length && !input.sites.length) throw new TRPCError({code: 'BAD_REQUEST', message: 'Nothing picked to clean up'})
      if (!input.dryRun && input.confirm !== plan.server.name) throw new TRPCError({code: 'BAD_REQUEST', message: `Type ${plan.server.name} to confirm`})

      // Once the old app is gone there's nothing to switch back to.
      const removedApps = apps.filter((a) => !a.keepFiles).map((a) => a.name)
      if (!input.dryRun && removedApps.length)
        await db
          .update(schema.migrations)
          .set({sourceCleanedAt: new Date()})
          .where(and(eq(schema.migrations.sourceServerId, input.serverId), inArray(schema.migrations.pm2Name, removedApps)))

      const args = {serverCleanup: {dryRun: input.dryRun, apps, sites: input.sites}}
      const {taskId} = await startAgentTask({serverId: input.serverId, kind: 'cleanup', command: 'serverCleanup', args, requestedBy: ctx.user.label})
      if (!input.dryRun) await audit(ctx.user, 'server.cleanup', `server:${input.serverId}`, {task: taskId, ...args.serverCleanup}, ctx.ip)
      return {taskId}
    }),
})


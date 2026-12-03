// The cleanup report: what's still on each server and database cluster, and whether anything still depends on it,
// so the old pm2 servers can be emptied and deleted with confidence. Only reads: nothing here removes anything, and
// old Docker images are only pointed out for a person to check.
import {randomUUID} from 'node:crypto'
import {Resolver} from 'node:dns/promises'
import {eq} from 'drizzle-orm'
import {z} from 'zod'
import {DockerImage} from '@vec/shared'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {connect} from './clusters.ts'
import {discoverClients} from './dns.ts'
import {portOf} from '../discovery.ts'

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

export const cleanupRouter = router({
  report: protectedProcedure.query(async () => {
    const [discovery, servers, clusters, deployments, migrations] = await Promise.all([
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
        const images = await serverImages(s.id, s.agentVersion, !!inv?.docker.available)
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
      clusters.map(async (c) => {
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
  }),
})

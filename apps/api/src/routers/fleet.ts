// The Overview's cards: each server (status, clients, what needs doing, memory and disk use now) and each database
// cluster (databases, size against its storage, connections against its limit).
import {eq, inArray} from 'drizzle-orm'
import {pendingSetup} from './servers.ts'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {agentRelease, compareVersions} from '../agent/release.ts'
import {clusterNow, clusterStorage} from '../deploy/metrics.ts'

type Todo = {label: string; tone: 'bad' | 'warn' | 'neutral'; to: string}

export const fleetRouter = router({
  get: protectedProcedure.query(async () => {
    const latest = (await agentRelease())?.version ?? null
    const [servers, deployments, firing, clusters] = await Promise.all([
      db.select().from(schema.servers).orderBy(schema.servers.name),
      db.select({serverId: schema.deployments.serverId, clientId: schema.deployments.clientId, status: schema.deployments.status}).from(schema.deployments),
      db.select().from(schema.alerts).where(eq(schema.alerts.status, 'firing')),
      db.select({id: schema.dbClusters.id, name: schema.dbClusters.name, host: schema.dbClusters.host, externalId: schema.dbClusters.externalId}).from(schema.dbClusters).orderBy(schema.dbClusters.name),
    ])
    const storage = await clusterStorage()
    const dbCounts = clusters.length
      ? await db.select({clusterId: schema.deployments.dbClusterId}).from(schema.deployments).where(inArray(schema.deployments.dbClusterId, clusters.map((c) => c.id)))
      : []

    return {
      servers: await Promise.all(
        servers.map(async (s) => {
          const onDashboard = new Set(deployments.filter((d) => d.serverId === s.id && d.status !== 'legacy').map((d) => d.clientId)).size
          const todo: Todo[] = []
          const page = `/servers/${s.id}`
          if (s.agentStatus === 'never_connected') todo.push({label: 'Install the agent', tone: 'warn', to: page})
          else if (s.agentStatus === 'offline') todo.push({label: 'Agent offline', tone: 'bad', to: page})
          for (const a of firing.filter((a) => a.link === page && a.kind !== 'server_offline')) todo.push({label: a.title.replace(`${s.name}: `, ''), tone: 'bad', to: '/alerts'})
          // The same steps the server's page asks for (not the ones that don't apply to its kind).
          const missing = pendingSetup(s.inventory, s.kind === 'local' ? 'local' : 'droplet') ?? []
          if (missing.length) todo.push({label: `Set up ${missing.join(', ')}`, tone: 'warn', to: page})
          if (s.agentVersion && latest && compareVersions(latest, s.agentVersion) > 0) todo.push({label: `Agent update to ${latest}`, tone: 'neutral', to: page})
          const disk = s.heartbeat?.disks.find((d) => d.mount === '/') ?? s.heartbeat?.disks[0] ?? null
          return {
            id: s.id,
            name: s.name,
            status: s.agentStatus,
            publicIp: s.publicIp,
            kind: s.kind,
            location: s.location,
            wsl: !!s.facts?.wsl,
            os: s.facts?.os ?? null,
            lastSeenAt: s.lastSeenAt,
            clients: onDashboard,
            todo,
            now: {
              memUsedBytes: s.heartbeat?.memUsedBytes ?? null,
              memTotalBytes: s.facts?.memTotalBytes ?? null,
              diskUsedBytes: disk?.usedBytes ?? null,
              diskTotalBytes: disk?.totalBytes ?? null,
            },
          }
        }),
      ),
      clusters: await Promise.all(
        clusters.map(async (c) => {
          const now = await clusterNow(c.id)
          return {
            id: c.id,
            name: c.name,
            host: c.host,
            /** Clients the dashboard runs with a database here (the cluster may hold others, e.g. ones still on pm2). */
            clients: dbCounts.filter((d) => d.clusterId === c.id).length,
            now: 'error' in now ? null : now,
            error: 'error' in now ? now.error : null,
            storageBytes: storage.get(c.id) ?? null,
          }
        }),
      ),
    }
  }),
})

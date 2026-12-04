// The Overview's cards: each server (status, clients, what needs doing, memory and disk use now) and each database
// cluster (databases, size against its storage, connections against its limit).
import {eq, inArray} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {agentRelease, compareVersions} from '../agent/release.ts'
import {discoverClients} from './dns.ts'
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
    // The same client list as the Clients page: a client counts on the servers its DNS points at.
    const discovered = (await discoverClients(false).catch(() => null))?.result?.clients ?? []
    const dbCounts = clusters.length
      ? await db.select({clusterId: schema.deployments.dbClusterId}).from(schema.deployments).where(inArray(schema.deployments.dbClusterId, clusters.map((c) => c.id)))
      : []

    return {
      servers: await Promise.all(
        servers.map(async (s) => {
          const live = new Set(discovered.filter((c) => c.serverIds.includes(s.id)).map((c) => c.codename))
          const onDashboard = new Set(deployments.filter((d) => d.serverId === s.id && d.status !== 'legacy').map((d) => d.clientId)).size
          const pm2Server = (s.inventory?.pm2.length ?? 0) > 0
          const todo: Todo[] = []
          const page = `/servers/${s.id}`
          if (s.agentStatus === 'never_connected') todo.push({label: 'Install the agent', tone: 'warn', to: page})
          else if (s.agentStatus === 'offline') todo.push({label: 'Agent offline', tone: 'bad', to: page})
          for (const a of firing.filter((a) => a.link === page && a.kind !== 'server_offline')) todo.push({label: a.title.replace(`${s.name}: `, ''), tone: 'bad', to: '/alerts'})
          const missing = s.inventory?.setup?.filter((c) => c.state === 'missing').map((c) => c.step) ?? []
          // Old pm2 servers aren't meant to get Docker and Caddy; only servers the dashboard deploys to are set up.
          if (missing.length && !pm2Server) todo.push({label: `Set up ${missing.join(', ')}`, tone: 'warn', to: page})
          if (s.agentVersion && latest && compareVersions(latest, s.agentVersion) > 0) todo.push({label: `Agent update to ${latest}`, tone: 'neutral', to: page})
          const pm2Down = s.inventory?.pm2.filter((p) => p.status !== 'online').length ?? 0
          if (pm2Down) todo.push({label: `${pm2Down} pm2 process${pm2Down === 1 ? '' : 'es'} not online`, tone: 'warn', to: page})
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
            clients: Math.max(live.size, onDashboard),
            onPm2: Math.max(0, live.size - onDashboard),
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

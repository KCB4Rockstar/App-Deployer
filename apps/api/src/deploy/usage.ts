// What each deployment takes (memory, disk, database), and whether a server has room for one more. Memory and disk
// come from the agent's inventory (agents from 0.17.0 measure containers and folders), database sizes from the agent
// (the server's own Postgres).
import {eq, inArray} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {sharedEnv} from './settings.ts'

type Server = typeof schema.servers.$inferSelect

/** Agent version from which containers' memory and clients' folder sizes are reported. */
export const USAGE_AGENT_SINCE = '0.17.0'

// ---- per client

export type ClientUsage = {
  /** Memory of its running containers or its pm2 app; null when the agent doesn't report it. */
  memoryBytes: number | null
  /** Its own files on the server (not the shared app image or code). */
  diskBytes: number | null
  databaseBytes: number | null
  /** Why a figure is missing, when it is. */
  note: string | null
}

const sum = (ns: (number | undefined | null)[]) => {
  const xs = ns.filter((n): n is number => typeof n === 'number')
  return xs.length ? xs.reduce((a, b) => a + b, 0) : null
}

/** A local server's own database, from the agent's list (sized hourly). */
function localDatabaseSize(server: Server, name: string) {
  return server.inventory?.databases?.find((d) => d.database === name && d.onMachine)?.sizeBytes ?? null
}

function databaseSize(server: Server, name: string | null) {
  return name ? localDatabaseSize(server, name) : null
}

function containerUsage(server: Server, code: string) {
  const inv = server.inventory
  const running = (inv?.deployments ?? []).filter((c) => c.code === code && c.state === 'running')
  return {
    memoryBytes: running.length ? sum(running.map((c) => c.memoryBytes)) : 0,
    diskBytes: inv?.usage ? (inv.usage.clients[code] ?? 0) : null,
    reported: !!inv?.usage,
  }
}

/** What one of the dashboard's clients takes on its server. */
export async function deploymentUsage(deploymentId: string): Promise<ClientUsage & {server: string}> {
  const [row] = await db
    .select({d: schema.deployments, client: schema.clients, server: schema.servers})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .innerJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
    .where(eq(schema.deployments.id, deploymentId))
  if (!row) return {memoryBytes: null, diskBytes: null, databaseBytes: null, note: 'No server', server: ''}
  const c = containerUsage(row.server, row.client.codename)
  return {
    server: row.server.name,
    memoryBytes: c.reported ? c.memoryBytes : null,
    diskBytes: c.diskBytes,
    databaseBytes: databaseSize(row.server, row.d.databaseName),
    note: c.reported ? null : `Memory and disk show once ${row.server.name}'s agent is on ${USAGE_AGENT_SINCE} or later.`,
  }
}

export type ServerClientRow = ClientUsage & {
  /** The client's codename, when it's one the dashboard knows (its page link). */
  codename: string | null
  displayName: string
  /** containers: run by the dashboard; pm2: an app pm2 runs here. */
  kind: 'containers' | 'pm2'
  pm2Name: string | null
  windows: boolean
  status: string
  /** Its database is the server's own Postgres. */
  localDatabase: boolean
}

/** Every client on a server, the dashboard's and pm2's, with what each takes. */
export async function serverClients(server: Server): Promise<ServerClientRow[]> {
  const inv = server.inventory
  const deps = await db
    .select({d: schema.deployments, client: schema.clients})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(eq(schema.deployments.serverId, server.id))
  const rows: ServerClientRow[] = []
  // Deployments still on review/staging are reached through their pm2 app below; staging's containers count here.
  for (const {d, client} of deps) {
    const c = containerUsage(server, client.codename)
    rows.push({
      codename: client.codename,
      displayName: client.displayName,
      kind: 'containers',
      pm2Name: null,
      windows: false,
      status: d.status,
      localDatabase: !!d.databaseName,
      memoryBytes: c.reported ? c.memoryBytes : null,
      diskBytes: c.diskBytes,
      databaseBytes: databaseSize(server, d.databaseName),
      note: null,
    })
  }

  return rows
}

// ---- capacity

export type CapacityCheck = {key: string; label: string; state: 'ok' | 'warn' | 'bad' | 'unknown'; detail: string}

const GB = 1024 ** 3
const MB = 1024 ** 2
const fmt = (n: number) => (n >= GB ? `${(n / GB).toFixed(1)} GB` : `${Math.round(n / MB)} MB`)

/** The memory a backend container typically takes, from those running anywhere (median), or 450 MB. */
export async function typicalBackendMemory() {
  const servers = await db.select({inventory: schema.servers.inventory}).from(schema.servers)
  const xs = servers
    .flatMap((s) => s.inventory?.deployments ?? [])
    .filter((c) => c.component === 'backend' && c.live && typeof c.memoryBytes === 'number')
    .map((c) => c.memoryBytes!)
    .sort((a, b) => a - b)
  return xs.length ? xs[Math.floor(xs.length / 2)]! : 450 * MB
}

/**
 * Whether a server (its own Postgres included) has room for what a new deployment needs. `bad` means it doesn't fit; `warn` means it fits but leaves little room.
 */
export async function capacityChecks(
  server: Server,
  need: {memoryBytes: number; diskBytes: number; databaseBytes: number; connections: number; what: string},
): Promise<CapacityCheck[]> {
  const checks: CapacityCheck[] = []
  const total = server.facts?.memTotalBytes
  const used = server.heartbeat?.memUsedBytes
  if (!total || used === undefined) checks.push({key: 'memory', label: 'Memory', state: 'unknown', detail: `${server.name} hasn't reported its memory yet.`})
  else {
    const after = used + need.memoryBytes
    const share = after / total
    checks.push({
      key: 'memory',
      label: 'Memory',
      state: share > 0.95 ? 'bad' : share > 0.85 ? 'warn' : 'ok',
      detail: `${fmt(used)} of ${fmt(total)} in use; ${need.what} needs about ${fmt(need.memoryBytes)}, which makes ${Math.round(share * 100)}%.${share > 0.95 ? ' It would run out of memory and lean on swap, slowing every client here.' : ''}`,
    })
  }

  // Docker, the client's files and (on the server's own Postgres) its database all live on /.
  const root = server.heartbeat?.disks.find((d) => d.mount === '/')
  const onDisk = need.diskBytes + need.databaseBytes
  if (!root) checks.push({key: 'disk', label: 'Disk', state: 'unknown', detail: `${server.name} hasn't reported its disk yet.`})
  else {
    const free = root.totalBytes - root.usedBytes
    const freeAfter = free - onDisk
    const share = (root.usedBytes + onDisk) / root.totalBytes
    checks.push({
      key: 'disk',
      label: 'Disk',
      state: freeAfter < 2 * GB ? 'bad' : freeAfter < 5 * GB || share > 0.85 ? 'warn' : 'ok',
      detail: `${fmt(free)} free of ${fmt(root.totalBytes)} on /; ${need.what} needs about ${fmt(onDisk)}${need.databaseBytes ? ' (its database included, on this machine)' : ''}, leaving ${fmt(Math.max(0, freeAfter))}.`,
    })
    if (server.facts?.wsl)
      checks.push({
        key: 'disk-windows',
        label: 'Disk (Windows)',
        state: 'unknown',
        detail: "A database on Windows' own Postgres is on its C: drive, which isn't checked here. Check its free space on the machine.",
      })
  }

  return checks
}

/** The checks that say it doesn't fit, as one message, for refusing a request. */
export function capacityProblem(checks: CapacityCheck[]) {
  const bad = checks.filter((c) => c.state === 'bad')
  return bad.length ? `Not enough room: ${bad.map((c) => `${c.label.toLowerCase()} (${c.detail})`).join('; ')}` : null
}

/** The backend's pool size: SEQUELIZE_MAX_CONNECTIONS in the shared settings, else the backend's default of 3. */
async function poolSize() {
  return Number((await sharedEnv()).SEQUELIZE_MAX_CONNECTIONS) || 3
}

/** The image is pulled once per server; later clients share its layers. */
const imageBytes = (server: Server) =>
  (server.inventory?.deployments ?? []).some((c) => c.component === 'backend') ? 300 * MB : 1.5 * GB

/** What a new client on a server needs. */
export async function newClientChecks(server: Server) {
  return capacityChecks(server, {
    memoryBytes: await typicalBackendMemory(),
    diskBytes: imageBytes(server) + 50 * MB,
    databaseBytes: 100 * MB,
    connections: await poolSize(),
    what: 'a new deployment',
  })
}


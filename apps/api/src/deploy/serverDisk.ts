// A server's disks, read through its agent (readDiskUsage, agents from 0.41.0): how full each filesystem is, what
// Docker's images, containers, volumes and build cache take, and on request a scan of one filesystem that finds its
// biggest folders and files. A scan can take minutes (longer than a proxied request may stay open), so it runs in the
// background and its last answer is kept here, per server, until the dashboard restarts. Also the images no
// container uses (listImages), which "Remove unused images" (pruneImages, agents from 0.42.0) removes as a task.
import {randomUUID} from 'node:crypto'
import {and, desc, eq} from 'drizzle-orm'
import {z} from 'zod'
import {DiskFilesystem, DiskScan, DockerDiskRow, DockerImage} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'

export const DISK_AGENT_SINCE = '0.41.0'
export const PRUNE_AGENT_SINCE = '0.42.0'

type Server = typeof schema.servers.$inferSelect

export function diskBlocker(server: Server) {
  if (!isConnected(server.id)) return `${server.name}'s agent isn't connected.`
  if (compareVersions(server.agentVersion ?? '0', DISK_AGENT_SINCE) < 0)
    return `Reading disk usage needs agent ${DISK_AGENT_SINCE} or later on ${server.name}. Update it above when it's safe to.`
  return null
}

type ScanState = {path: string; startedAt: string; running: boolean; error: string | null; scan: DiskScan | null}
const scans = new Map<string, ScanState>()

function parseData(data: Record<string, string> | undefined) {
  return {
    filesystems: z.array(DiskFilesystem).parse(JSON.parse(data?.filesystems ?? '[]')),
    docker: data?.docker ? z.array(DockerDiskRow).parse(JSON.parse(data.docker) ?? []) : null,
    dockerError: data?.dockerError ?? null,
  }
}

/** Images no container uses, running or stopped: what "Remove unused images" takes away. */
async function unusedImages(serverId: string) {
  const r = await runCommand(serverId, randomUUID(), 'listImages', {}, 60_000)
  if (!r.ok || !r.data?.images) throw new Error(r.error ?? 'The agent gave no answer')
  return z
    .array(DockerImage)
    .parse(JSON.parse(r.data.images))
    .filter((i) => !i.containers.length)
    .map((i) => ({id: i.id, tags: i.tags, sizeBytes: i.sizeBytes, created: i.created}))
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
}

/** The last "Remove unused images" on the server: its task, with the end of its output. */
async function lastPrune(serverId: string) {
  const t = schema.serverTasks
  const [row] = await db
    .select({id: t.id, status: t.status, output: t.output, error: t.error, createdAt: t.createdAt, finishedAt: t.finishedAt})
    .from(t)
    .where(and(eq(t.serverId, serverId), eq(t.kind, 'pruneImages')))
    .orderBy(desc(t.createdAt))
    .limit(1)
  if (!row) return null
  const reclaimed = /Total reclaimed space:\s*(\S+)/.exec(row.output)?.[1] ?? null
  const removed = (row.output.match(/^untagged:/gim) ?? []).length
  return {id: row.id, status: row.status, error: row.error, createdAt: row.createdAt, finishedAt: row.finishedAt, reclaimed, removed}
}

/** The filesystems and Docker's figures, read now (quick), with the unused images and the server's last scan. */
export async function readServerDisk(server: Server) {
  const [r, unused, prune] = await Promise.all([
    runCommand(server.id, randomUUID(), 'readDiskUsage', {readDiskUsage: {}}, 90_000),
    unusedImages(server.id).then(
      (images) => ({images, error: null}),
      (e: Error) => ({images: null, error: e.message}),
    ),
    lastPrune(server.id),
  ])
  if (!r.ok || !r.data?.filesystems) throw new Error(r.error ?? 'The agent gave no answer')
  const canPrune = compareVersions(server.agentVersion ?? '0', PRUNE_AGENT_SINCE) >= 0
  return {...parseData(r.data), scan: scans.get(server.id) ?? null, unused, prune, canPrune, pruneSince: PRUNE_AGENT_SINCE}
}

/** Starts scanning one filesystem in the background. Its answer shows in readServerDisk once it's done. */
export function startDiskScan(server: Server, path: string) {
  const cur = scans.get(server.id)
  if (cur?.running) throw new Error(`Already scanning ${cur.path}.`)
  const state: ScanState = {path, startedAt: new Date().toISOString(), running: true, error: null, scan: null}
  scans.set(server.id, state)
  // The agent stops itself at 4 minutes and answers with what it read.
  runCommand(server.id, randomUUID(), 'readDiskUsage', {readDiskUsage: {path}}, 6 * 60_000)
    .then((r) => {
      if (!r.ok || !r.data?.scan) throw new Error(r.error ?? 'The agent gave no answer')
      state.scan = DiskScan.parse(JSON.parse(r.data.scan))
    })
    .catch((e: Error) => {
      state.error = e.message
    })
    .finally(() => {
      state.running = false
    })
  return state
}

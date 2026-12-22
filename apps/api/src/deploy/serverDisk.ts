// A server's disks, read through its agent (readDiskUsage, agents from 0.41.0): how full each filesystem is, what
// Docker's images, containers, volumes and build cache take, and on request a scan of one filesystem that finds its
// biggest folders and files. A scan can take minutes (longer than a proxied request may stay open), so it runs in the
// background and its last answer is kept here, per server, until the dashboard restarts.
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {DiskFilesystem, DiskScan, DockerDiskRow} from '@deployer/shared'
import {schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'

export const DISK_AGENT_SINCE = '0.41.0'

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

/** The filesystems and Docker's figures, read now (quick), with the server's last scan. */
export async function readServerDisk(server: Server) {
  const r = await runCommand(server.id, randomUUID(), 'readDiskUsage', {readDiskUsage: {}}, 90_000)
  if (!r.ok || !r.data?.filesystems) throw new Error(r.error ?? 'The agent gave no answer')
  return {...parseData(r.data), scan: scans.get(server.id) ?? null}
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

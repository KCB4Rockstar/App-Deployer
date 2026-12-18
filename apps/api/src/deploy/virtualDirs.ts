// Virtual directories: URL paths of a deployment's web addresses served straight from folders on the server
// (fellaguy.in/IW3-usermaps/ from /srv/fileSharing/IW3-usermaps), by the server's own Caddy, ahead of the app. Set on
// the deployment's page; applying them changes one Caddy route and never touches the app's container, so no image
// rebuild or redeploy. Folders are only under /srv, /var/www, /mnt or /media, which Caddy sees read-only (the agent
// checks again on the server, symlinks followed: apps/agent/virtualdirs*.go).
import {and, eq} from 'drizzle-orm'
import {ApplyVirtualDirs} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {type Job} from './jobs.ts'

export const VIRTUAL_DIRS_AGENT_SINCE = '0.37.0'

export const VirtualDirs = ApplyVirtualDirs.shape.dirs
export type VirtualDir = ApplyVirtualDirs['dirs'][number]

/** What's wrong with a list of virtual directories, beyond each one's form (null: nothing). */
export function virtualDirsProblem(dirs: VirtualDir[]): string | null {
  const seen = new Set<string>()
  for (const d of dirs) {
    const key = d.path.toLowerCase()
    if (seen.has(key)) return `${d.path} is listed twice`
    seen.add(key)
    if (d.path.includes('..') || d.folder.includes('..') || d.folder.includes('//')) return `${d.path}: no .. or // in paths`
  }
  return null
}

/** Sets a component's virtual directories on its server, then keeps them as applied. */
export async function applyVirtualDirs(
  job: Job,
  opts: {serverId: string; deploymentId: string; componentId: string; code: string; component: string; hostnames: string[]; dirs: VirtualDir[]},
) {
  await job.agentOn(
    opts.serverId,
    'applyVirtualDirs',
    {applyVirtualDirs: {code: opts.code, component: opts.component, hostnames: opts.hostnames, dirs: opts.dirs}},
    10 * 60_000,
  )
  await db
    .update(schema.deploymentComponents)
    .set({virtualDirs: opts.dirs})
    .where(and(eq(schema.deploymentComponents.deploymentId, opts.deploymentId), eq(schema.deploymentComponents.componentId, opts.componentId)))
}

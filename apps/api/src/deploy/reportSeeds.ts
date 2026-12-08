// The report builder's seeded reports in a client's database. The backend's seeder only runs on a client's first
// deploy, so a release that adds or changes seeded reports needs `node server/rb/seeds/sync.js` run in the client's
// backend. The agent's reportSeeds command checks (read only) or runs that sync inside the live backend container.
import {randomUUID} from 'node:crypto'
import {isConnected, runCommand} from '../agent/hub.ts'
import {compareVersions} from '../agent/release.ts'
import type {loadDeployment} from './deployments.ts'
import type {Job} from './jobs.ts'

export const REPORT_SEEDS_AGENT_SINCE = '0.22.0'

/**
 * What the sync would do to each seeded report: create it (missing), update it (outdated), or nothing (current; edited:
 * its content was changed in the builder; user-owned: someone took it over). A client is synced when none is missing
 * or outdated.
 */
export type SeedStatus = 'missing' | 'outdated' | 'current' | 'edited' | 'user-owned' | 'error'
export type SeedReport = {key: string; name: string | null; status: SeedStatus; error?: string}
export type ReportSeedsCheck =
  | {state: 'unavailable'; reason: string}
  | {state: 'unsupported'}
  | {state: 'failed'; error: string}
  | {state: 'checked'; synced: boolean; reports: SeedReport[]; counts: Record<SeedStatus, number>; checkedAt: string}

type Deployment = Awaited<ReturnType<typeof loadDeployment>>

/** The backend component that runs the sync, or why it can't run there now. */
export function seedsTarget(d: Deployment, opts: {justDeployed?: boolean} = {}): {component: string} | {reason: string} {
  const api = d.components.find((c) => c.component.kind === 'api')
  if (!api?.link.version && !opts.justDeployed) return {reason: "The backend isn't deployed yet."}
  if (compareVersions(d.server.agentVersion ?? '0', REPORT_SEEDS_AGENT_SINCE) < 0)
    return {reason: `Needs agent ${REPORT_SEEDS_AGENT_SINCE} or later on ${d.server.name} (it's on ${d.server.agentVersion ?? 'an unknown version'}). Update it on the server's page.`}
  if (!isConnected(d.server.id)) return {reason: `${d.server.name}'s agent isn't connected.`}
  if (!api) return {reason: 'This client has no backend.'}
  // Just after a deploy the last inventory still shows the old container; the new one is live and healthy.
  if (opts.justDeployed) return {component: api.component.key}
  const live = d.server.inventory?.deployments?.find((c) => c.code === d.client.codename && c.component === api.component.key && c.live)
  if (live && live.state !== 'running') return {reason: `The backend container is ${live.state}; start it first.`}
  return {component: api.component.key}
}

export async function checkReportSeeds(d: Deployment, opts: {justDeployed?: boolean} = {}): Promise<ReportSeedsCheck> {
  const target = seedsTarget(d, opts)
  if ('reason' in target) return {state: 'unavailable', reason: target.reason}
  const r = await runCommand(d.server.id, randomUUID(), 'reportSeeds', {reportSeeds: {code: d.client.codename, component: target.component, apply: false}}, 3 * 60_000)
  if (!r.ok) return {state: 'failed', error: r.error ?? 'The check failed'}
  let parsed: {reports?: SeedReport[]; unsupported?: boolean; error?: string}
  try {
    parsed = JSON.parse(r.data?.result ?? '')
  } catch {
    return {state: 'failed', error: "The agent's answer wasn't readable"}
  }
  if (parsed.unsupported) return {state: 'unsupported'}
  if (parsed.error || !Array.isArray(parsed.reports)) return {state: 'failed', error: parsed.error ?? 'No reports came back'}
  const counts: Record<SeedStatus, number> = {missing: 0, outdated: 0, current: 0, edited: 0, 'user-owned': 0, error: 0}
  for (const x of parsed.reports) counts[x.status] = (counts[x.status] ?? 0) + 1
  // Needing attention first, then by name.
  const rank: Record<SeedStatus, number> = {error: 0, missing: 1, outdated: 2, edited: 3, 'user-owned': 4, current: 5}
  const reports = parsed.reports
    .map((x) => ({key: x.key, name: x.name ?? null, status: x.status, ...(x.error ? {error: x.error} : {})}))
    .sort((a, b) => rank[a.status] - rank[b.status] || (a.name ?? a.key).localeCompare(b.name ?? b.key))
  return {state: 'checked', synced: !counts.missing && !counts.outdated && !counts.error, reports, counts, checkedAt: new Date().toISOString()}
}

/**
 * After a backend deploy: syncs the seeded reports if the new version has ones the client's database is missing or
 * has older copies of. Never fails the deploy (the new version is already live); a problem is a warning in its log.
 */
export async function syncReportSeedsAfterDeploy(job: Job, d: Deployment) {
  const check = await checkReportSeeds(d, {justDeployed: true})
  if (check.state === 'unsupported') return
  if (check.state === 'unavailable') return job.log(`! Seeded reports not checked: ${check.reason}`)
  if (check.state === 'failed') return job.log(`! Couldn't check the seeded reports: ${check.error}. Check them under Reports on the client's page.`)
  if (check.synced) return job.log(`Seeded reports already synced (${check.counts.current} current)`)
  await job.log(`
## Syncing seeded reports (${check.counts.missing} missing, ${check.counts.outdated} out of date)`)
  try {
    await job.agent('reportSeeds', {reportSeeds: {code: d.client.codename, component: (seedsTarget(d, {justDeployed: true}) as {component: string}).component, apply: true}}, 12 * 60_000)
    await job.log('✓ seeded reports synced')
  } catch (e) {
    await job.log(`! Syncing the seeded reports failed: ${(e as Error).message}. The deploy itself succeeded; run Sync reports on the client's page.`)
  }
}

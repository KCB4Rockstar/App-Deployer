// The old pm2 Meilisearch on a migration's source server. A switch-over leaves it running, since other pm2 backends on
// the server may still search with it (the new deployments use the server's vec-meili, and each backend rebuilds its
// index there from the database when it starts). Once none does, it can be stopped from the migration's page: pm2
// stops it and saves that, nothing is deleted, and switching back starts it again.
import {and, eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {type Job, JobError} from './jobs.ts'
import {compareVersions} from '../agent/release.ts'
import {LOCAL_WINDOWS_MOVE_SINCE} from './localbackups.ts'

type Server = typeof schema.servers.$inferSelect

/** Meilisearch under pm2 goes by many names (meilisearch, meili, meiliesearch); on its default port it's one too. */
export const isSearchApp = (p: {name: string; port: number | null}) => /^meil/i.test(p.name) || p.port === 7700

/**
 * The source server's pm2 Meilisearch apps, and the running pm2 apps that may still use them: every other online
 * app except pm2's own static file server (`pm2 serve`, for a front end) and backends that have already moved off.
 * pm2 for Windows apps count from the agent that can stop and start them.
 */
export async function oldSearchOn(source: Server) {
  const windows = compareVersions(source.agentVersion ?? '0', LOCAL_WINDOWS_MOVE_SINCE) >= 0
  const pm2 = (source.inventory?.pm2 ?? []).filter((p) => windows || !p.windows)
  const apps = pm2.filter(isSearchApp)
  if (!apps.length) return null
  const moved = new Set(
    (
      await db
        .select({pm2Name: schema.migrations.pm2Name})
        .from(schema.migrations)
        .where(and(eq(schema.migrations.sourceServerId, source.id), eq(schema.migrations.stage, 'live')))
    ).map((m) => m.pm2Name),
  )
  const usedBy = pm2
    .filter((p) => p.status === 'online' && !isSearchApp(p) && !moved.has(p.name) && !/[\\/]pm2[\\/]lib[\\/]API[\\/]Serve\.js$/.test(p.script ?? ''))
    .map((p) => p.name)
  return {apps: apps.map((p) => ({name: p.name, status: p.status})), usedBy}
}

/** Stops the source server's pm2 Meilisearch for a live migration, once nothing else uses it. */
export async function stopOldSearch(job: Job, migrationId: string) {
  const [m] = await db.select().from(schema.migrations).where(eq(schema.migrations.id, migrationId))
  if (!m || m.stage !== 'live') throw new JobError('This client has not switched over')
  if (!m.sourceServerId) throw new JobError('The old server is gone')
  const [source] = await db.select().from(schema.servers).where(eq(schema.servers.id, m.sourceServerId))
  if (!source) throw new JobError('The old server is gone')
  const old = await oldSearchOn(source)
  const running = old?.apps.filter((a) => a.status === 'online') ?? []
  if (!running.length) throw new JobError(`No pm2 Meilisearch is running on ${source.name}`)
  if (old!.usedBy.length) throw new JobError(`Still running on ${source.name} and may use it: ${old!.usedBy.join(', ')}`)
  await job.log(`## Stopping the old pm2 Meilisearch on ${source.name}`)
  for (const a of running) {
    await job.agentOn(source.id, 'pm2Action', {pm2Action: {pm2Name: a.name, action: 'stop'}}, 2 * 60_000)
    await job.log(`Stopped pm2 app ${a.name} (its data stays on the disk)`)
  }
  // Another migration from the same server may already have stopped some; switching either back starts them all.
  const names = running.map((a) => a.name)
  await db
    .update(schema.migrations)
    .set({stoppedSearch: names})
    .where(and(eq(schema.migrations.sourceServerId, source.id), eq(schema.migrations.stage, 'live')))
  await job.log(`\n✓ ${names.join(', ')} stopped. Switching a client back to pm2 starts ${names.length === 1 ? 'it' : 'them'} again.`)
}

/** On switching back: starts the pm2 Meilisearch apps stopped after the switch-over, before the old backend. */
export async function startOldSearch(job: Job, m: typeof schema.migrations.$inferSelect, sourceId: string) {
  if (!m.stoppedSearch?.length) return
  for (const name of m.stoppedSearch) {
    await job.agentOn(sourceId, 'pm2Action', {pm2Action: {pm2Name: name, action: 'start'}}, 2 * 60_000)
    await job.log(`Started pm2 app ${name} (the old Meilisearch) again`)
  }
  await db
    .update(schema.migrations)
    .set({stoppedSearch: null})
    .where(and(eq(schema.migrations.sourceServerId, sourceId), eq(schema.migrations.stage, 'live')))
}

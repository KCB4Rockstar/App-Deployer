// Nightly backups: every client with a database is backed up once a day, after the hour set in Settings → Deploy →
// Backups, and nightly backups older than the kept number of days are deleted. Automatic backups (before an update,
// a move, a delete...) are kept to the newest few per client (pruneAutomatic below); manual ones are never deleted
// automatically.
//
// A check runs every minute. Each server gets one backup at a time (servers run one task at a time anyway), so a
// busy server just gets its turn a minute later. A client is tried once per night: a failure shows up in its
// History and in the backups list, and is tried again the next night. A client whose auto backup is off is skipped.
//
// Local servers' databases (localbackups.ts), on servers whose nightly backups are on, are done the same way. Their dumps on the
// server are kept `localKeepDays`; their rows and off-site copies `keepDays`, like the clients' nightly backups.
import {and, desc, eq, gte, inArray, lt, sql} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {isConnected} from '../agent/hub.ts'
import {serverBusy} from '../agent/tasks.ts'
import {compareVersions} from '../agent/release.ts'
import {startJob} from './jobs.ts'
import {BACKUP_AGENT_SINCE, backupDeployment} from './backups.ts'
import {backupTarget, deleteObject} from './bucket.ts'
import {LOCAL_BACKUP_AGENT_SINCE, backupLocalDatabase} from './localbackups.ts'
import {setShared} from './settings.ts'
import {lastDue} from './helpers.ts'

export {lastDue, nextDue} from './helpers.ts'

export type NightlyConfig = {enabled: boolean; hourUtc: number; keepDays: number; localKeepDays: number}

export const NIGHTLY_DEFAULTS: NightlyConfig = {enabled: false, hourUtc: 6, keepDays: 14, localKeepDays: 7}
/** A night's backups start within this long after the hour; a dashboard that was down longer skips that night. */
const WINDOW_HOURS = 6
const BY = 'nightly schedule'

export async function nightlyConfig(): Promise<NightlyConfig> {
  const rows = await db
    .select()
    .from(schema.sharedSettings)
    .where(and(eq(schema.sharedSettings.scope, 'backup'), inArray(schema.sharedSettings.key, ['nightlyEnabled', 'nightlyHourUtc', 'nightlyKeepDays', 'nightlyLocalKeepDays'])))
  const get = (k: string) => {
    const r = rows.find((x) => x.key === k)
    return r ? decryptSecret(r.valueEnc) : null
  }
  return {
    enabled: get('nightlyEnabled') === 'true',
    hourUtc: Number(get('nightlyHourUtc') ?? NIGHTLY_DEFAULTS.hourUtc),
    keepDays: Number(get('nightlyKeepDays') ?? NIGHTLY_DEFAULTS.keepDays),
    localKeepDays: Number(get('nightlyLocalKeepDays') ?? NIGHTLY_DEFAULTS.localKeepDays),
  }
}

export async function setNightlyConfig(c: NightlyConfig, by: string) {
  await setShared('backup', 'nightlyEnabled', String(c.enabled), false, by)
  await setShared('backup', 'nightlyHourUtc', String(c.hourUtc), false, by)
  await setShared('backup', 'nightlyKeepDays', String(c.keepDays), false, by)
  await setShared('backup', 'nightlyLocalKeepDays', String(c.localKeepDays), false, by)
}

// deployment id -> the night (due time) it was last tried for, so an attempt that fails early isn't repeated.
const tried = new Map<string, number>()
let lastPrune = 0
let ticking = false

async function tick() {
  if (ticking) return
  ticking = true
  try {
    const cfg = await nightlyConfig()
    const target = await backupTarget()
    if (!target) return
    const now = new Date()
    if (now.getTime() - lastPrune > 3600_000) {
      lastPrune = now.getTime()
      // The limit on automatic backups applies whether nightly backups are on or not.
      const keep = await autoKeep()
      if (keep) await pruneAutomatic(keep)
      if (cfg.enabled) {
        await prune(cfg.keepDays)
        await pruneLocal(Math.max(cfg.keepDays, cfg.localKeepDays))
      }
    }
    if (!cfg.enabled) return
    const due = lastDue(now, cfg.hourUtc)
    if (now.getTime() - due.getTime() > WINDOW_HOURS * 3600_000) return

    const rows = await db
      .select({deployment: schema.deployments, server: schema.servers, codename: schema.clients.codename})
      .from(schema.deployments)
      .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
      .innerJoin(schema.servers, eq(schema.servers.id, schema.deployments.serverId))
      .where(sql`${schema.deployments.dbClusterId} is not null and ${schema.deployments.databaseName} is not null`)
    const done = await db
      .select({deploymentId: schema.backups.deploymentId})
      .from(schema.backups)
      .where(and(eq(schema.backups.reason, 'nightly'), gte(schema.backups.createdAt, due)))
    const migrating = await db.select({deploymentId: schema.migrations.deploymentId, stage: schema.migrations.stage}).from(schema.migrations)

    const startedOn = new Set<string>()
    for (const {deployment: d, server, codename} of rows) {
      if (['legacy', 'provisioning'].includes(d.status) || !d.autoBackup) continue
      // A client in containers on a local machine: its database is the machine's own, backed up with the rest of them below.
      if (server.kind === 'local' && !d.dbClusterId) continue
      if (done.some((b) => b.deploymentId === d.id) || tried.get(d.id) === due.getTime()) continue
      if (migrating.some((m) => m.deploymentId === d.id && m.stage !== 'live')) continue
      if (startedOn.has(server.id) || !isConnected(server.id) || (await serverBusy(server.id))) continue
      if (compareVersions(server.agentVersion ?? '0', BACKUP_AGENT_SINCE) < 0) continue
      tried.set(d.id, due.getTime())
      startedOn.add(server.id)
      await startJob(
        {serverId: server.id, deploymentId: d.id, kind: 'backup', args: {nightly: {code: codename}} as never, requestedBy: BY},
        (job) => backupDeployment(job, d.id, 'nightly', BY, 'Automatic, nightly').then(() => {}),
      ).catch((e) => console.error(`nightly backup of ${codename} didn't start:`, (e as Error).message))
    }

    // Local servers' databases.
    const locals = await db
      .select({ldb: schema.localDatabases, server: schema.servers})
      .from(schema.localDatabases)
      .innerJoin(schema.servers, eq(schema.servers.id, schema.localDatabases.serverId))
      .where(eq(schema.servers.backupNightly, true))
    const localDone = await db
      .select({id: schema.localBackups.localDatabaseId})
      .from(schema.localBackups)
      .where(and(eq(schema.localBackups.reason, 'nightly'), gte(schema.localBackups.createdAt, due)))
    for (const {ldb, server} of locals) {
      const key = `local:${ldb.id}`
      if (localDone.some((b) => b.id === ldb.id) || tried.get(key) === due.getTime()) continue
      if (startedOn.has(server.id) || !isConnected(server.id) || (await serverBusy(server.id))) continue
      if (compareVersions(server.agentVersion ?? '0', LOCAL_BACKUP_AGENT_SINCE) < 0) continue
      tried.set(key, due.getTime())
      startedOn.add(server.id)
      await startJob(
        {serverId: server.id, deploymentId: null, kind: 'backup', args: {localBackup: {pm2Name: ldb.pm2Name, database: ldb.database, reason: 'nightly', keepDays: cfg.localKeepDays}}, requestedBy: BY},
        (job) => backupLocalDatabase(job, ldb.id, 'nightly', BY, cfg.localKeepDays).then(() => {}),
      ).catch((e) => console.error(`nightly backup of ${ldb.database} on ${server.name} didn't start:`, (e as Error).message))
    }
  } catch (e) {
    console.error('nightly backup check failed', e)
  } finally {
    ticking = false
  }
}

/** Deletes nightly backups older than `keepDays`, from the bucket and the list. */
export async function prune(keepDays: number) {
  const target = await backupTarget()
  if (!target || !(keepDays >= 1)) return
  const cutoff = new Date(Date.now() - keepDays * 86400_000)
  const old = await db
    .select()
    .from(schema.backups)
    .where(and(eq(schema.backups.reason, 'nightly'), lt(schema.backups.createdAt, cutoff), inArray(schema.backups.status, ['succeeded', 'failed'])))
  for (const b of old) {
    try {
      if (b.status === 'succeeded') await deleteObject(target, b.bucket, b.objectKey)
      await db.delete(schema.backups).where(eq(schema.backups.id, b.id))
    } catch (e) {
      console.error(`couldn't delete old nightly backup ${b.objectKey}:`, (e as Error).message)
    }
  }
}

// ---- automatic backups: the ones the dashboard makes before an update, a move, a restore, a cutover or a delete.
// Each client keeps its newest `autoKeep` of them (all those reasons counted together); older ones are deleted, the
// ones already there included. Nightly backups have their own days; manual ones are only deleted by hand; the copies
// taken for a migration's staging are deleted when staging ends.

export const AUTO_REASONS = ['pre-update', 'pre-move', 'pre-restore', 'pre-cutover', 'pre-delete'] as const
export const AUTO_KEEP_DEFAULT = 5

/** The saved limit, or null until it has been saved once: nothing is deleted before someone has seen what goes. */
export async function autoKeep(): Promise<number | null> {
  const [r] = await db
    .select()
    .from(schema.sharedSettings)
    .where(and(eq(schema.sharedSettings.scope, 'backup'), eq(schema.sharedSettings.key, 'autoKeep')))
  if (!r) return null
  const n = Number(decryptSecret(r.valueEnc))
  return Number.isInteger(n) && n >= 1 ? n : null
}

export async function setAutoKeep(n: number, by: string) {
  await setShared('backup', 'autoKeep', String(n), false, by)
}

/**
 * The automatic backups past the newest `keep` of each client: a client's backups are those of its deployment, or
 * for a deleted client those with its codename and database name. A backup a running task names (being restored,
 * say) is left alone.
 */
export async function automaticToPrune(keep: number) {
  const rows = await db
    .select()
    .from(schema.backups)
    .where(and(inArray(schema.backups.reason, [...AUTO_REASONS]), eq(schema.backups.status, 'succeeded')))
    .orderBy(desc(schema.backups.createdAt))
  const running = await db.select({args: schema.serverTasks.args}).from(schema.serverTasks).where(eq(schema.serverTasks.status, 'running'))
  const inUse = JSON.stringify(running.map((t) => t.args))
  const seen = new Map<string, number>()
  const out: (typeof rows)[number][] = []
  for (const b of rows) {
    const key = b.deploymentId ?? `${b.codename ?? ''}|${b.databaseName}`
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    if (n > keep && !inUse.includes(b.id)) out.push(b)
  }
  return out
}

/** Deletes the automatic backups past the newest `keep` of each client, from the bucket and the list. */
export async function pruneAutomatic(keep: number) {
  const target = await backupTarget()
  if (!target || !(keep >= 1)) return {deleted: 0, bytes: 0}
  let deleted = 0
  let bytes = 0
  for (const b of await automaticToPrune(keep)) {
    try {
      await deleteObject(target, b.bucket, b.objectKey)
      await db.delete(schema.backups).where(eq(schema.backups.id, b.id))
      deleted++
      bytes += b.sizeBytes ?? 0
    } catch (e) {
      console.error(`couldn't delete old automatic backup ${b.objectKey}:`, (e as Error).message)
    }
  }
  return {deleted, bytes}
}

/**
 * Forgets local nightly backups older than `days`, deleting their off-site copies. Their dumps on the server are
 * deleted by the agent itself after each new backup (Settings' days on the server).
 */
export async function pruneLocal(days: number) {
  const target = await backupTarget()
  if (!(days >= 1)) return
  const cutoff = new Date(Date.now() - days * 86400_000)
  const old = await db
    .select()
    .from(schema.localBackups)
    .where(and(eq(schema.localBackups.reason, 'nightly'), lt(schema.localBackups.createdAt, cutoff), inArray(schema.localBackups.status, ['succeeded', 'failed'])))
  for (const b of old) {
    if (b.offsite === 'uploading') continue
    try {
      if (b.offsite === 'uploaded' && b.bucket && b.objectKey) {
        if (!target) continue
        await deleteObject(target, b.bucket, b.objectKey)
      }
      await db.delete(schema.localBackups).where(eq(schema.localBackups.id, b.id))
    } catch (e) {
      console.error(`couldn't delete old local backup ${b.objectKey}:`, (e as Error).message)
    }
  }
}

export function startNightlyBackups() {
  setTimeout(() => void tick(), 30_000)
  setInterval(() => void tick(), 60_000)
}

// Nightly backups: every client with a database is backed up once a day, after the hour set in Settings → Deploy →
// Backups, and nightly backups older than the kept number of days are deleted. Other backups (manual, before an
// update, before a delete...) are never deleted automatically.
//
// A check runs every minute. Each server gets one backup at a time (servers run one task at a time anyway), so a
// busy server just gets its turn a minute later. A client is tried once per night: a failure shows up in its
// History and in the backups list, and is tried again the next night.
import {and, eq, gte, inArray, lt, sql} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {isConnected} from '../agent/hub.ts'
import {serverBusy} from '../agent/tasks.ts'
import {compareVersions} from '../agent/release.ts'
import {startJob} from './jobs.ts'
import {BACKUP_AGENT_SINCE, backupDeployment} from './backups.ts'
import {backupTarget, deleteObject} from './spaces.ts'
import {setShared} from './settings.ts'
import {lastDue} from './helpers.ts'

export {lastDue, nextDue} from './helpers.ts'

export type NightlyConfig = {enabled: boolean; hourUtc: number; keepDays: number}

export const NIGHTLY_DEFAULTS: NightlyConfig = {enabled: false, hourUtc: 6, keepDays: 14}
/** A night's backups start within this long after the hour; a dashboard that was down longer skips that night. */
const WINDOW_HOURS = 6
const BY = 'nightly schedule'

export async function nightlyConfig(): Promise<NightlyConfig> {
  const rows = await db
    .select()
    .from(schema.sharedSettings)
    .where(and(eq(schema.sharedSettings.scope, 'backup'), inArray(schema.sharedSettings.key, ['nightlyEnabled', 'nightlyHourUtc', 'nightlyKeepDays'])))
  const get = (k: string) => {
    const r = rows.find((x) => x.key === k)
    return r ? decryptSecret(r.valueEnc) : null
  }
  return {
    enabled: get('nightlyEnabled') === 'true',
    hourUtc: Number(get('nightlyHourUtc') ?? NIGHTLY_DEFAULTS.hourUtc),
    keepDays: Number(get('nightlyKeepDays') ?? NIGHTLY_DEFAULTS.keepDays),
  }
}

export async function setNightlyConfig(c: NightlyConfig, by: string) {
  await setShared('backup', 'nightlyEnabled', String(c.enabled), false, by)
  await setShared('backup', 'nightlyHourUtc', String(c.hourUtc), false, by)
  await setShared('backup', 'nightlyKeepDays', String(c.keepDays), false, by)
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
    if (!cfg.enabled || !target) return
    const now = new Date()
    if (now.getTime() - lastPrune > 3600_000) {
      lastPrune = now.getTime()
      await prune(cfg.keepDays)
    }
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
      if (['legacy', 'provisioning'].includes(d.status)) continue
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

export function startNightlyBackups() {
  setTimeout(() => void tick(), 30_000)
  setInterval(() => void tick(), 60_000)
}

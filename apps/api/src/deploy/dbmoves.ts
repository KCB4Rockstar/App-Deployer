// Moving a client's database: to another cluster, from a cluster onto the Postgres of the machine at the client's site
// it runs on, or from that machine's Postgres to a cluster. The apps stay where they are; what moves is the data and
// the backend's database settings.
//
//   1. the new database and its login are made, empty (the client keeps running meanwhile)
//   2. the backend is stopped (the client is down from here), so nothing writes to the old database any more
//   3. the old database is dumped into the backup bucket (it's also kept as a backup)
//   4. the dump is restored into the new database
//   5. the backend's settings point at the new database, and it's deployed again at the version it runs
//
// The old database is never changed or dropped: it stays where it was, as it was at the moment of the move. If
// anything fails, the settings go back, the backend runs against the old database again and the new one is dropped.
//
// A cluster is dumped and filled from a cloud server (the client's own, or another one for a client on a local
// machine), so a site's internet only carries the compressed dump, once.
import {randomBytes} from 'node:crypto'
import {and, desc, eq, inArray} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import type {DatabasePlace} from '../db/schema.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {isConnected} from '../agent/hub.ts'
import {serverBusy} from '../agent/tasks.ts'
import {compareVersions} from '../agent/release.ts'
import {connect} from '../routers/clusters.ts'
import {type Job, JobError} from './jobs.ts'
import {allowServerOnCluster, databaseNameFor, deployComponent, deploymentEnv, loadDeployment, setDeploymentSetting, setStatus} from './deployments.ts'
import {BACKUP_AGENT_SINCE, RESTORE_AGENT_SINCE, backupDeployment} from './backups.ts'
import {LOCAL_CONTAINER_DB_SINCE, backupLocalDatabase, localDatabaseOf} from './localbackups.ts'
import {dropTenantDatabase, ensureTenantDatabase} from './postgres.ts'
import {backupTarget, downloadUrl} from './spaces.ts'
import {nightlyConfig} from './nightly.ts'

/** moveDatabase (a login and database on a local machine's Postgres), and restores on the machine's own network. */
export const DB_MOVE_AGENT_SINCE = '0.21.0'

export type DbMoveTarget = {kind: 'cluster'; clusterId: string} | {kind: 'local'}

export const DB_KEYS = ['DB2_HOST', 'DB2_PORT', 'DB2_DATABASE', 'DB2_USERNAME', 'DB2_PASSWORD', 'DB2_SSL'] as const
type Deployment = Awaited<ReturnType<typeof loadDeployment>>
type Server = typeof schema.servers.$inferSelect

export function placeName(p: DatabasePlace) {
  return p.kind === 'cluster' ? `${p.database} on ${p.clusterName}` : `${p.database} on ${p.serverName}'s own Postgres`
}

/** Where the client's database is now, or null if the dashboard doesn't know. */
export async function placeOf(d: Deployment): Promise<DatabasePlace | null> {
  const database = d.deployment.databaseName
  if (!database) return null
  if (d.deployment.dbClusterId) {
    const [c] = await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.id, d.deployment.dbClusterId))
    return {kind: 'cluster', clusterId: d.deployment.dbClusterId, clusterName: c?.name ?? 'its cluster', database}
  }
  if (d.server.kind === 'local') {
    const env = await deploymentEnv(d.deployment.id)
    return {kind: 'local', serverId: d.server.id, serverName: d.server.name, port: Number(env.DB2_PORT) || 5432, database}
  }
  return null
}

/** The port of the machine's own Postgres: the one its databases are on (most of them), or the usual 5432. */
export function localPort(server: Server) {
  const ports = (server.inventory?.databases ?? []).filter((x) => x.onMachine && !x.windows).map((x) => x.port)
  const count = new Map<number, number>()
  for (const p of ports) count.set(p, (count.get(p) ?? 0) + 1)
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 5432
}

/**
 * Why `s` can't be the cloud server that runs pg_dump or pg_restore against a cluster (for a database no client uses,
 * or for a client on a local machine, so the site's internet only carries the compressed dump), or null when it can.
 * The person picks it; these are what rule one out right now.
 */
export async function helperBlocker(s: Server) {
  if (s.kind !== 'droplet') return `${s.name} isn't a cloud server`
  if (!isConnected(s.id)) return "Its agent isn't connected"
  // pg_dump and pg_restore run in a postgres container; a pm2-only droplet has no Docker.
  if (s.inventory?.setup?.find((c) => c.step === 'docker')?.state !== 'done') return "Docker isn't set up on it"
  const since = compareVersions(BACKUP_AGENT_SINCE, RESTORE_AGENT_SINCE) > 0 ? BACKUP_AGENT_SINCE : RESTORE_AGENT_SINCE
  const v = s.agentVersion ?? '0'
  if (compareVersions(v, since) < 0) return `Its agent is ${s.agentVersion ?? 'unknown'}; this needs ${since} or later`
  if (await serverBusy(s.id)) return 'Something else is running on it'
  return null
}

/** Every cloud server in name order, with why it can't run a dump or restore against a cluster now (null when it can). */
export async function helperServers() {
  const droplets = await db.select().from(schema.servers).where(eq(schema.servers.kind, 'droplet')).orderBy(schema.servers.name)
  return Promise.all(droplets.map(async (s) => ({id: s.id, name: s.name, blocked: await helperBlocker(s)})))
}

/** The cloud server picked to run a dump or restore, checked; throws `make(message)` when it can't. */
export async function pickedHelper(id: string, make: (message: string) => Error) {
  const [s] = await db.select().from(schema.servers).where(eq(schema.servers.id, id))
  if (!s) throw make('That server is no longer on the dashboard')
  const blocked = await helperBlocker(s)
  if (blocked) throw make(`${s.name} can't run it: ${blocked}`)
  return s
}

/** A client on a local machine has a cloud server (picked when moving) dump and fill the cluster for it. */
export const moveNeedsHelper = (server: {kind: string} | null | undefined) => server?.kind === 'local'

/** Why the client's database can't move to `target` right now, or null. Checked before the task starts and inside it. */
export async function dbMoveBlocker(deploymentId: string, target: DbMoveTarget) {
  const d = await loadDeployment(deploymentId)
  const from = await placeOf(d)
  if (!from) return "The dashboard doesn't know where this client's database is"
  if (['legacy', 'provisioning'].includes(d.deployment.status)) return 'Its backend has to run in containers from the dashboard first'
  if (d.deployment.status === 'stopped') return 'The client is stopped; start it first'
  if (!d.components.some((c) => c.component.kind === 'api' && c.link.version)) return "Its backend isn't deployed yet"
  const [migration] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  if (migration && migration.stage !== 'live') return 'This client is in the middle of a migration; finish or cancel it first'
  if (!(await backupTarget())) return 'The backup bucket has to be set up first (Settings → Deploy → Backups): the data travels through it'
  const agent = d.server.agentVersion ?? '0'

  if (target.kind === 'cluster') {
    const [cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, target.clusterId))
    if (!cluster) return 'That cluster is gone'
    if (from.kind === 'cluster' && from.clusterId === cluster.id) return `The database is already on ${cluster.name}`
    if (d.server.kind === 'local' && !d.server.publicIp)
      return `${d.server.name} has no public IP to let into ${cluster.name}'s trusted sources, so its backend couldn't reach the cluster`
  } else {
    if (d.server.kind !== 'local')
      return `Only a client on a machine at its site can keep its database on that machine's Postgres; ${d.server.name} is a cloud server`
    if (from.kind === 'local') return `The database is already on ${d.server.name}'s own Postgres`
    if (compareVersions(agent, DB_MOVE_AGENT_SINCE) < 0)
      return `Moving a database onto ${d.server.name} needs agent ${DB_MOVE_AGENT_SINCE} or later there (it's on ${d.server.agentVersion ?? 'an unknown version'})`
  }
  if (from.kind === 'local' && compareVersions(agent, LOCAL_CONTAINER_DB_SINCE) < 0)
    return `Moving a database off ${d.server.name} needs agent ${LOCAL_CONTAINER_DB_SINCE} or later there`
  if (from.kind === 'local' && (d.server.inventory?.databases ?? []).some((x) => x.database === from.database && x.windows))
    return "The database is on Windows' own Postgres; moving it from there isn't supported yet"
  if (d.server.kind !== 'local' && (compareVersions(agent, BACKUP_AGENT_SINCE) < 0 || compareVersions(agent, RESTORE_AGENT_SINCE) < 0))
    return `Moving a database needs agent ${RESTORE_AGENT_SINCE} or later on ${d.server.name}`
  return null
}

export async function moveDatabase(job: Job, deploymentId: string, target: DbMoveTarget, by: string, helperId: string | null) {
  const blocked = await dbMoveBlocker(deploymentId, target)
  if (blocked) throw new JobError(blocked)
  const d = await loadDeployment(deploymentId)
  if (moveNeedsHelper(d.server) && !helperId) throw new JobError('Pick the cloud server that dumps and fills the cluster for it')
  const code = d.client.codename
  const from = (await placeOf(d))!
  const apis = d.components.filter((c) => c.component.kind === 'api' && c.link.version)
  const name = databaseNameFor(code) // the new database and its login
  const password = randomBytes(24).toString('base64url')

  let to: DatabasePlace
  let cluster: typeof schema.dbClusters.$inferSelect | undefined
  if (target.kind === 'cluster') {
    ;[cluster] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, target.clusterId))
    to = {kind: 'cluster', clusterId: cluster!.id, clusterName: cluster!.name, database: name}
  } else {
    to = {kind: 'local', serverId: d.server.id, serverName: d.server.name, port: localPort(d.server), database: name}
  }
  const newSettings: Record<(typeof DB_KEYS)[number], string> =
    to.kind === 'cluster'
      ? {DB2_HOST: cluster!.host, DB2_PORT: String(cluster!.port), DB2_DATABASE: name, DB2_USERNAME: name, DB2_PASSWORD: password, DB2_SSL: 'true'}
      : {DB2_HOST: '127.0.0.1', DB2_PORT: String(to.port), DB2_DATABASE: name, DB2_USERNAME: name, DB2_PASSWORD: password, DB2_SSL: 'false'}
  // A cluster is dumped and filled from a cloud server: the client's own, or another for a client on a local machine.
  const helper = moveNeedsHelper(d.server) && helperId ? await pickedHelper(helperId, (m) => new JobError(m)) : null
  const clusterRunner = helper ?? d.server

  // The deployment's own database settings before the move, to put back if it fails.
  const own = await db
    .select()
    .from(schema.deploymentSettings)
    .where(and(eq(schema.deploymentSettings.deploymentId, deploymentId), inArray(schema.deploymentSettings.key, [...DB_KEYS])))
  const previous = Object.fromEntries(own.map((r) => [r.key, {value: decryptSecret(r.valueEnc), secret: r.secret}]))
  const [row] = await db
    .insert(schema.dbMoves)
    .values({deploymentId, codename: code, from, to, taskId: job.taskId, requestedBy: by, previousSettingsEnc: encryptSecret(JSON.stringify(previous))})
    .returning({id: schema.dbMoves.id})
  const moveId = row!.id

  await job.log(`## Moving ${code}'s database from ${placeName(from)} to ${placeName(to)}`)
  if (helper) await job.log(`${helper.name} dumps and fills the cluster, so ${d.server.name}'s internet only carries the compressed dump.`)

  const localCmd = (action: 'create' | 'commit' | 'drop') =>
    job.agent(
      'moveDatabase',
      {moveDatabase: {action, database: name, username: name, port: (to as {port: number}).port, ...(action === 'create' ? {password} : {})}},
      5 * 60_000,
    )
  let made = false
  const dropNew = async () => {
    if (!made) return
    await job.log(`\n### Dropping the new database ${placeName(to)}`)
    if (to.kind === 'cluster') await dropTenantDatabase(to.clusterId, name, job.log)
    else await localCmd('drop')
  }
  const fail = async (e: unknown, where: string) => {
    await db.update(schema.dbMoves).set({status: 'failed', error: (e as Error).message, finishedAt: new Date()}).where(eq(schema.dbMoves.id, moveId))
    throw new JobError(`${where}: ${(e as Error).message}`)
  }

  // 1. The new database, empty. The client carries on meanwhile.
  await job.log('\n### The new database')
  try {
    if (to.kind === 'cluster') {
      const client = await connect(to.clusterId)
      try {
        const there = await client.query('select (select 1 from pg_database where datname = $1) as db, (select 1 from pg_roles where rolname = $1) as role', [name])
        if (there.rows[0]?.db || there.rows[0]?.role)
          throw new Error(`${to.clusterName} already has a ${there.rows[0]?.db ? 'database' : 'login'} named ${name} (kept from an earlier move?). Drop it there first, or pick another cluster.`)
      } finally {
        await client.end().catch(() => {})
      }
      made = true
      await ensureTenantDatabase(to.clusterId, name, password, job.log)
      await allowServerOnCluster(job, to.clusterId, d.server)
      if (helper) await allowServerOnCluster(job, to.clusterId, helper)
      if (d.server.kind === 'local')
        await job.log(`! ${to.clusterName} lets ${d.server.name} in by the site's public IP (${d.server.publicIp}). If the site's IP changes, the backend can't reach its database until it's added again.`)
    } else {
      await localCmd('create')
      made = true
    }
    if (from.kind === 'cluster' && helper) await allowServerOnCluster(job, from.clusterId, helper)
  } catch (e) {
    await dropNew().catch(() => {})
    await fail(e, `Nothing was changed, ${code} still uses ${placeName(from)}`)
  }

  // 2-5, with the backend stopped.
  const action = (component: string, a: 'stop' | 'start') => job.agent('componentAction', {componentAction: {code, component, action: a}}, 3 * 60_000)
  let stopped = false
  let switched = false
  try {
    await job.log(`\n### Stopping the backend (${code} is down from here until it runs on the new database)`)
    for (const c of apis) {
      stopped = true
      await action(c.component.key, 'stop')
      await job.log(`Stopped ${c.component.name}`)
    }

    // 3. The dump, into the bucket. It's kept as a backup of the database as it was at the move.
    const bucketTarget = (await backupTarget())!
    let dump: {bucket: string; objectKey: string}
    if (from.kind === 'cluster') {
      const r = await backupDeployment(job, deploymentId, 'pre-move', by, `Automatic, moving the database to ${placeName(to)}`, null, [], helper)
      if (!r) throw new Error('the dump of the old database went missing')
      dump = {bucket: bucketTarget.bucket, objectKey: r.key}
    } else {
      const ldb = await localDatabaseOf(deploymentId)
      const {localKeepDays} = await nightlyConfig()
      const backupId = await backupLocalDatabase(job, ldb.id, 'manual', by, localKeepDays, true)
      const [bk] = await db.select().from(schema.localBackups).where(eq(schema.localBackups.id, backupId))
      if (!bk?.bucket || !bk.objectKey) throw new Error("the dump didn't reach the backup bucket")
      dump = {bucket: bk.bucket, objectKey: bk.objectKey}
    }

    // 4. Into the new database, logged in as its own user, so everything in it is owned by that user.
    const restoreOn = to.kind === 'cluster' ? clusterRunner : d.server
    await job.log(`\n### Restoring into ${placeName(to)}${restoreOn.id === d.server.id ? '' : ` (from ${restoreOn.name})`}`)
    await job.agentOn(
      restoreOn.id,
      'restoreDatabase',
      {
        restoreDatabase: {
          code,
          host: newSettings.DB2_HOST,
          port: Number(newSettings.DB2_PORT),
          database: name,
          username: name,
          password,
          ssl: newSettings.DB2_SSL !== 'false',
          url: await downloadUrl(bucketTarget, dump.bucket, dump.objectKey, 6 * 3600),
        },
      },
      6 * 3600_000,
    )

    // 5. The backend's settings, then the backend itself at the version it runs.
    await job.log('\n### Switching the backend to the new database')
    switched = true
    for (const k of DB_KEYS) await setDeploymentSetting(deploymentId, k, newSettings[k], k === 'DB2_PASSWORD', by)
    await db
      .update(schema.deployments)
      .set({dbClusterId: to.kind === 'cluster' ? to.clusterId : null, databaseName: name})
      .where(eq(schema.deployments.id, deploymentId))
    for (const c of apis) await deployComponent(job, deploymentId, c.component.key, c.link.version!, by)
  } catch (e) {
    await job.log(`\n### Putting ${code} back on ${placeName(from)}`)
    if (switched) {
      await putBack(deploymentId, from, previous, by)
      for (const c of apis)
        await deployComponent(job, deploymentId, c.component.key, c.link.version!, by).catch(async (err: Error) => {
          await job.log(`! Couldn't deploy ${c.component.name} again on the old database: ${err.message}. Deploy it from the Components card.`)
        })
    } else if (stopped) {
      for (const c of apis)
        await action(c.component.key, 'start').catch(async (err: Error) => {
          await job.log(`! Couldn't start ${c.component.name} again: ${err.message}. Start it from the Components card.`)
        })
      await setStatus(deploymentId, 'healthy')
    }
    await dropNew().catch(async (err: Error) => job.log(`! Couldn't drop the new database: ${err.message}. Drop ${name} by hand.`))
    await fail(e, `The move failed, so ${code} still uses ${placeName(from)}`)
  }

  // Done: backups follow the database.
  if (to.kind === 'local') {
    await localCmd('commit')
    await db
      .insert(schema.localDatabases)
      .values({serverId: d.server.id, pm2Name: code, host: '127.0.0.1', port: to.port, database: name, deploymentId, label: d.client.displayName})
      .onConflictDoNothing()
    if (!d.server.backupNightly) await job.log(`! Nightly backups are off for ${d.server.name}, so this database isn't backed up nightly until they're on (on its page).`)
  }
  if (from.kind === 'local') {
    // The old copy on the machine is no longer the client's: it stops being backed up (its backups so far are kept).
    await db
      .delete(schema.localDatabases)
      .where(and(eq(schema.localDatabases.serverId, from.serverId), eq(schema.localDatabases.database, from.database), eq(schema.localDatabases.deploymentId, deploymentId)))
  }
  await db.update(schema.dbMoves).set({status: 'succeeded', finishedAt: new Date()}).where(eq(schema.dbMoves.id, moveId))
  await job.log(
    `\n✓ ${code} now uses ${placeName(to)}. The old database, ${placeName(from)}, is kept as it was at the move and nothing uses it; ` +
      `remove it by hand once you're sure. Its contents at the move are also in the backup bucket.`,
  )
}

/** The deployment's database settings and its database's place as they were before a move. */
export async function putBack(deploymentId: string, from: DatabasePlace, previous: Record<string, {value: string; secret: boolean}>, by: string) {
  for (const k of DB_KEYS) {
    const p = previous[k]
    if (p) await setDeploymentSetting(deploymentId, k, p.value, p.secret, by)
    else await db.delete(schema.deploymentSettings).where(and(eq(schema.deploymentSettings.deploymentId, deploymentId), eq(schema.deploymentSettings.key, k)))
  }
  await db
    .update(schema.deployments)
    .set({dbClusterId: from.kind === 'cluster' ? from.clusterId : null, databaseName: from.database})
    .where(eq(schema.deployments.id, deploymentId))
}

/** A client's database moves, newest first. */
export async function dbMovesOf(deploymentId: string) {
  return db
    .select({
      id: schema.dbMoves.id,
      from: schema.dbMoves.from,
      to: schema.dbMoves.to,
      status: schema.dbMoves.status,
      error: schema.dbMoves.error,
      taskId: schema.dbMoves.taskId,
      requestedBy: schema.dbMoves.requestedBy,
      createdAt: schema.dbMoves.createdAt,
      finishedAt: schema.dbMoves.finishedAt,
    })
    .from(schema.dbMoves)
    .where(eq(schema.dbMoves.deploymentId, deploymentId))
    .orderBy(desc(schema.dbMoves.createdAt))
}

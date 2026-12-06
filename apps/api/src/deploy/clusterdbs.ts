// Work on a cluster's databases as a whole, rather than one client at a time:
//  - backing up several databases one after the other from a cloud server the person picks,
//  - restoring any backup in the bucket into a new database (a name and cluster the person picks),
//  - pointing a client's backend at a database that's already on a cluster (such as one restored that way).
import {randomBytes} from 'node:crypto'
import {and, eq, inArray, ne} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'
import {isConnected} from '../agent/hub.ts'
import {connect} from '../routers/clusters.ts'
import {type Job, JobError} from './jobs.ts'
import {allowServerOnCluster, deployComponent, deploymentEnv, loadDeployment, setDeploymentSetting} from './deployments.ts'
import {DUMPABLE_DB_NAME, backupClusterDatabase, backupDeployment, containerCode} from './backups.ts'
import {dropTenantDatabase, ensureTenantDatabase} from './postgres.ts'
import {backupTarget, downloadUrl} from './spaces.ts'
import {DB_KEYS, placeName, placeOf, putBack} from './dbmoves.ts'

type Server = typeof schema.servers.$inferSelect
const message = (e: unknown) => (e as Error).message

// ---- several backups in one task

/**
 * Backs up `databases` on the cluster one after the other, all from `runner`. A client's database is backed up as the
 * client's (with its own login, listed on its page); any other as the cluster's admin. One that fails doesn't stop the
 * rest; the task fails at the end, naming them.
 */
export async function backupMany(job: Job, clusterId: string, databases: string[], runner: Server, by: string, description: string) {
  const [c] = await db.select({name: schema.dbClusters.name}).from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  if (!c) throw new JobError('That cluster is no longer on the dashboard')
  const owners = new Map(
    (
      await db
        .select({id: schema.deployments.id, database: schema.deployments.databaseName})
        .from(schema.deployments)
        .where(and(eq(schema.deployments.dbClusterId, clusterId), inArray(schema.deployments.databaseName, databases)))
    ).map((r) => [r.database!, r.id]),
  )
  await job.log(`# Backing up ${databases.length} database${databases.length === 1 ? '' : 's'} on ${c.name} from ${runner.name}, one at a time`)
  // A client's database is dumped with its own login from this server, which may not be a trusted source yet.
  if ([...owners.keys()].length) await allowServerOnCluster(job, clusterId, runner)
  const failed: string[] = []
  for (const [i, name] of databases.entries()) {
    await job.log(`\n# ${i + 1} of ${databases.length}: ${name}`)
    try {
      const deploymentId = owners.get(name)
      if (deploymentId) await backupDeployment(job, deploymentId, 'manual', by, description, null, [], runner)
      else await backupClusterDatabase(job, clusterId, name, by, description, runner)
    } catch (e) {
      failed.push(`${name} (${message(e)})`)
      await job.log(`✗ ${name}: ${message(e)}`)
    }
  }
  const ok = databases.length - failed.length
  await job.log(`\n${ok} of ${databases.length} backed up.`)
  if (failed.length) throw new JobError(`${failed.length} of ${databases.length} failed: ${failed.join('; ')}`)
}

// ---- restoring into a new database

/** A name for a new database (and its login): what ensureTenantDatabase and the agent both accept. */
export const NEW_DB_NAME = /^[a-z][a-z0-9_]{1,62}$/

/** Why `name` can't be a new database on the cluster, or null: neither a database nor a login has that name. */
export async function newDatabaseNameBlocker(clusterId: string, name: string) {
  if (!NEW_DB_NAME.test(name)) return 'Use lower-case letters, digits and _ only, starting with a letter (2 to 63 characters)'
  const client = await connect(clusterId)
  try {
    const r = await client.query<{db: number | null; role: number | null}>(
      'select (select 1 from pg_database where datname = $1) as db, (select 1 from pg_roles where rolname = $1) as role',
      [name],
    )
    if (r.rows[0]?.db) return `There's already a database named ${name} on the cluster`
    if (r.rows[0]?.role) return `There's already a login named ${name} on the cluster (the new database gets a login of its own name)`
    return null
  } finally {
    await client.end().catch(() => {})
  }
}

/**
 * Restores the bucket file `key` into a new database `name` on the cluster, from `runner`. The database gets a login
 * of its own name that owns everything in it; its password is only set for real when a client is switched to it. If
 * the restore fails, the new database and login are dropped again.
 */
export async function restoreToNewDatabase(job: Job, o: {key: string; clusterId: string; name: string; runner: Server; by: string}) {
  const target = await backupTarget()
  if (!target) throw new JobError('Backups are not set up. Add the Spaces bucket in Settings → Deploy → Backups first.')
  const [c] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, o.clusterId))
  if (!c) throw new JobError('That cluster is no longer on the dashboard')
  await job.log(`## Restoring ${o.key.split('/').pop()} into a new database ${o.name} on ${c.name}\nRun from ${o.runner.name}.`)
  const blocked = await newDatabaseNameBlocker(o.clusterId, o.name)
  if (blocked) throw new JobError(blocked)
  await allowServerOnCluster(job, o.clusterId, o.runner)
  const password = randomBytes(24).toString('base64url')
  // Only what this restore made is ever dropped again: `made` is set once ensureTenantDatabase has created the database
  // owned by the new login. If it stops before that (say a database of that name appeared since the check, which it
  // refuses to touch), nothing is dropped.
  let made = false
  try {
    await ensureTenantDatabase(o.clusterId, o.name, password, job.log)
    made = true
    await job.agentOn(
      o.runner.id,
      'restoreDatabase',
      {
        restoreDatabase: {
          code: containerCode(o.name),
          host: c.host,
          port: c.port,
          database: o.name,
          username: o.name,
          password,
          ssl: c.sslMode !== 'disable',
          url: await downloadUrl(target, target.bucket, o.key, 6 * 3600),
        },
      },
      6 * 3600_000,
    )
  } catch (e) {
    if (made) {
      await job.log(`\n### Removing ${o.name} again`)
      await dropTenantDatabase(o.clusterId, o.name, job.log).catch((err: Error) => job.log(`! Couldn't drop it: ${err.message}. Drop ${o.name} by hand.`))
    } else await job.log(`! Nothing was dropped. If a login named ${o.name} was made before this stopped, remove it by hand.`)
    throw new JobError(`Restore failed: ${message(e)}`)
  }
  await job.log(
    `\n✓ ${o.name} on ${c.name} holds the backup. Everything in it belongs to the login ${o.name}. ` +
      `To run a client on it, use "Switch the database" on the client's page.`,
  )
}

// ---- switching a client to a database already on a cluster

export type SwitchCandidate = {
  name: string
  owner: string
  sizeBytes: number
  /** The client uses it already. */
  current: boolean
  /** Another client on the dashboard that uses it. */
  usedBy: string | null
  connections: {user: string; app: string; count: number}[]
  /** Why the client can't switch to it, or null. */
  blocked: string | null
  /** What switching to it does to its login. */
  note: string | null
}

/** The other clients on the dashboard whose backend signs in to the cluster as each login. */
async function loginsInUse(clusterId: string, except: string) {
  const deps = await db
    .select({id: schema.deployments.id, codename: schema.clients.codename})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(and(eq(schema.deployments.dbClusterId, clusterId), ne(schema.deployments.id, except)))
  const byLogin = new Map<string, {codename: string; deploymentId: string}[]>()
  for (const d of deps) {
    const user = (await deploymentEnv(d.id)).DB2_USERNAME
    if (user) byLogin.set(user, [...(byLogin.get(user) ?? []), {codename: d.codename, deploymentId: d.id}])
  }
  return byLogin
}

/** Every database on the cluster the client could be switched to, each with why it can't (null when it can). */
export async function switchCandidates(deploymentId: string, clusterId: string): Promise<SwitchCandidate[]> {
  const d = await loadDeployment(deploymentId)
  const [c] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  if (!c) throw new Error('That cluster is no longer on the dashboard')
  const others = await db
    .select({database: schema.deployments.databaseName, codename: schema.clients.codename})
    .from(schema.deployments)
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(and(eq(schema.deployments.dbClusterId, clusterId), ne(schema.deployments.id, deploymentId)))
  const usedBy = new Map(others.map((o) => [o.database, o.codename]))
  const logins = await loginsInUse(clusterId, deploymentId)

  const client = await connect(clusterId)
  try {
    const dbs = await client.query<{name: string; owner: string; size: string; admin: boolean}>(`
      select d.datname as name, r.rolname as owner, pg_database_size(d.datname) as size,
             (r.rolsuper or r.rolcreaterole or r.rolname = current_user) as admin
      from pg_database d join pg_roles r on r.oid = d.datdba
      where not d.datistemplate and d.datname not in ('postgres', '_dodb')
      order by d.datname`)
    const conns = await client.query<{name: string; user: string; app: string; count: number}>(`
      select datname as name, coalesce(usename, '?') as user, coalesce(nullif(application_name, ''), 'unnamed') as app, count(*)::int as count
      from pg_stat_activity
      where backend_type = 'client backend' and pid <> pg_backend_pid() and datname is not null
      group by 1, 2, 3`)
    return dbs.rows.map((r) => {
      const connections = conns.rows.filter((x) => x.name === r.name).map(({user, app, count}) => ({user, app, count}))
      const current = d.deployment.dbClusterId === clusterId && d.deployment.databaseName === r.name
      const other = usedBy.get(r.name) ?? null
      const open = connections.reduce((n, x) => n + x.count, 0)
      const sharing = logins.get(r.owner)
      let blocked: string | null = null
      if (current) blocked = 'It uses this one now'
      else if (other) blocked = `${other} uses it. Two clients on one database would mix up each other's data.`
      else if (open)
        blocked = `${open} connection${open === 1 ? ' is' : 's are'} open to it (${connections.map((x) => `${x.user}, ${x.app}`).join('; ')}): something else is using it.`
      else if (r.admin || r.owner === c.adminUser)
        blocked = `It belongs to ${r.owner}, an admin login that can't be handed to a client. Restore a backup of it into a new database (Backups page) and switch to that.`
      else if (!DUMPABLE_DB_NAME.test(r.name)) blocked = "Its name has characters backups can't handle (lower-case letters, digits and _ only)"
      let note: string | null = null
      if (!blocked)
        note = sharing
          ? `The backend signs in as ${r.owner}, the login ${sharing.map((s) => s.codename).join(', ')} also uses; its password stays as it is.`
          : `The backend signs in as ${r.owner}, which gets a new password: anything else signing in as ${r.owner} stops working.`
      return {name: r.name, owner: r.owner, sizeBytes: Number(r.size), current, usedBy: other, connections, blocked, note}
    })
  } finally {
    await client.end().catch(() => {})
  }
}

/** Why the client's backend can't be switched to another database right now, or null. */
export async function switchBlocker(deploymentId: string) {
  const d = await loadDeployment(deploymentId)
  if (['legacy', 'provisioning'].includes(d.deployment.status)) return 'Its backend has to run in containers from the dashboard first'
  if (d.deployment.status === 'stopped') return 'The client is stopped; start it first'
  if (!d.components.some((c) => c.component.kind === 'api' && c.link.version)) return "Its backend isn't deployed yet"
  const [migration] = await db.select().from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  if (migration && migration.stage !== 'live') return 'This client is in the middle of a migration; finish or cancel it first'
  if (d.server.kind === 'local' && !d.server.publicIp) return `${d.server.name} has no public IP to let into a cluster's trusted sources`
  if (!isConnected(d.server.id)) return `${d.server.name} isn't connected`
  return null
}

/**
 * Points the client's backend at `database`, already on the cluster: its database settings change to that database
 * and its owner's login, and the backend is deployed again at the version it runs. Nothing is copied; the database it
 * used before is left as it was. If the deploy fails, the old settings go back and the backend is deployed on them.
 */
export async function switchDatabase(job: Job, deploymentId: string, clusterId: string, database: string, by: string) {
  const blocked = await switchBlocker(deploymentId)
  if (blocked) throw new JobError(blocked)
  const target = (await switchCandidates(deploymentId, clusterId)).find((x) => x.name === database)
  if (!target) throw new JobError(`There's no database named ${database} on that cluster`)
  if (target.blocked) throw new JobError(target.blocked)
  const d = await loadDeployment(deploymentId)
  const code = d.client.codename
  const [c] = await db.select().from(schema.dbClusters).where(eq(schema.dbClusters.id, clusterId))
  const from = await placeOf(d)
  const to = {kind: 'cluster', clusterId, clusterName: c!.name, database} as const
  const apis = d.components.filter((x) => x.component.kind === 'api' && x.link.version)

  const own = await db
    .select()
    .from(schema.deploymentSettings)
    .where(and(eq(schema.deploymentSettings.deploymentId, deploymentId), inArray(schema.deploymentSettings.key, [...DB_KEYS])))
  const previous = Object.fromEntries(own.map((r) => [r.key, {value: decryptSecret(r.valueEnc), secret: r.secret}]))
  const [row] = await db
    .insert(schema.dbMoves)
    .values({deploymentId, codename: code, from: from ?? to, to, taskId: job.taskId, requestedBy: by, previousSettingsEnc: encryptSecret(JSON.stringify(previous))})
    .returning({id: schema.dbMoves.id})
  const moveId = row!.id
  const fail = async (e: unknown, where: string) => {
    await db.update(schema.dbMoves).set({status: 'failed', error: message(e), finishedAt: new Date()}).where(eq(schema.dbMoves.id, moveId))
    throw new JobError(`${where}: ${message(e)}`)
  }

  await job.log(`## Switching ${code} to ${placeName(to)}${from ? ` (from ${placeName(from)})` : ''}\nNothing is copied: the backend is pointed at a database that's already there.`)

  // 1. Its login, and the client's server let into the cluster.
  let password: string
  try {
    await allowServerOnCluster(job, clusterId, d.server)
    const sharing = (await loginsInUse(clusterId, deploymentId)).get(target.owner)
    if (sharing?.length) {
      password = (await deploymentEnv(sharing[0]!.deploymentId)).DB2_PASSWORD ?? ''
      if (!password) throw new Error(`${sharing[0]!.codename} has no password for ${target.owner} in its settings`)
      await job.log(`Signing in as ${target.owner}, like ${sharing.map((s) => s.codename).join(', ')}; its password stays as it is`)
    } else {
      password = randomBytes(24).toString('base64url')
      const client = await connect(clusterId)
      try {
        await client.query(`alter role "${target.owner.replace(/"/g, '""')}" with login password ${client.escapeLiteral(password)}`)
      } finally {
        await client.end().catch(() => {})
      }
      await job.log(`${target.owner} has a new password, for ${code}'s backend`)
    }
  } catch (e) {
    return fail(e, `Nothing was changed, ${code} still uses ${from ? placeName(from) : 'its database'}`)
  }

  // 2. The settings, then the backend at the version it runs.
  const newSettings: Record<(typeof DB_KEYS)[number], string> = {
    DB2_HOST: c!.host,
    DB2_PORT: String(c!.port),
    DB2_DATABASE: database,
    DB2_USERNAME: target.owner,
    DB2_PASSWORD: password,
    DB2_SSL: c!.sslMode === 'disable' ? 'false' : 'true',
  }
  try {
    await job.log('\n### Pointing the backend at it')
    for (const k of DB_KEYS) await setDeploymentSetting(deploymentId, k, newSettings[k], k === 'DB2_PASSWORD', by)
    await db.update(schema.deployments).set({dbClusterId: clusterId, databaseName: database}).where(eq(schema.deployments.id, deploymentId))
    for (const a of apis) await deployComponent(job, deploymentId, a.component.key, a.link.version!, by)
  } catch (e) {
    if (from) {
      await job.log(`\n### Putting ${code} back on ${placeName(from)}`)
      await putBack(deploymentId, from, previous, by)
      for (const a of apis)
        await deployComponent(job, deploymentId, a.component.key, a.link.version!, by).catch(async (err: Error) => {
          await job.log(`! Couldn't deploy ${a.component.name} again on the old database: ${err.message}. Deploy it from the Components card.`)
        })
    }
    return fail(e, `The switch failed, so ${code} still uses ${from ? placeName(from) : 'its old database'}`)
  }

  if (from?.kind === 'local') {
    // The machine's own copy is no longer the client's: it stops being backed up (its backups so far are kept).
    await db
      .delete(schema.localDatabases)
      .where(and(eq(schema.localDatabases.serverId, from.serverId), eq(schema.localDatabases.database, from.database), eq(schema.localDatabases.deploymentId, deploymentId)))
  }
  await db.update(schema.dbMoves).set({status: 'succeeded', finishedAt: new Date()}).where(eq(schema.dbMoves.id, moveId))
  await job.log(`\n✓ ${code} now uses ${placeName(to)}.${from ? ` ${placeName(from)} is left as it was and nothing on the dashboard uses it.` : ''}`)
}

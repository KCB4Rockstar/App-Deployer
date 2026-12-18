// A client's own database and role on a shared cluster, created and removed with the cluster's admin user.
import type pg from 'pg'
import {connect} from '../routers/clusters.ts'

/** Database and role names: what the dashboard generates (app_<codename>), nothing a user can type freely. */
const NAME = /^[a-z][a-z0-9_]{1,62}$/

function ident(name: string) {
  if (!NAME.test(name)) throw new Error(`Refusing unusual database name ${JSON.stringify(name)}`)
  return `"${name}"`
}

/** Users (roles) made before the dashboard can have other names, such as vec-demo: hyphens and capitals too. */
const ROLE = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/

function roleIdent(name: string) {
  if (!ROLE.test(name)) throw new Error(`Refusing unusual database user name ${JSON.stringify(name)}`)
  return `"${name}"`
}

type Log = (line: string) => Promise<void>

/**
 * Creates (or brings up to date) a login role and a database it owns, with the extensions the backend's migrations
 * need. Other roles can't connect to it. Safe to run again: an existing role gets the given password, and an
 * existing database is reused only if this role owns it.
 */
export async function ensureTenantDatabase(clusterId: string, name: string, password: string, log: Log) {
  const q = ident(name)
  let client: pg.Client = await connect(clusterId)
  try {
    const lit = client.escapeLiteral(password)
    const role = await client.query('select 1 from pg_roles where rolname = $1', [name])
    if (role.rowCount) {
      await log(`Role ${name} exists; setting its password`)
      await client.query(`alter role ${q} with login password ${lit}`)
    } else {
      await log(`Creating role ${name}`)
      await client.query(`create role ${q} with login password ${lit} connection limit 20`)
    }
    // The admin user has to be a member to make the role a database owner.
    await client.query(`grant ${q} to current_user`).catch(() => {})

    const existing = await client.query<{owner: string}>(
      'select pg_get_userbyid(datdba) as owner from pg_database where datname = $1',
      [name],
    )
    if (existing.rowCount) {
      if (existing.rows[0]!.owner !== name)
        throw new Error(`Database ${name} already exists and belongs to ${existing.rows[0]!.owner}; not touching it`)
      await log(`Database ${name} exists and belongs to ${name}; reusing it`)
    } else {
      await log(`Creating database ${name}`)
      await client.query(`create database ${q} owner ${q}`)
    }
    await client.query(`revoke all on database ${q} from public`)
    await client.query(`grant connect, temporary on database ${q} to ${q}`)
  } finally {
    await client.end().catch(() => {})
  }

  // Extensions need the admin user on this cluster; the migrations' own CREATE EXTENSION IF NOT EXISTS then no-ops.
  client = await connect(clusterId, name)
  try {
    for (const ext of ['uuid-ossp', 'pg_trgm']) {
      await client.query(`create extension if not exists "${ext}"`)
    }
    await log('Extensions uuid-ossp and pg_trgm are installed')
  } finally {
    await client.end().catch(() => {})
  }
}

/** Drops a client's database and role. Open connections are closed first. Irreversible. */
export async function dropTenantDatabase(clusterId: string, name: string, log: Log) {
  const q = ident(name)
  const client = await connect(clusterId)
  try {
    const exists = await client.query('select 1 from pg_database where datname = $1', [name])
    if (exists.rowCount) {
      await client.query(`revoke connect on database ${q} from ${q}`).catch(() => {})
      await client.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1', [name])
      await client.query(`drop database ${q}`)
      await log(`Dropped database ${name}`)
    } else {
      await log(`Database ${name} doesn't exist`)
    }
    const role = await client.query('select 1 from pg_roles where rolname = $1', [name])
    if (role.rowCount) {
      await client.query(`drop role ${q}`)
      await log(`Dropped role ${name}`)
    }
  } finally {
    await client.end().catch(() => {})
  }
}

// ---- restores: the backup goes into an empty copy, which replaces the live database only once it's complete

async function terminate(client: pg.Client, name: string) {
  await client.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [name])
}

/** Drops one database (not its role), closing its connections first. No-op if it doesn't exist. */
export async function dropDatabase(clusterId: string, name: string, log: Log) {
  const q = ident(name)
  const client = await connect(clusterId)
  try {
    const exists = await client.query('select 1 from pg_database where datname = $1', [name])
    if (!exists.rowCount) return
    await terminate(client, name)
    await client.query(`drop database ${q}`)
    await log(`Dropped database ${name}`)
  } finally {
    await client.end().catch(() => {})
  }
}

/**
 * Creates `copy`, an empty database owned by `owner` (the client's role) with the same extensions and grants as the
 * live one, for a backup to be restored into. A leftover copy from an earlier attempt is dropped first.
 */
export async function createRestoreCopy(clusterId: string, owner: string, copy: string, log: Log) {
  const o = roleIdent(owner)
  const q = ident(copy)
  await dropDatabase(clusterId, copy, log)
  let client: pg.Client = await connect(clusterId)
  try {
    await client.query(`grant ${o} to current_user`).catch(() => {})
    await client.query(`create database ${q} owner ${o}`)
    await client.query(`revoke all on database ${q} from public`)
    await client.query(`grant connect, temporary on database ${q} to ${o}`)
    await log(`Created empty database ${copy}`)
  } finally {
    await client.end().catch(() => {})
  }
  client = await connect(clusterId, copy)
  try {
    for (const ext of ['uuid-ossp', 'pg_trgm']) await client.query(`create extension if not exists "${ext}"`)
  } finally {
    await client.end().catch(() => {})
  }
}

/**
 * Renames `live` to `old` and `copy` to `live`, so the restored copy takes the live database's name. Anything still
 * connected to the live database is disconnected first (the backend should already be stopped). If the second rename
 * fails, the first is undone.
 */
export async function swapInCopy(clusterId: string, live: string, copy: string, old: string, log: Log) {
  const [l, c, o] = [ident(live), ident(copy), ident(old)]
  const client = await connect(clusterId)
  try {
    const leftover = await client.query('select 1 from pg_database where datname = $1', [old])
    if (leftover.rowCount) {
      await terminate(client, old)
      await client.query(`drop database ${o}`)
    }
    for (let attempt = 1; ; attempt++) {
      await terminate(client, live)
      try {
        await client.query(`alter database ${l} rename to ${o}`)
        break
      } catch (e) {
        // Something reconnected between closing the connections and renaming: try again a couple of times.
        if (attempt >= 3 || !/being accessed by other users/.test((e as Error).message)) throw e
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    try {
      await terminate(client, copy)
      await client.query(`alter database ${c} rename to ${l}`)
    } catch (e) {
      await client.query(`alter database ${o} rename to ${l}`).catch(() => {})
      throw e
    }
    await log(`${copy} is now ${live}; the previous database is ${old} until the backend is back up`)
  } finally {
    await client.end().catch(() => {})
  }
}

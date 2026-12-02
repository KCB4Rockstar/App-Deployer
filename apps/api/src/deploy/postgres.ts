// A client's own database and role on a shared cluster, created and removed with the cluster's admin user.
import type pg from 'pg'
import {connect} from '../routers/clusters.ts'

/** Database and role names: what the dashboard generates (vec_<codename>), nothing a user can type freely. */
const NAME = /^[a-z][a-z0-9_]{1,62}$/

function ident(name: string) {
  if (!NAME.test(name)) throw new Error(`Refusing unusual database name ${JSON.stringify(name)}`)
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

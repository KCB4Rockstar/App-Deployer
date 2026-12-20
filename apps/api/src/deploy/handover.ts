// Moving the dashboard to a new place (Settings → Hosting): the new one is deployed as an app, gets this one's
// MASTER_KEY and BETTER_AUTH_SECRET, then this one sends it every table. The data goes as gzipped JSON sealed with the
// master key, so only a dashboard holding the same key can read it (or send it), and the new one takes it only while
// it's empty (no servers, no deployments). Both must run the same schema (the same migrations applied).
import {gunzipSync, gzipSync} from 'node:zlib'
import type {FastifyInstance} from 'fastify'
import {pool} from '../db/index.ts'
import {env} from '../env.ts'
import {masterKeyId, openWithMasterKey, sealWithMasterKey} from '../crypto.ts'

const MAX_AGE_MS = 15 * 60_000

export type HandoverInfo = {keyId: string; fresh: boolean; version: string; migrations: number}

/** The public tables in an order where every table comes after the ones it references. */
async function tablesInOrder(): Promise<string[]> {
  const tables = (await pool.query<{t: string}>(`select tablename t from pg_tables where schemaname = 'public' order by 1`)).rows.map((r) => r.t)
  const fks = (
    await pool.query<{a: string; b: string}>(
      `select c.relname a, f.relname b from pg_constraint k
         join pg_class c on c.oid = k.conrelid join pg_class f on f.oid = k.confrelid
         where k.contype = 'f' and k.connamespace = 'public'::regnamespace and k.conrelid <> k.confrelid`,
    )
  ).rows
  const order: string[] = []
  const left = new Set(tables)
  while (left.size) {
    const ready = [...left].filter((t) => !fks.some((f) => f.a === t && left.has(f.b)))
    if (!ready.length) throw new Error(`Tables reference each other in a loop: ${[...left].join(', ')}`)
    for (const t of ready) {
      order.push(t)
      left.delete(t)
    }
  }
  return order
}

async function migrationsApplied() {
  const r = await pool.query<{n: number}>(`select count(*)::int n from drizzle.__drizzle_migrations`)
  return r.rows[0]!.n
}

export async function handoverInfo(): Promise<HandoverInfo> {
  const r = await pool.query<{servers: number; deployments: number}>(
    `select (select count(*)::int from servers) servers, (select count(*)::int from deployments) deployments`,
  )
  return {
    keyId: masterKeyId(),
    fresh: r.rows[0]!.servers === 0 && r.rows[0]!.deployments === 0,
    version: env.APP_VERSION,
    migrations: await migrationsApplied(),
  }
}

/** Every table of this dashboard, sealed for a dashboard with the same master key. */
export async function exportData() {
  const tables: Record<string, unknown[]> = {}
  let rows = 0
  for (const t of await tablesInOrder()) {
    const r = await pool.query<{rows: unknown[]}>(`select coalesce(json_agg(x), '[]'::json) as rows from "${t}" x`)
    tables[t] = r.rows[0]!.rows
    rows += tables[t].length
  }
  const body = JSON.stringify({kind: 'app-deployer-handover', at: new Date().toISOString(), migrations: await migrationsApplied(), tables})
  return {sealed: sealWithMasterKey(gzipSync(body)), tables: Object.keys(tables).length, rows}
}

/** Replaces this (empty) dashboard's data with what another one sent. */
export async function importData(sealed: Buffer) {
  let data: {kind: string; at: string; migrations: number; tables: Record<string, unknown[]>}
  try {
    data = JSON.parse(gunzipSync(openWithMasterKey(sealed)).toString('utf8'))
  } catch {
    throw new HandoverError(403, "This can't be read with this dashboard's master key. Give it the sending dashboard's MASTER_KEY first.")
  }
  if (data.kind !== 'app-deployer-handover') throw new HandoverError(400, 'Not a handover')
  if (Date.now() - Date.parse(data.at) > MAX_AGE_MS) throw new HandoverError(400, 'This handover is too old; send it again')
  const info = await handoverInfo()
  if (!info.fresh) throw new HandoverError(409, 'This dashboard already has servers or deployments; it only takes a handover while empty')
  if (data.migrations !== info.migrations)
    throw new HandoverError(409, `Different schemas: the sender has ${data.migrations} migrations applied, this one ${info.migrations}. Run the same version on both.`)
  const order = await tablesInOrder()
  const extra = Object.keys(data.tables).filter((t) => !order.includes(t))
  if (extra.length) throw new HandoverError(409, `Tables this dashboard doesn't have: ${extra.join(', ')}`)

  const client = await pool.connect()
  let rows = 0
  try {
    await client.query('begin')
    await client.query(`truncate ${order.map((t) => `"${t}"`).join(', ')} cascade`)
    for (const t of order) {
      const list = data.tables[t] ?? []
      if (!list.length) continue
      await client.query(`insert into "${t}" select * from json_populate_recordset(null::"${t}", $1::json)`, [JSON.stringify(list)])
      rows += list.length
    }
    await client.query('commit')
  } catch (e) {
    await client.query('rollback').catch(() => {})
    throw e
  } finally {
    client.release()
  }
  return {tables: order.length, rows}
}

export class HandoverError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The receiving side: what it is (for the sender to check first), and taking the data. */
export function handoverRoutes(app: FastifyInstance) {
  app.get('/api/handover', async () => handoverInfo())
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', {parseAs: 'buffer', bodyLimit: 256 * 1024 * 1024}, (_req, body, done) => done(null, body))
    scope.post('/api/handover', {bodyLimit: 256 * 1024 * 1024}, async (req, reply) => {
      try {
        const r = await importData(req.body as Buffer)
        req.log.warn(r, 'took over the data of another dashboard')
        // Everything read at startup (settings, schedules, agents' state) comes from the new data after a restart.
        // In its image the container restarts by itself; from a checkout, restart it by hand.
        if (env.APP_VERSION) setTimeout(() => process.exit(0), 1000).unref()
        return {ok: true, ...r, restarting: !!env.APP_VERSION}
      } catch (e) {
        if (e instanceof HandoverError) return reply.code(e.status).send({ok: false, error: e.message})
        throw e
      }
    })
  })
}

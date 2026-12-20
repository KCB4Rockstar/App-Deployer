// A server's own Postgres, read through its agent (readPostgres, agents from 0.40.0): what the server page's Postgres
// card shows (version, connections against the limit, every database with its size and owner) and the long-running
// queries the Errors page records. Every deployment's database is on its server's own Postgres.
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {PostgresInfo, PostgresStatement} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {compareVersions} from '../agent/release.ts'
import {isConnected, runCommand} from '../agent/hub.ts'
import {localPort} from './appDeploy.ts'

export const POSTGRES_AGENT_SINCE = '0.40.0'
/** A query running longer than this is a slow one. */
export const SLOW_RUNNING_MS = 5_000

type Server = typeof schema.servers.$inferSelect

/** Whether the server has a Postgres of its own: set up by the dashboard, or holding databases its deployments use. */
export function hasPostgres(server: Server) {
  const step = server.inventory?.setup?.find((c) => c.step === 'postgres-local')
  return step?.state === 'done' || (server.inventory?.databases ?? []).some((d) => d.onMachine && !d.windows)
}

/** Why the server's Postgres can't be read now, or null when it can. */
export function postgresBlocker(server: Server) {
  if (!hasPostgres(server)) return `${server.name} has no Postgres of its own yet ("Postgres for apps" in its setup installs one).`
  if (!isConnected(server.id)) return `${server.name}'s agent isn't connected.`
  if (compareVersions(server.agentVersion ?? '0', POSTGRES_AGENT_SINCE) < 0)
    return `Reading Postgres needs agent ${POSTGRES_AGENT_SINCE} or later on ${server.name}. Update it above when it's safe to.`
  return null
}

export type ServerPostgres = {info: PostgresInfo; port: number; statements: PostgresStatement[] | null; statementsError: string | null}

/** Reads the server's Postgres. Throws with the agent's message if it can't. */
export async function readServerPostgres(server: Server): Promise<ServerPostgres> {
  const blocked = postgresBlocker(server)
  if (blocked) throw new Error(blocked)
  const port = localPort(server)
  const r = await runCommand(server.id, randomUUID(), 'readPostgres', {readPostgres: {port, slowMs: SLOW_RUNNING_MS}}, 45_000)
  if (!r.ok || !r.data?.postgres) throw new Error(r.error ?? 'The agent gave no answer')
  return {
    info: PostgresInfo.parse(JSON.parse(r.data.postgres)),
    port,
    statements: r.data.statements ? z.array(PostgresStatement).parse(JSON.parse(r.data.statements)) : null,
    statementsError: r.data.statementsError ?? null,
  }
}

/** The servers whose Postgres can be read now. */
export async function readableServers() {
  return (await db.select().from(schema.servers)).filter((s) => !postgresBlocker(s))
}

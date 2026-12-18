// The frp tunnel for local servers. Each tunnel row is one published name: https://<name>.<domain> to the front end and
// https://<name>api.<domain> to the backend, both on the local server. The server's agent runs one frpc (deployer-tunnel)
// with every tunnel of its server; applyTunnels sends it the full list each time anything changes.
import {and, asc, eq, ne} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import type {ApplyTunnel} from '@deployer/shared'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {startAgentTask} from '../agent/tasks.ts'
import {compareVersions} from '../agent/release.ts'
import type {Job} from './jobs.ts'
import {vecAppId} from '../apps.ts'

/** frp version agents install. Changing it reinstalls frpc on each local server at its next tunnel change. */
export const FRP_VERSION = '0.72.0'
export const TUNNEL_AGENT_SINCE = '0.10.0'
/** Where the local Caddy listens on a local server (see the agent's hostmode.go): the tunnel brings containers' traffic here. */
export const LOCAL_CADDY_PORT = 8090
/** Where a server's first client listens; later clients on the same server get the next pair up. */
export const FIRST_PORTS = {frontendPort: 1000, backendPort: 3015}

/** frps's default bind port. The server and domain have no default: they're set in Settings → Hosting → Tunnel. */
const DEFAULT_SERVER_PORT = 7000

export async function tunnelSettings() {
  const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'tunnel'))
  const get = (k: string) => {
    const r = rows.find((x) => x.key === k)
    return r ? decryptSecret(r.valueEnc) : null
  }
  return {
    server: get('server') ?? '',
    serverPort: Number(get('serverPort')) || DEFAULT_SERVER_PORT,
    domain: get('domain') ?? '',
    token: get('token'),
  }
}

/** Whether the frp tunnel can be used: a server, a domain and a token are all set. */
export const tunnelReady = (s: {server: string; domain: string; token: string | null}) => !!(s.server && s.domain && s.token)

const NOT_SET = 'Set the tunnel server, domain and token first (Settings → Hosting → Tunnel).'

export const tunnelHosts = (name: string, domain: string) => ({front: `${name}.${domain}`, api: `${name}api.${domain}`})

// frp publishes one checksums file per release; the agent checks the archive it downloads against the line for its
// architecture. Kept for a few hours.
let sums: {version: string; at: number; byName: Map<string, string>} | null = null

export async function frpArchiveSha256(arch: string) {
  if (!sums || sums.version !== FRP_VERSION || Date.now() - sums.at > 6 * 3600_000) {
    const url = `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_sha256_checksums.txt`
    const res = await fetch(url, {signal: AbortSignal.timeout(20_000)}).catch((e) => {
      throw new TRPCError({code: 'BAD_GATEWAY', message: `Couldn't read frp's checksums from GitHub: ${e}`})
    })
    if (!res.ok) throw new TRPCError({code: 'BAD_GATEWAY', message: `Couldn't read frp's checksums from GitHub: ${res.status}`})
    const byName = new Map<string, string>()
    for (const line of (await res.text()).split('\n')) {
      const [hash, file] = line.trim().split(/\s+/)
      if (hash && file && /^[0-9a-f]{64}$/.test(hash)) byName.set(file, hash)
    }
    sums = {version: FRP_VERSION, at: Date.now(), byName}
  }
  const sha = sums.byName.get(`frp_${FRP_VERSION}_linux_${arch}.tar.gz`)
  if (!sha) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `frp ${FRP_VERSION} has no Linux build for ${arch}`})
  return sha
}

/** The lowest free port pair on a server: 1000/3015, then 1001/3016… skipping any port another tunnel there uses. */
export async function nextPorts(serverId: string) {
  const rows = await db
    .select({f: schema.tunnels.frontendPort, b: schema.tunnels.backendPort})
    .from(schema.tunnels)
    .where(eq(schema.tunnels.serverId, serverId))
  const used = new Set(rows.flatMap((r) => [r.f, r.b]))
  for (let i = 0; i < 1000; i++) {
    const p = {frontendPort: FIRST_PORTS.frontendPort + i, backendPort: FIRST_PORTS.backendPort + i}
    if (!used.has(p.frontendPort) && !used.has(p.backendPort)) return p
  }
  throw new TRPCError({code: 'CONFLICT', message: 'No free ports'})
}

/**
 * A name another tunnel's API host would collide with: "acmeapi" can't sit next to "acme", since acme's API is
 * already https://acmeapi.<domain>. Returns the clashing name, or null.
 */
export async function nameClash(name: string, exceptId?: string) {
  const rows = await db.select({id: schema.tunnels.id, name: schema.tunnels.name}).from(schema.tunnels)
  for (const r of rows) {
    if (r.id === exceptId) continue
    if (r.name === name || r.name === `${name}api` || `${r.name}api` === name) return r.name
  }
  return null
}

/**
 * Sends the server's agent every tunnel it should publish, as a task. `adopt` lists hand-installed units to stop first
 * (their names are moving to deployer-tunnel).
 */
export async function applyTunnels(serverId: string, opts: {adopt?: string[]; requestedBy: string}) {
  const [server] = await db
    .select({facts: schema.servers.facts, agentVersion: schema.servers.agentVersion, kind: schema.servers.kind})
    .from(schema.servers)
    .where(eq(schema.servers.id, serverId))
  if (!server) throw new TRPCError({code: 'NOT_FOUND'})
  if (!server.agentVersion || compareVersions(server.agentVersion, TUNNEL_AGENT_SINCE) < 0)
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: `The tunnel needs agent ${TUNNEL_AGENT_SINCE} or later on this server. Update its agent first.`})
  if (server.facts?.arch !== 'amd64' && server.facts?.arch !== 'arm64')
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: `No frp build for ${server.facts?.arch ?? 'this architecture'}`})
  const settings = await tunnelSettings()
  if (!tunnelReady(settings)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: NOT_SET})

  const spec = await tunnelSpec(serverId, server.facts.arch, settings, opts.adopt ?? [])
  return startAgentTask({
    serverId,
    kind: 'tunnel',
    command: 'applyTunnel',
    args: {applyTunnel: spec},
    stored: {applyTunnel: {...spec, token: '(hidden)'}},
    requestedBy: opts.requestedBy,
  })
}

/**
 * Hostnames of other apps' services on a server that sit right under the tunnel's domain (lpr-guesthouse.<domain>):
 * the tunnel publishes each to the local Caddy, which routes it by hostname like VEC's.
 */
export async function appTunnelNames(serverId: string, domain: string) {
  const rows = await db
    .select({hostnames: schema.deploymentComponents.hostnames})
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .where(and(eq(schema.deployments.serverId, serverId), ne(schema.deployments.appId, await vecAppId())))
  const names = rows.flatMap((r) => r.hostnames).filter((h) => h.endsWith('.' + domain)).map((h) => h.slice(0, -(domain.length + 1)))
  return [...new Set(names.filter((n) => /^[a-z0-9-]{1,63}$/.test(n)))].sort()
}

/** Everything a server's frpc should publish: each tunnel's front end and API, to its ports or to the local Caddy, and other apps' services. */
export async function tunnelSpec(serverId: string, arch: string, settings: Awaited<ReturnType<typeof tunnelSettings>>, adopt: string[] = []): Promise<ApplyTunnel> {
  const rows = await db.select().from(schema.tunnels).where(eq(schema.tunnels.serverId, serverId)).orderBy(asc(schema.tunnels.name))
  const apps = await appTunnelNames(serverId, settings.domain)
  return {
    frpcVersion: FRP_VERSION,
    sha256: await frpArchiveSha256(arch),
    server: settings.server,
    serverPort: settings.serverPort,
    token: settings.token!,
    proxies: rows.flatMap((t) => [
      {name: `${t.name}-web`, subdomain: t.name, localPort: t.viaCaddy ? LOCAL_CADDY_PORT : t.frontendPort},
      {name: `${t.name}-api`, subdomain: `${t.name}api`, localPort: t.viaCaddy ? LOCAL_CADDY_PORT : t.backendPort},
    ]).concat(apps.map((n) => ({name: `${n}-app`, subdomain: n, localPort: LOCAL_CADDY_PORT}))),
    adopt,
  }
}

/**
 * Sends a server's tunnel list from inside a job (a migration), waiting for frpc to take it. The job's log shows it;
 * the token isn't logged.
 */
export async function applyTunnelsInJob(job: Job, serverId: string) {
  const [server] = await db.select({facts: schema.servers.facts}).from(schema.servers).where(eq(schema.servers.id, serverId))
  const settings = await tunnelSettings()
  if (!tunnelReady(settings)) throw new Error(NOT_SET)
  if (server?.facts?.arch !== 'amd64' && server?.facts?.arch !== 'arm64') throw new Error(`No frp build for ${server?.facts?.arch ?? 'this architecture'}`)
  const spec = await tunnelSpec(serverId, server.facts.arch, settings)
  await job.agentOn(serverId, 'applyTunnel', {applyTunnel: spec}, 5 * 60_000)
  for (const p of spec.proxies) await job.log(`Tunnel ${p.subdomain} → 127.0.0.1:${p.localPort}`)
}

/** Tunnel rows of one server with their client's codename. */
export function serverTunnels(serverId: string) {
  return db
    .select({
      id: schema.tunnels.id,
      name: schema.tunnels.name,
      frontendPort: schema.tunnels.frontendPort,
      backendPort: schema.tunnels.backendPort,
      client: schema.clients.codename,
      createdAt: schema.tunnels.createdAt,
      createdBy: schema.tunnels.createdBy,
    })
    .from(schema.tunnels)
    .leftJoin(schema.clients, eq(schema.clients.id, schema.tunnels.clientId))
    .where(eq(schema.tunnels.serverId, serverId))
    .orderBy(asc(schema.tunnels.frontendPort))
}

export async function clientIdFor(codename: string | undefined | null) {
  if (!codename) return null
  const [c] = await db.select({id: schema.clients.id}).from(schema.clients).where(eq(schema.clients.codename, codename))
  if (!c) throw new TRPCError({code: 'NOT_FOUND', message: `No client ${codename}`})
  return c.id
}

export async function portTaken(serverId: string, ports: number[], exceptId?: string) {
  const rows = await db
    .select({id: schema.tunnels.id, name: schema.tunnels.name, f: schema.tunnels.frontendPort, b: schema.tunnels.backendPort})
    .from(schema.tunnels)
    .where(and(eq(schema.tunnels.serverId, serverId)))
  for (const r of rows) {
    if (r.id === exceptId) continue
    const hit = ports.find((p) => p === r.f || p === r.b)
    if (hit) return {port: hit, name: r.name}
  }
  return null
}

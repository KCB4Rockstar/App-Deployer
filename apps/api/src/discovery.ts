// Phase 1: builds the client list from what already exists, changing nothing. DNS says which hostnames exist and
// which server they point at; nginx on that server says which port or folder serves each hostname; pm2 says which
// process listens on that port and whether it's healthy. Anything that doesn't line up is reported as an issue.
import {parseManagedHostname, type NginxSite, type Pm2Process} from '@deployer/shared'

export type DnsRecord = {type: string; name: string; data: string}
export type DiscoveryServer = {
  id: string
  name: string
  publicIp: string | null
  nginx: NginxSite[] | null // null = no inventory yet
  pm2: Pm2Process[] | null
}
export type DiscoveryComponent = {key: string; defaultPrefix: string}
/** A hostname a dashboard deployment serves (through Caddy, not nginx). */
export type ManagedHost = {hostname: string; serverId: string; codename: string; status: string}

export type HostnameRow = {
  hostname: string
  prefix: string
  componentKey: string | null
  dns: {type: string; data: string}
  serverId: string | null
  nginx: {file: string; proxyPass: string | null; root: string | null; ssl: boolean} | null
  pm2: {name: string; status: string; restarts: number; memoryBytes: number; nodeVersion: string | null} | null
  /** Served by a dashboard deployment on this server, with that deployment's status. */
  managed: {status: string} | null
  /** False for an old copy: an nginx site on a server the hostname's DNS no longer points at (e.g. after a migration). */
  live: boolean
  issues: string[]
}

export type DiscoveredClient = {
  codename: string
  /** Servers the client's DNS points at. */
  serverIds: string[]
  /** Servers that still have an nginx site for the client but no longer get its traffic. */
  oldServerIds: string[]
  hostnames: HostnameRow[]
}

export type DiscoveryResult = {
  clients: DiscoveredClient[]
  /** nginx server_names on a server with no DNS record pointing there. */
  nginxWithoutDns: {serverId: string; hostname: string; file: string}[]
  /** pm2 processes that no nginx site proxies to. */
  pm2WithoutSite: {serverId: string; name: string; status: string; port: number | null}[]
  /** Records in the zone that don't follow <prefix>.<codename>.<domain>. */
  otherRecords: DnsRecord[]
}

export function portOf(proxyPass: string | null): number | null {
  const m = proxyPass?.match(/:(\d{2,5})(\/|$)/)
  return m ? Number(m[1]) : null
}

/**
 * The pm2 process behind a site: the one listening on its port. A stopped (or crashed-out) process listens on nothing,
 * so its port isn't known; then it's the one without a port named after the client (chtl, chtl-backend) or run from
 * its folder (/root/vec-chtl-backend).
 */
export function procFor(pm2: Pm2Process[] | null | undefined, port: number, codename: string): Pm2Process | undefined {
  const byPort = pm2?.find((p) => p.port === port)
  if (byPort) return byPort
  const names = new Set([codename, `${codename}-backend`, `vec-${codename}-backend`, `vec-${codename}`])
  const folder = (cwd: string | null) => (cwd ?? '').replace(/[\/]+$/, '').split(/[\/]/).pop() ?? ''
  const matches = (pm2 ?? []).filter((p) => p.port === null && (names.has(p.name) || names.has(folder(p.cwd))))
  return matches.length === 1 ? matches[0] : undefined
}

export function discover(
  baseDomain: string,
  records: DnsRecord[],
  servers: DiscoveryServer[],
  components: DiscoveryComponent[],
  managed: ManagedHost[] = [],
): DiscoveryResult {
  const managedOn = (host: string, serverId: string) =>
    managed.find((m) => m.hostname.toLowerCase() === host && m.serverId === serverId) ?? null
  const fqdn = (name: string) => (name === '@' ? baseDomain : `${name}.${baseDomain}`).toLowerCase()
  const byIp = new Map(servers.filter((s) => s.publicIp).map((s) => [s.publicIp!, s]))
  const byPrefix = new Map(components.map((c) => [c.defaultPrefix, c.key]))
  const clients = new Map<string, DiscoveredClient>()
  const otherRecords: DnsRecord[] = []
  const dnsHostsByServer = new Map<string, Set<string>>()
  const usedPorts = new Map<string, Set<number>>()
  const dnsServerOf = new Map<string, string>() // hostname -> the server its DNS points at

  const pm2Row = (proc: Pm2Process): HostnameRow['pm2'] => ({
    name: proc.name,
    status: proc.status,
    restarts: proc.restarts,
    memoryBytes: proc.memoryBytes,
    nodeVersion: proc.nodeVersion,
  })
  // Processes matched to a site without a port (stopped ones), so they aren't listed as having no site too.
  const usedProcs = new Set<string>()
  const useProc = (serverId: string, p: Pm2Process) => usedProcs.add(`${serverId}:${p.pmId}:${p.name}`)
  const usePort = (serverId: string, port: number) => {
    if (!usedPorts.has(serverId)) usedPorts.set(serverId, new Set())
    usedPorts.get(serverId)!.add(port)
  }

  // CNAMEs inside the zone point at other names in the zone; resolve them to the A record they end at.
  const aByHost = new Map(records.filter((r) => r.type === 'A').map((r) => [fqdn(r.name), r.data]))
  const resolveIp = (r: DnsRecord): string | null => {
    if (r.type === 'A') return r.data
    if (r.type === 'CNAME') return aByHost.get(r.data.toLowerCase().replace(/\.$/, '')) ?? null
    return null
  }

  for (const r of records) {
    if (r.type !== 'A' && r.type !== 'CNAME') continue
    const host = fqdn(r.name)
    const parsed = parseManagedHostname(host, baseDomain)
    if (!parsed) {
      otherRecords.push(r)
      continue
    }
    const issues: string[] = []
    const ip = resolveIp(r)
    const server = ip ? byIp.get(ip) : undefined
    if (!server) issues.push(ip ? `points at ${ip}, which isn't a registered server` : 'CNAME target not found')

    let nginx: HostnameRow['nginx'] = null
    let pm2: HostnameRow['pm2'] = null
    const deployed = server ? managedOn(host, server.id) : null
    if (server) {
      dnsServerOf.set(host, server.id)
      if (!dnsHostsByServer.has(server.id)) dnsHostsByServer.set(server.id, new Set())
      dnsHostsByServer.get(server.id)!.add(host)
      if (deployed) {
        // Caddy serves it from the deployment's container or files; nginx and pm2 aren't involved.
      } else if (server.nginx === null) issues.push('no inventory from this server yet')
      else {
        const sites = server.nginx.filter((s) => s.serverNames.some((n) => n.toLowerCase() === host))
        // Prefer the TLS block when certbot split the site into :80 redirect + :443.
        const site = sites.find((s) => s.ssl) ?? sites[0]
        if (!site) issues.push('no nginx site for this hostname')
        else {
          nginx = {file: site.file, proxyPass: site.proxyPass, root: site.root, ssl: site.ssl}
          if (!site.ssl) issues.push('nginx site has no TLS')
          const port = portOf(site.proxyPass)
          if (port !== null) {
            usePort(server.id, port)
            const proc = procFor(server.pm2, port, parsed.codename)
            if (proc) {
              useProc(server.id, proc)
              pm2 = pm2Row(proc)
              if (proc.status !== 'online') issues.push(`pm2 process ${proc.name} is ${proc.status}`)
            } else if (server.pm2 !== null) issues.push(`no pm2 process on port ${port}`)
          }
        }
      }
    }

    const client = clients.get(parsed.codename) ?? {codename: parsed.codename, serverIds: [], oldServerIds: [], hostnames: []}
    if (server && !client.serverIds.includes(server.id)) client.serverIds.push(server.id)
    client.hostnames.push({
      hostname: host,
      prefix: parsed.prefix,
      componentKey: byPrefix.get(parsed.prefix) ?? null,
      dns: {type: r.type, data: r.data},
      serverId: server?.id ?? null,
      nginx,
      pm2,
      managed: deployed ? {status: deployed.status} : null,
      live: true,
      issues,
    })
    clients.set(parsed.codename, client)
  }

  // Old copies: a client's nginx site on a server its DNS doesn't point at any more, such as the stopped pm2 app
  // left on the old server after a migration. Shown with the client rather than as a stray site.
  const oldCopies = new Set<string>() // serverId + hostname
  for (const s of servers) {
    for (const host of new Set((s.nginx ?? []).flatMap((x) => x.serverNames.map((n) => n.toLowerCase())))) {
      const live = dnsServerOf.get(host)
      const parsed = parseManagedHostname(host, baseDomain)
      const client = parsed ? clients.get(parsed.codename) : undefined
      if (!live || live === s.id || !parsed || !client) continue
      const sites = s.nginx!.filter((x) => x.serverNames.some((n) => n.toLowerCase() === host))
      const site = sites.find((x) => x.ssl) ?? sites[0]!
      const port = portOf(site.proxyPass)
      if (port !== null) usePort(s.id, port)
      const proc = port !== null ? procFor(s.pm2, port, parsed.codename) : undefined
      if (proc) useProc(s.id, proc)
      oldCopies.add(s.id + host)
      if (!client.oldServerIds.includes(s.id)) client.oldServerIds.push(s.id)
      client.hostnames.push({
        hostname: host,
        prefix: parsed.prefix,
        componentKey: byPrefix.get(parsed.prefix) ?? null,
        dns: {type: 'A', data: ''},
        serverId: s.id,
        nginx: {file: site.file, proxyPass: site.proxyPass, root: site.root, ssl: site.ssl},
        pm2: proc ? pm2Row(proc) : null,
        managed: null,
        live: false,
        issues: [],
      })
    }
  }

  const nginxWithoutDns: DiscoveryResult['nginxWithoutDns'] = []
  const pm2WithoutSite: DiscoveryResult['pm2WithoutSite'] = []
  for (const s of servers) {
    const known = dnsHostsByServer.get(s.id) ?? new Set()
    for (const site of s.nginx ?? []) {
      for (const name of site.serverNames) {
        const n = name.toLowerCase()
        if (n === '_' || n === 'localhost' || known.has(n) || oldCopies.has(s.id + n)) continue
        if (!nginxWithoutDns.some((x) => x.serverId === s.id && x.hostname === n))
          nginxWithoutDns.push({serverId: s.id, hostname: n, file: site.file})
      }
    }
    // Ports proxied by any nginx site on the server, including sites for custom (non-varion.one) domains.
    const proxied = new Set([...(usedPorts.get(s.id) ?? []), ...(s.nginx ?? []).map((x) => portOf(x.proxyPass))])
    for (const p of s.pm2 ?? []) {
      if (usedProcs.has(`${s.id}:${p.pmId}:${p.name}`)) continue
      if (p.port === null || !proxied.has(p.port)) pm2WithoutSite.push({serverId: s.id, name: p.name, status: p.status, port: p.port})
    }
  }

  // A client spread over more than one server is unusual enough to call out.
  for (const c of clients.values()) {
    if (c.serverIds.length > 1) for (const h of c.hostnames) h.issues.push('client is split across servers')
    c.hostnames.sort((a, b) => Number(b.live) - Number(a.live) || a.prefix.localeCompare(b.prefix))
  }

  return {
    clients: [...clients.values()].sort((a, b) => a.codename.localeCompare(b.codename)),
    nginxWithoutDns,
    pm2WithoutSite,
    otherRecords,
  }
}

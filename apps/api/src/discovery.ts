// Phase 1: builds the client list from what already exists, changing nothing. DNS says which hostnames exist and
// which server they point at; nginx on that server says which port or folder serves each hostname; pm2 says which
// process listens on that port and whether it's healthy. Anything that doesn't line up is reported as an issue.
import {parseManagedHostname, type NginxSite, type Pm2Process} from '@vec/shared'

export type DnsRecord = {type: string; name: string; data: string}
export type DiscoveryServer = {
  id: string
  name: string
  publicIp: string | null
  nginx: NginxSite[] | null // null = no inventory yet
  pm2: Pm2Process[] | null
}
export type DiscoveryComponent = {key: string; defaultPrefix: string}

export type HostnameRow = {
  hostname: string
  prefix: string
  componentKey: string | null
  dns: {type: string; data: string}
  serverId: string | null
  nginx: {file: string; proxyPass: string | null; root: string | null; ssl: boolean} | null
  pm2: {name: string; status: string; restarts: number; memoryBytes: number; nodeVersion: string | null} | null
  issues: string[]
}

export type DiscoveredClient = {codename: string; serverIds: string[]; hostnames: HostnameRow[]}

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

export function discover(
  baseDomain: string,
  records: DnsRecord[],
  servers: DiscoveryServer[],
  components: DiscoveryComponent[],
): DiscoveryResult {
  const fqdn = (name: string) => (name === '@' ? baseDomain : `${name}.${baseDomain}`).toLowerCase()
  const byIp = new Map(servers.filter((s) => s.publicIp).map((s) => [s.publicIp!, s]))
  const byPrefix = new Map(components.map((c) => [c.defaultPrefix, c.key]))
  const clients = new Map<string, DiscoveredClient>()
  const otherRecords: DnsRecord[] = []
  const dnsHostsByServer = new Map<string, Set<string>>()
  const usedPorts = new Map<string, Set<number>>()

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
    if (server) {
      if (!dnsHostsByServer.has(server.id)) dnsHostsByServer.set(server.id, new Set())
      dnsHostsByServer.get(server.id)!.add(host)
      if (server.nginx === null) issues.push('no inventory from this server yet')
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
            if (!usedPorts.has(server.id)) usedPorts.set(server.id, new Set())
            usedPorts.get(server.id)!.add(port)
            const proc = server.pm2?.find((p) => p.port === port)
            if (proc) {
              pm2 = {
                name: proc.name,
                status: proc.status,
                restarts: proc.restarts,
                memoryBytes: proc.memoryBytes,
                nodeVersion: proc.nodeVersion,
              }
              if (proc.status !== 'online') issues.push(`pm2 process ${proc.name} is ${proc.status}`)
            } else if (server.pm2 !== null) issues.push(`no pm2 process on port ${port}`)
          }
        }
      }
    }

    const client = clients.get(parsed.codename) ?? {codename: parsed.codename, serverIds: [], hostnames: []}
    if (server && !client.serverIds.includes(server.id)) client.serverIds.push(server.id)
    client.hostnames.push({
      hostname: host,
      prefix: parsed.prefix,
      componentKey: byPrefix.get(parsed.prefix) ?? null,
      dns: {type: r.type, data: r.data},
      serverId: server?.id ?? null,
      nginx,
      pm2,
      issues,
    })
    clients.set(parsed.codename, client)
  }

  const nginxWithoutDns: DiscoveryResult['nginxWithoutDns'] = []
  const pm2WithoutSite: DiscoveryResult['pm2WithoutSite'] = []
  for (const s of servers) {
    const known = dnsHostsByServer.get(s.id) ?? new Set()
    for (const site of s.nginx ?? []) {
      for (const name of site.serverNames) {
        const n = name.toLowerCase()
        if (n === '_' || n === 'localhost' || known.has(n)) continue
        if (!nginxWithoutDns.some((x) => x.serverId === s.id && x.hostname === n))
          nginxWithoutDns.push({serverId: s.id, hostname: n, file: site.file})
      }
    }
    // Ports proxied by any nginx site on the server, including sites for custom (non-varion.one) domains.
    const proxied = new Set([...(usedPorts.get(s.id) ?? []), ...(s.nginx ?? []).map((x) => portOf(x.proxyPass))])
    for (const p of s.pm2 ?? []) {
      if (p.port === null || !proxied.has(p.port)) pm2WithoutSite.push({serverId: s.id, name: p.name, status: p.status, port: p.port})
    }
  }

  // A client spread over more than one server is unusual enough to call out.
  for (const c of clients.values()) {
    if (c.serverIds.length > 1) for (const h of c.hostnames) h.issues.push('client is split across servers')
    c.hostnames.sort((a, b) => a.prefix.localeCompare(b.prefix))
  }

  return {
    clients: [...clients.values()].sort((a, b) => a.codename.localeCompare(b.codename)),
    nginxWithoutDns,
    pm2WithoutSite,
    otherRecords,
  }
}

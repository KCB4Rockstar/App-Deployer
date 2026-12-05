// Minimal DigitalOcean API client: only what the dashboard uses. Every call takes the decrypted token explicitly,
// so tokens never live in module state.
const API = 'https://api.digitalocean.com/v2'

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(API + path, {
    ...init,
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers},
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`DigitalOcean ${init.method ?? 'GET'} ${path}: ${res.status} ${body.slice(0, 200)}`)
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

/** Follows DO's `links.pages.next` until every page is read. */
async function all<T>(token: string, path: string, key: string): Promise<T[]> {
  const out: T[] = []
  let next: string | null = path + (path.includes('?') ? '&' : '?') + 'per_page=200'
  while (next) {
    const page: Record<string, unknown> & {links?: {pages?: {next?: string}}} = await call(token, next)
    out.push(...((page[key] as T[]) ?? []))
    const n = page.links?.pages?.next
    next = n ? n.replace(API, '') : null
  }
  return out
}

export type DoAccount = {email: string; status: string; team?: {name: string}}
export type DoDroplet = {
  id: number
  name: string
  status: string
  region: {slug: string}
  size_slug: string
  networks: {v4: {ip_address: string; type: 'public' | 'private'}[]}
  tags: string[]
}
export type DoDatabase = {
  id: string
  name: string
  engine: string
  version: string
  region: string
  status: string
  num_nodes: number
  size: string
  connection: {host: string; port: number; user: string; database: string; ssl: boolean}
  private_connection?: {host: string; port: number}
}
export type DoRecord = {id: number; type: string; name: string; data: string; ttl: number}

export const digitalocean = {
  account: (token: string) => call<{account: DoAccount}>(token, '/account').then((r) => r.account),
  droplets: (token: string) => all<DoDroplet>(token, '/droplets', 'droplets'),
  databases: (token: string) => all<DoDatabase>(token, '/databases', 'databases'),
  /** One cluster, with its disk size (storage_size_mib; the plan's own unless extra storage was added). */
  database: (token: string, id: string) =>
    call<{database: DoDatabase & {storage_size_mib?: number}}>(token, `/databases/${encodeURIComponent(id)}`).then((r) => r.database),
  domains: (token: string) => all<{name: string}>(token, '/domains', 'domains'),
  records: (token: string, domain: string) =>
    all<DoRecord>(token, `/domains/${encodeURIComponent(domain)}/records`, 'domain_records'),
}

export function publicIpv4(d: DoDroplet): string | null {
  return d.networks.v4.find((n) => n.type === 'public')?.ip_address ?? null
}

export type DoFirewallRule = {type: 'ip_addr' | 'droplet' | 'k8s' | 'tag' | 'app'; value: string; uuid?: string; cluster_uuid?: string}

/** Writes. Kept apart from the read-only calls above so they're easy to find and review. */
export const digitaloceanWrite = {
  /** A database cluster's trusted sources. PUT replaces the whole list, so callers always send the full set. */
  firewall: (token: string, dbId: string) =>
    call<{rules: DoFirewallRule[]}>(token, `/databases/${encodeURIComponent(dbId)}/firewall`).then((r) => r.rules ?? []),
  setFirewall: (token: string, dbId: string, rules: DoFirewallRule[]) =>
    call<void>(token, `/databases/${encodeURIComponent(dbId)}/firewall`, {
      method: 'PUT',
      body: JSON.stringify({rules: rules.map(({type, value}) => ({type, value}))}),
    }),
  createRecord: (token: string, domain: string, record: {type: 'A'; name: string; data: string; ttl: number}) =>
    call<{domain_record: DoRecord}>(token, `/domains/${encodeURIComponent(domain)}/records`, {
      method: 'POST',
      body: JSON.stringify(record),
    }).then((r) => r.domain_record),
  /** Changes an existing record's target and/or TTL. */
  updateRecord: (token: string, domain: string, id: number, change: {data?: string; ttl?: number}) =>
    call<{domain_record: DoRecord}>(token, `/domains/${encodeURIComponent(domain)}/records/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(change),
    }).then((r) => r.domain_record),
  deleteRecord: (token: string, domain: string, id: number) =>
    call<void>(token, `/domains/${encodeURIComponent(domain)}/records/${id}`, {method: 'DELETE'}),
}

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
  domains: (token: string) => all<{name: string}>(token, '/domains', 'domains'),
  records: (token: string, domain: string) =>
    all<DoRecord>(token, `/domains/${encodeURIComponent(domain)}/records`, 'domain_records'),
}

export function publicIpv4(d: DoDroplet): string | null {
  return d.networks.v4.find((n) => n.type === 'public')?.ip_address ?? null
}

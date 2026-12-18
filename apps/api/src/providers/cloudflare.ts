// Minimal Cloudflare API client: only what the dashboard uses (zones and DNS records for now; tunnels and R2 come
// later). Every call takes the decrypted API token explicitly, so tokens never live in module state.
//
// The token needs Zone → DNS → Edit (and Zone → Zone → Read) on the zones the dashboard manages.
import {createHash} from 'node:crypto'

const API = 'https://api.cloudflare.com/client/v4'

type Envelope<T> = {
  success: boolean
  errors?: {code: number; message: string}[]
  result: T
  result_info?: {page: number; per_page: number; total_pages: number; count: number; total_count: number}
}

export class CloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<Envelope<T>> {
  const res = await fetch(API + path, {
    ...init,
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers},
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => null)) as Envelope<T> | null
  if (!res.ok || !body?.success) {
    const why = body?.errors?.map((e) => `${e.message} (${e.code})`).join('; ') || `${res.status}`
    throw new CloudflareError(`Cloudflare ${init.method ?? 'GET'} ${path.split('?')[0]}: ${why}`, res.status)
  }
  return body
}

/** Reads every page of a list endpoint. */
async function all<T>(token: string, path: string, perPage = 100): Promise<T[]> {
  const out: T[] = []
  for (let page = 1; ; page++) {
    const r = await call<T[]>(token, `${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`)
    out.push(...r.result)
    if (!r.result_info || page >= r.result_info.total_pages) return out
  }
}

export type CfZone = {id: string; name: string; status: string; account: {id: string; name: string}}
/** `name` is the full hostname, `content` the target. TTL 1 means automatic (always so for proxied records). */
export type CfRecord = {id: string; type: string; name: string; content: string; ttl: number; proxied: boolean; comment?: string | null}
export type CfRecordInput = {type: 'A' | 'AAAA' | 'CNAME' | 'TXT'; name: string; content: string; ttl: number; proxied?: boolean; comment?: string}

// Zone ids by token (hashed) and name: zones are looked up by name on every record call otherwise.
const zoneIds = new Map<string, string>()

export const cloudflare = {
  /** Checks a token works and returns its zones (the token must be able to read them). */
  verify: async (token: string) => {
    const v = await call<{status: string}>(token, '/user/tokens/verify').catch(() => null)
    if (v && v.result.status !== 'active') throw new CloudflareError(`The token is ${v.result.status}`, 401)
    return all<CfZone>(token, '/zones')
  },
  zones: (token: string) => all<CfZone>(token, '/zones'),
  /**
   * The id of the zone `domain` is in: the zone itself, or the closest one above it. A dashboard zone can be a
   * subdomain such as apps.fellaguy.in, whose records live in Cloudflare's fellaguy.in zone.
   */
  zoneId: async (token: string, domain: string) => {
    const key = `${createHash('sha256').update(token).digest('hex').slice(0, 16)}:${domain}`
    const hit = zoneIds.get(key)
    if (hit) return hit
    const labels = domain.split('.')
    for (let i = 0; i < labels.length - 1; i++) {
      const name = labels.slice(i).join('.')
      const z = (await call<CfZone[]>(token, `/zones?name=${encodeURIComponent(name)}`)).result.find((z) => z.name === name)
      if (z) {
        zoneIds.set(key, z.id)
        return z.id
      }
    }
    throw new CloudflareError(`${domain} isn't a zone this Cloudflare token can see, or under one`, 404)
  },
  /** Records at `domain` and below it (all of the zone's when `domain` is the zone itself). */
  records: async (token: string, domain: string) =>
    (await all<CfRecord>(token, `/zones/${await cloudflare.zoneId(token, domain)}/dns_records`, 500)).filter(
      (r) => r.name === domain || r.name.endsWith('.' + domain),
    ),
}

/** Writes. Kept apart from the read-only calls above so they're easy to find and review. */
export const cloudflareWrite = {
  createRecord: async (token: string, domain: string, record: CfRecordInput) =>
    (await call<CfRecord>(token, `/zones/${await cloudflare.zoneId(token, domain)}/dns_records`, {method: 'POST', body: JSON.stringify(record)})).result,
  updateRecord: async (token: string, domain: string, id: string, change: Partial<CfRecordInput>) =>
    (
      await call<CfRecord>(token, `/zones/${await cloudflare.zoneId(token, domain)}/dns_records/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(change),
      })
    ).result,
  deleteRecord: async (token: string, domain: string, id: string) => {
    await call<{id: string}>(token, `/zones/${await cloudflare.zoneId(token, domain)}/dns_records/${encodeURIComponent(id)}`, {method: 'DELETE'})
  },
}

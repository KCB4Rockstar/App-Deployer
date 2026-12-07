// Settings shared by every deployment (Settings → Deploy) and the GHCR pull credentials.
import {and, eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'

/** Values every backend needs that are the same for all clients. Shown on the Settings page even before they're set. */
export const KNOWN_SHARED: {key: string; secret: boolean; about: string}[] = [
  {key: 'DEV1_PWD', secret: true, about: 'Password of the first developer account the seeders create.'},
  {key: 'DEV2_PWD', secret: true, about: 'Password of the second developer account.'},
  {key: 'IMAGE_CDN_BASE_URL', secret: false, about: 'Base URL product and category images are served from.'},
  {key: 'IMAGE_CDN_PRODUCT_PREFIX', secret: false, about: 'Folder for product images.'},
  {key: 'IMAGE_CDN_CATEGORY_PREFIX', secret: false, about: 'Folder for category images.'},
  {key: 'IMAGE_CDN_BUCKETNAME', secret: false, about: 'Spaces/S3 bucket for images.'},
  {key: 'ACCESS_KEY_ID', secret: true, about: 'Spaces/S3 access key.'},
  {key: 'SECRET_ACCESS_KEY', secret: true, about: 'Spaces/S3 secret key.'},
  {key: 'OPENAI_API_KEY', secret: true, about: 'Used by AI features.'},
  {key: 'ECOM_ENRICH_ENABLED', secret: false, about: 'Content Studio (AI product descriptions, photos and brand logos for the online store): "true" turns it on. Needs Node 18+ in the backend image.'},
  {key: 'ANTHROPIC_API_KEY', secret: true, about: 'Claude API key Content Studio uses.'},
  {key: 'ECOM_AI_MODEL', secret: false, about: 'Claude model Content Studio uses (the backend defaults to claude-opus-5-5).'},
  {key: 'ECOM_AI_WEB_SEARCH_COST', secret: false, about: 'USD per web search, for Content Studio\'s spend against its monthly budget (the backend defaults to 0.01).'},
  {key: 'ECOM_AI_PRICE_IN', secret: false, about: 'USD per million input tokens, for a model the backend has no price for.'},
  {key: 'ECOM_AI_PRICE_OUT', secret: false, about: 'USD per million output tokens, for a model the backend has no price for.'},
  {key: 'VEC_TIMEZONE', secret: false, about: "Time zone printouts, reports and receipts show times in (an IANA name: America/Port_of_Spain, America/Guyana). The backend defaults to America/Port_of_Spain. Set it on a client's own settings for one in another country."},
  {key: 'VEC_LOCALE', secret: false, about: "How dates and money are written (en-TT: 07/12/2026; en-GY; en-US: 12/7/2026). The backend defaults to en-TT. Per client, like VEC_TIMEZONE."},
  {key: 'VEC_CURRENCY', secret: false, about: "Currency amounts are formatted in (TTD, GYD, USD). The backend defaults to TTD. Per client, like VEC_TIMEZONE."},
]

/** Keys the dashboard sets per deployment; a shared value can't override them. */
export const MANAGED_KEYS = new Set([
  'DB2_HOST',
  'DB2_PORT',
  'DB2_DATABASE',
  'DB2_USERNAME',
  'DB2_PASSWORD',
  'DB2_SSL',
  'ACCESS_TOKEN_SECRET',
  'MEILI_HOST',
  'SEARCHKEY',
  'SEARCH_INDEX_NAME',
  'ADMIN_URI',
  'CORS_ORIGINS',
  'PORT',
  'NODE_ENV',
])

/** What the backend uses for a region setting nobody has set (Trinidad's). */
export const REGION_DEFAULTS: Record<string, string> = {VEC_TIMEZONE: 'America/Port_of_Spain', VEC_LOCALE: 'en-TT', VEC_CURRENCY: 'TTD'}

export const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/

/**
 * Why a region setting's value isn't one the backend can use (an IANA time zone, a locale, a currency code), or
 * null when it's fine or the key isn't one of them. The backend would fall back to Trinidad's quietly otherwise.
 */
export function regionValueProblem(key: string, value: string): string | null {
  const v = value.trim()
  if (key === 'VEC_TIMEZONE') {
    try {
      new Intl.DateTimeFormat('en-US', {timeZone: v})
      return v ? null : 'Pick a time zone'
    } catch {
      return `${value} isn't a time zone (use a name such as America/Port_of_Spain)`
    }
  }
  if (key === 'VEC_LOCALE') {
    try {
      if (v && Intl.DateTimeFormat.supportedLocalesOf([v]).length) return null
    } catch {}
    return `${value} isn't a locale (use one such as en-TT)`
  }
  if (key === 'VEC_CURRENCY')
    return Intl.supportedValuesOf('currency').includes(v) ? null : `${value} isn't a currency code (use one such as TTD)`
  return null
}

export async function sharedEnv(): Promise<Record<string, string>> {
  const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'env'))
  return Object.fromEntries(rows.map((r) => [r.key, decryptSecret(r.valueEnc)]))
}

export async function setShared(scope: 'env' | 'registry' | 'backup' | 'alerts' | 'tunnel', key: string, value: string, secret: boolean, by: string) {
  const values = {scope, key, valueEnc: encryptSecret(value), secret, updatedBy: by, updatedAt: new Date()}
  await db
    .insert(schema.sharedSettings)
    .values(values)
    .onConflictDoUpdate({target: [schema.sharedSettings.scope, schema.sharedSettings.key], set: values})
}

export async function removeShared(scope: 'env' | 'registry' | 'backup' | 'alerts' | 'tunnel', key: string) {
  await db
    .delete(schema.sharedSettings)
    .where(and(eq(schema.sharedSettings.scope, scope), eq(schema.sharedSettings.key, key)))
}

export async function registryCredentials(): Promise<{username: string; password: string} | null> {
  const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'registry'))
  const get = (k: string) => rows.find((r) => r.key === k)
  const u = get('username')
  const p = get('token')
  if (!u || !p) return null
  return {username: decryptSecret(u.valueEnc), password: decryptSecret(p.valueEnc)}
}

// ---- GHCR

/** ghcr.io/varion-technologies/vec-backend -> varion-technologies/vec-backend */
function repoPath(image: string) {
  const m = /^ghcr\.io\/(.+)$/.exec(image)
  if (!m) throw new Error(`${image} isn't a ghcr.io image`)
  return m[1]!
}

/** Lists an image's tags with the stored pull token (a classic PAT with read:packages). Newest version first. */
export async function listTags(image: string, creds: {username: string; password: string}) {
  const repo = repoPath(image)
  const basic = Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  const tokRes = await fetch(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`, {
    headers: {Authorization: `Basic ${basic}`},
    signal: AbortSignal.timeout(15_000),
  })
  if (!tokRes.ok) throw new Error(`GHCR refused the credentials (${tokRes.status})`)
  const {token} = (await tokRes.json()) as {token: string}
  const tags: string[] = []
  let next: string | null = `https://ghcr.io/v2/${repo}/tags/list?n=1000`
  while (next) {
    const res: Response = await fetch(next, {
      headers: {Authorization: `Bearer ${token}`},
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`GHCR tag list failed (${res.status})`)
    const body = (await res.json()) as {tags?: string[]}
    tags.push(...(body.tags ?? []))
    const link = res.headers.get('link')
    const m = link && /<([^>]+)>;\s*rel="next"/.exec(link)
    next = m ? new URL(m[1]!, 'https://ghcr.io').toString() : null
  }
  return sortVersions(tags)
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

/** Release versions (X.Y.Z), newest first. sha-* and other tags are left out of the version picker. */
export function sortVersions(tags: string[]) {
  return tags
    .filter((t) => SEMVER.test(t))
    .sort((a, b) => {
      const x = SEMVER.exec(a)!.slice(1).map(Number)
      const y = SEMVER.exec(b)!.slice(1).map(Number)
      return y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]!
    })
}

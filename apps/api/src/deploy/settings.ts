// The dashboard's own stored settings (registry and GitHub credentials, backup bucket, alerts, tunnel) and the keys it
// manages in every deployment's environment.
import {and, eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret, encryptSecret} from '../crypto.ts'

/** Keys the dashboard sets for each deployment; nobody can set them by hand. */
export const MANAGED_KEYS = new Set([
  // The deployment's database (an app gets them as DATABASE_URL).
  'DB2_HOST',
  'DB2_PORT',
  'DB2_DATABASE',
  'DB2_USERNAME',
  'DB2_PASSWORD',
  'DB2_SSL',
  'DATABASE_URL',
  // Set by the agent: the port the container listens on.
  'PORT',
])

export const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/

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

/** ghcr.io/owner/image -> owner/image */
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

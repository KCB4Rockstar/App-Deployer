// What changed between two versions of a component: the commits between its two release tags on GitHub. Needs a
// GitHub token that can read the repos' contents (Settings → Deploy → Release notes); the GHCR pull token can't.
import {and, eq} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'

export async function githubToken() {
  const [r] = await db
    .select()
    .from(schema.sharedSettings)
    .where(and(eq(schema.sharedSettings.scope, 'registry'), eq(schema.sharedSettings.key, 'githubToken')))
  return r ? decryptSecret(r.valueEnc) : null
}

export async function github(path: string, token: string) {
  return fetch(`https://api.github.com${path}`, {
    headers: {Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'app-deployer'},
    signal: AbortSignal.timeout(15_000),
  })
}

export type Change = {sha: string; message: string; author: string | null; date: string | null; url: string}
export type Changes = {available: boolean; error: string | null; back: boolean; commits: Change[]; total: number; compareUrl: string | null}

const cache = new Map<string, {at: number; value: Changes}>()
const CACHE_MS = 60 * 60_000

/** Commits from `from` to `to` (or, going back, the ones a rollback would undo). Newest first, at most 100. */
export async function versionChanges(repo: string, from: string, to: string): Promise<Changes> {
  const token = await githubToken()
  const none = {back: false, commits: [], total: 0, compareUrl: null}
  if (!token) return {available: false, error: null, ...none}
  const key = `${repo}:${from}:${to}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const back = compareSemver(to, from) < 0
  const [base, head] = back ? [to, from] : [from, to]
  let res: Response | null = null
  // Release tags are v1.2.3; try plain 1.2.3 too.
  for (const [b, h] of [[`v${base}`, `v${head}`], [base, head]]) {
    res = await github(`/repos/${repo}/compare/${encodeURIComponent(b!)}...${encodeURIComponent(h!)}`, token)
    if (res.status !== 404) break
  }
  if (!res!.ok) {
    const value = {available: true, error: res!.status === 404 ? `No tags ${base} and ${head} in ${repo}, or the token can't read it.` : `GitHub answered ${res!.status}.`, ...none}
    return value
  }
  const body = (await res!.json()) as {
    html_url: string
    total_commits: number
    commits: {sha: string; html_url: string; commit: {message: string; author: {name: string; date: string} | null}; author: {login: string} | null}[]
  }
  const value: Changes = {
    available: true,
    error: null,
    back,
    total: body.total_commits,
    compareUrl: body.html_url,
    commits: body.commits
      .slice(-100)
      .reverse()
      .map((c) => ({
        sha: c.sha.slice(0, 7),
        message: c.commit.message.split('\n')[0]!.slice(0, 200),
        author: c.author?.login ?? c.commit.author?.name ?? null,
        date: c.commit.author?.date ?? null,
        url: c.html_url,
      })),
  }
  cache.set(key, {at: Date.now(), value})
  return value
}

function compareSemver(a: string, b: string) {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

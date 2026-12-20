// The GitHub repos the token can see that its owner owns, each with its deployer.json and image workflow, for
// Settings → Apps. One GraphQL query reads them all (fine-grained tokens can't list container packages, so a repo is
// known to ship an image by its workflow and manifest rather than by its package).
import {MANIFEST_FILE, parseManifest, type Manifest} from './manifest.ts'
import {github} from './changes.ts'

export type GithubRepo = {
  repo: string
  description: string | null
  private: boolean
  fork: boolean
  archived: boolean
  pushedAt: string | null
  branch: string | null
  url: string
  hasWorkflow: boolean
  hasManifest: boolean
  manifest: Manifest | null
  manifestError: string | null
}

const QUERY = `query($after: String) { viewer { repositories(first: 100, after: $after, ownerAffiliations: OWNER, orderBy: {field: PUSHED_AT, direction: DESC}) {
  pageInfo { hasNextPage endCursor }
  nodes {
    nameWithOwner description isPrivate isFork isArchived pushedAt url defaultBranchRef { name }
    manifest: object(expression: "HEAD:${MANIFEST_FILE}") { ... on Blob { text } }
    workflow: object(expression: "HEAD:.github/workflows/image.yml") { ... on Blob { oid } }
  }
} } }`

type Node = {
  nameWithOwner: string
  description: string | null
  isPrivate: boolean
  isFork: boolean
  isArchived: boolean
  pushedAt: string | null
  url: string
  defaultBranchRef: {name: string} | null
  manifest: {text: string | null} | null
  workflow: {oid: string} | null
}

let cache: {at: number; token: string; repos: GithubRepo[]} | null = null
const CACHE_MS = 5 * 60_000

async function graphql<T>(token: string, query: string, variables: object): Promise<T> {
  const r = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'User-Agent': 'app-deployer', 'Content-Type': 'application/json'},
    body: JSON.stringify({query, variables}),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await r.json().catch(() => null)) as {data?: T; errors?: {message: string}[]; message?: string} | null
  if (r.status === 401) throw new Error('GitHub refused the token (401). Check it in Settings → Deploy → Release notes.')
  if (!r.ok || !body?.data) throw new Error(`GitHub answered ${r.status}: ${body?.errors?.[0]?.message ?? body?.message ?? 'no data'}`)
  return body.data
}

function toRepo(n: Node): GithubRepo {
  const text = n.manifest?.text ?? null
  const parsed = text === null ? null : parseManifest(text)
  return {
    repo: n.nameWithOwner,
    description: n.description,
    private: n.isPrivate,
    fork: n.isFork,
    archived: n.isArchived,
    pushedAt: n.pushedAt,
    branch: n.defaultBranchRef?.name ?? null,
    url: n.url,
    hasWorkflow: !!n.workflow,
    hasManifest: text !== null,
    manifest: parsed?.manifest ?? null,
    manifestError: parsed?.error ?? null,
  }
}

/** Every repo the token's owner owns (that the token can see), newest push first. Cached for a few minutes. */
export async function ownRepos(token: string, fresh = false): Promise<GithubRepo[]> {
  if (!fresh && cache && cache.token === token && Date.now() - cache.at < CACHE_MS) return cache.repos
  const repos: GithubRepo[] = []
  let after: string | null = null
  for (let page = 0; page < 10; page++) {
    const data: {viewer: {repositories: {pageInfo: {hasNextPage: boolean; endCursor: string | null}; nodes: Node[]}}} = await graphql(token, QUERY, {after})
    repos.push(...data.viewer.repositories.nodes.map(toRepo))
    if (!data.viewer.repositories.pageInfo.hasNextPage) break
    after = data.viewer.repositories.pageInfo.endCursor
  }
  cache = {at: Date.now(), token, repos}
  return repos
}

export const forgetRepos = () => (cache = null)

/** One repo's deployer.json as it is now on its default branch (for enabling and updating an app). */
export async function readManifest(token: string, repo: string) {
  const r = await github(`/repos/${repo}/contents/${MANIFEST_FILE}`, token)
  if (r.status === 404) return {manifest: null, error: `${repo} has no ${MANIFEST_FILE} on its default branch. The app guide (Settings → Apps → App guide) says how to add one.`}
  if (!r.ok) return {manifest: null, error: `Reading ${repo}'s ${MANIFEST_FILE}: GitHub answered ${r.status}`}
  const body = (await r.json()) as {content?: string}
  return parseManifest(Buffer.from(body.content ?? '', 'base64').toString('utf8'))
}

/** A repo's current owner/name (GitHub follows renames), or null when the token can't see it. */
export async function currentName(token: string, repo: string) {
  const r = await github(`/repos/${repo}`, token)
  if (!r.ok) return null
  return ((await r.json()) as {full_name: string}).full_name
}

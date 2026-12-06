// Releases of the components' repos: a tag vX.Y.Z on the default branch's latest commit. The tag is what the repo's
// image workflow (.github/workflows/image.yml) builds, checks and publishes, and it is the version (the image keeps it
// as VEC_VERSION); nothing is committed for a release, so master never has a commit dev lacks. A repo whose workflow
// still checks the tag against package.json (from before tag-only releases) gets the old release instead: one commit
// setting "version" in package.json and package-lock.json, tagged. Everything goes through the GitHub token in
// Settings → Deploy → Release notes, which then needs write access to the repos' contents.
import {eq, sql} from 'drizzle-orm'
import {db, schema} from '../db/index.ts'
import {github, githubToken} from './changes.ts'

export type Bump = 'major' | 'minor' | 'patch'
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/

export function nextVersion(v: string, bump: Bump) {
  const [a, b, c] = v.split('.').map(Number) as [number, number, number]
  return bump === 'major' ? `${a + 1}.0.0` : bump === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`
}

function cmp(a: string, b: string) {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return 0
}

async function gh<T>(path: string, token: string, init?: {method: string; body: unknown}): Promise<{status: number; body: T | null}> {
  const res = init
    ? await fetch(`https://api.github.com${path}`, {
        method: init.method,
        headers: {Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'vec-deploy', 'Content-Type': 'application/json'},
        body: JSON.stringify(init.body),
        signal: AbortSignal.timeout(30_000),
      })
    : await github(path, token)
  const text = await res.text()
  let body: T | null = null
  try {
    body = text ? (JSON.parse(text) as T) : null
  } catch {}
  return {status: res.status, body}
}

function ghError(what: string, status: number, body: unknown) {
  const msg = (body as {message?: string} | null)?.message
  const hint =
    status === 403 || status === 404
      ? " The GitHub token needs write access to this repo's contents (a fine-grained token with Contents: read and write)."
      : ''
  return new Error(`${what}: GitHub answered ${status}${msg ? ` (${msg})` : ''}.${hint}`)
}

/** The files that make a change "adds to the API" or "changes the API", per kind of component. */
function suggestBump(kind: 'api' | 'spa', files: {filename: string; status: string}[]): {bump: Bump; why: string} {
  if (kind === 'api') {
    const api = files.filter((f) => /^server\/(routes|controllers)\//.test(f.filename))
    const gone = api.filter((f) => f.status === 'removed' || f.status === 'renamed')
    if (gone.length) return {bump: 'major', why: `Removes or renames ${gone.map((f) => f.filename).slice(0, 3).join(', ')}: callers may break.`}
    const migrations = files.filter((f) => f.filename.startsWith('server/migrations/') && f.status === 'added')
    if (migrations.length) return {bump: 'minor', why: `Adds ${migrations.length} database migration${migrations.length > 1 ? 's' : ''}.`}
    if (api.length) return {bump: 'minor', why: `Changes routes or controllers (${api.length} file${api.length > 1 ? 's' : ''}).`}
    return {bump: 'patch', why: "Doesn't touch routes, controllers or migrations."}
  }
  const added = files.filter((f) => f.status === 'added' && /^src\//.test(f.filename))
  if (added.length) return {bump: 'minor', why: `Adds ${added.length} file${added.length > 1 ? 's' : ''} under src/.`}
  return {bump: 'patch', why: 'Only changes existing files.'}
}

export type RepoRelease = Awaited<ReturnType<typeof repoRelease>>

/** Where a component's repo stands: its last release, what has landed since on the release branch, who runs what. */
export async function repoRelease(c: typeof schema.components.$inferSelect, token: string) {
  const r = c.repo
  const runs = await db
    .select({version: schema.deploymentComponents.version, n: sql<number>`count(*)::int`})
    .from(schema.deploymentComponents)
    .where(eq(schema.deploymentComponents.componentId, c.id))
    .groupBy(schema.deploymentComponents.version)
  const base = {key: c.key, name: c.name, repo: r, kind: c.kind, image: c.image, running: runs.filter((x) => x.version).map((x) => ({version: x.version!, clients: x.n}))}

  const repo = await gh<{default_branch: string; html_url: string; permissions?: {push?: boolean}}>(`/repos/${r}`, token)
  if (repo.status !== 200 || !repo.body) return {...base, error: ghError(`Reading ${r}`, repo.status, repo.body).message, branch: null}
  const canPush = repo.body.permissions?.push ?? null

  // Releases are cut from the default branch (master), which has to carry the image workflow.
  const wf = await gh<{content?: string}>(`/repos/${r}/contents/.github/workflows/image.yml?ref=${encodeURIComponent(repo.body.default_branch)}`, token)
  const branch: string | null = wf.status === 200 ? repo.body.default_branch : null
  const tagOnly = branch ? tagOnlyWorkflow(wf.body?.content) : true

  const tags = await gh<{name: string}[]>(`/repos/${r}/tags?per_page=100`, token)
  const versions = (tags.body ?? []).map((t) => t.name.match(SEMVER)).filter((m) => m).map((m) => `${m![1]}.${m![2]}.${m![3]}`)
  const latest = versions.sort(cmp).at(-1) ?? null

  const out = {
    ...base,
    error: null as string | null,
    url: repo.body.html_url,
    defaultBranch: repo.body.default_branch,
    branch,
    canPush,
    latest,
    packageVersion: null as string | null,
    ahead: 0,
    commits: [] as {sha: string; message: string; author: string | null; date: string | null; url: string}[],
    compareUrl: null as string | null,
    suggest: null as {bump: Bump; why: string} | null,
    blocked: null as string | null,
    /** A release is only a tag (no version commit). */
    tagOnly,
  }
  if (!branch) {
    out.blocked = `${r}'s ${repo.body.default_branch} branch has no .github/workflows/image.yml, so a tag wouldn't build an image.`
    return out
  }
  if (!tagOnly) {
    const pkg = await gh<{content: string}>(`/repos/${r}/contents/package.json?ref=${encodeURIComponent(branch)}`, token)
    if (pkg.body?.content) out.packageVersion = (JSON.parse(Buffer.from(pkg.body.content, 'base64').toString('utf8')) as {version?: string}).version ?? null
  }

  if (latest) {
    const cmpRes = await gh<{
      ahead_by: number
      html_url: string
      commits: {sha: string; html_url: string; commit: {message: string; author: {name: string; date: string} | null}; author: {login: string} | null}[]
      files?: {filename: string; status: string}[]
    }>(`/repos/${r}/compare/${encodeURIComponent(`v${latest}`)}...${encodeURIComponent(branch)}`, token)
    if (cmpRes.status === 200 && cmpRes.body) {
      out.ahead = cmpRes.body.ahead_by
      out.compareUrl = cmpRes.body.html_url
      out.commits = cmpRes.body.commits
        .slice(-100)
        .reverse()
        .map((x) => ({
          sha: x.sha.slice(0, 7),
          message: x.commit.message.split('\n')[0]!.slice(0, 200),
          author: x.author?.login ?? x.commit.author?.name ?? null,
          date: x.commit.author?.date ?? null,
          url: x.html_url,
        }))
      out.suggest = suggestBump(c.kind, cmpRes.body.files ?? [])
    } else out.error = `Couldn't compare v${latest} with ${branch} (GitHub answered ${cmpRes.status}).`
  }
  return out
}

/**
 * Whether an image workflow takes its version from the tag alone. The older ones refuse a tag that doesn't match
 * package.json, so their releases still need the version commit.
 */
export function tagOnlyWorkflow(base64: string | undefined) {
  if (!base64) return false
  return !Buffer.from(base64, 'base64').toString('utf8').includes("require('./package.json').version")
}

/** The version a release would get: after the newest of the last tag and (older workflows) the branch's package.json. */
export function releaseBase(r: {latest: string | null; packageVersion: string | null}) {
  const vs = [r.latest, r.packageVersion].filter((v): v is string => !!v && SEMVER.test(v))
  return vs.sort(cmp).at(-1) ?? '0.0.0'
}

/** Sets the top-level "version" of a package.json or package-lock.json, keeping the rest of the file byte for byte. */
export function setVersion(text: string, version: string, lock: boolean) {
  const top = /^(  "version": ")[^"]*(")/m
  if (!top.test(text)) throw new Error(`Couldn't find the top-level "version" in ${lock ? 'package-lock.json' : 'package.json'}`)
  let out = text.replace(top, `$1${version}$2`)
  // package-lock.json repeats it under packages[""].
  if (lock) out = out.replace(/("packages": \{\s*"": \{[^{}]*?\n      "version": ")[^"]*(")/, `$1${version}$2`)
  return out
}

/**
 * Tags the branch's latest commit vX.Y.Z (only if nothing landed on it meanwhile) and publishes a GitHub release with
 * the notes. For an older workflow it first makes the version commit on the branch (never a force push) and tags that.
 * Returns the release's address.
 */
export async function createRelease(r: string, branch: string, expectHead: string, version: string, title: string, notes: string, token: string) {
  const ref = await gh<{object: {sha: string}}>(`/repos/${r}/git/ref/heads/${encodeURIComponent(branch)}`, token)
  if (ref.status !== 200 || !ref.body) throw ghError(`Reading ${branch}`, ref.status, ref.body)
  const head = ref.body.object.sha
  if (!head.startsWith(expectHead)) throw new Error(`${branch} moved on while this release was being prepared; reload the page and check the commits again`)
  const exists = await gh(`/repos/${r}/git/ref/tags/${encodeURIComponent(`v${version}`)}`, token)
  if (exists.status === 200) throw new Error(`The tag v${version} already exists in ${r}`)

  const wf = await gh<{content?: string}>(`/repos/${r}/contents/.github/workflows/image.yml?ref=${head}`, token)
  if (wf.status !== 200) throw ghError(`Reading ${branch}'s image workflow`, wf.status, wf.body)
  const tagged = tagOnlyWorkflow(wf.body?.content) ? head : await versionCommit(r, branch, head, version, title, token)

  releasedAt.set(r, Date.now())
  buildCache.delete(r)
  const tag = await gh(`/repos/${r}/git/refs`, token, {method: 'POST', body: {ref: `refs/tags/v${version}`, sha: tagged}})
  if (tag.status !== 201) throw ghError(`Tagging v${version}${tagged === head ? '' : ` (the release commit is on ${branch}; tag it by hand)`}`, tag.status, tag.body)
  const rel = await gh<{html_url: string}>(`/repos/${r}/releases`, token, {
    method: 'POST',
    body: {tag_name: `v${version}`, name: `${version}: ${title}`, body: notes},
  })
  if (rel.status !== 201 || !rel.body) throw ghError(`Publishing the release notes (v${version} is tagged and building)`, rel.status, rel.body)
  return {url: rel.body.html_url, sha: tagged.slice(0, 7)}
}

/** The older release: a commit on the branch setting the version in package.json and package-lock.json. Its sha. */
async function versionCommit(r: string, branch: string, head: string, version: string, title: string, token: string) {
  const commit = await gh<{tree: {sha: string}}>(`/repos/${r}/git/commits/${head}`, token)
  if (!commit.body) throw ghError('Reading the branch head', commit.status, commit.body)
  const tree = []
  for (const [path, lock] of [['package.json', false], ['package-lock.json', true]] as const) {
    // Through the blob API: the contents API leaves out the contents of files over 1 MB (admin's package-lock.json).
    const f = await gh<{sha: string}>(`/repos/${r}/contents/${path}?ref=${head}`, token)
    if (f.status === 404 && lock) continue
    if (f.status !== 200 || !f.body) throw ghError(`Reading ${path}`, f.status, f.body)
    const blob = await gh<{content: string; encoding: string}>(`/repos/${r}/git/blobs/${f.body.sha}`, token)
    if (blob.status !== 200 || !blob.body) throw ghError(`Reading ${path}`, blob.status, blob.body)
    const text = Buffer.from(blob.body.content, blob.body.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8')
    const made = await gh<{sha: string}>(`/repos/${r}/git/blobs`, token, {method: 'POST', body: {content: setVersion(text, version, lock), encoding: 'utf-8'}})
    if (made.status !== 201 || !made.body) throw ghError(`Writing ${path}`, made.status, made.body)
    tree.push({path, mode: '100644', type: 'blob', sha: made.body.sha})
  }
  const newTree = await gh<{sha: string}>(`/repos/${r}/git/trees`, token, {method: 'POST', body: {base_tree: commit.body.tree.sha, tree}})
  if (newTree.status !== 201 || !newTree.body) throw ghError('Writing the version bump', newTree.status, newTree.body)
  const message = `Release ${version}: ${title}`
  const newCommit = await gh<{sha: string}>(`/repos/${r}/git/commits`, token, {method: 'POST', body: {message, tree: newTree.body.sha, parents: [head]}})
  if (newCommit.status !== 201 || !newCommit.body) throw ghError('Making the release commit', newCommit.status, newCommit.body)
  const moved = await gh(`/repos/${r}/git/refs/heads/${encodeURIComponent(branch)}`, token, {method: 'PATCH', body: {sha: newCommit.body.sha, force: false}})
  if (moved.status !== 200) throw ghError(`Adding the release commit to ${branch}`, moved.status, moved.body)
  return newCommit.body.sha
}

export type Build = {
  id: number
  /** The tag (v1.2.3) or branch it built. */
  ref: string
  /** A tag build publishes the image when it passes; a branch build only checks. */
  publishes: boolean
  sha: string
  title: string
  status: 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped'
  startedAt: string | null
  updatedAt: string
  url: string
  /** While running: the step it's on, and how far through the steps it is. */
  step: {name: string; done: number; total: number} | null
  /** When failed: the step that failed. */
  failedStep: string | null
}

type GhRun = {
  id: number
  head_branch: string | null
  head_sha: string
  event: string
  display_title: string
  status: string
  conclusion: string | null
  run_started_at: string | null
  updated_at: string
  html_url: string
}
type GhJobs = {jobs: {status: string; conclusion: string | null; steps?: {name: string; status: string; conclusion: string | null; number: number}[]}[]}

function buildStatus(r: GhRun): Build['status'] {
  if (r.status !== 'completed') return r.status === 'in_progress' ? 'running' : 'queued'
  return r.conclusion === 'success' ? 'passed' : r.conclusion === 'cancelled' ? 'cancelled' : r.conclusion === 'skipped' ? 'skipped' : 'failed'
}

const buildCache = new Map<string, {at: number; value: {builds: Build[]; error: string | null}}>()
const releasedAt = new Map<string, number>()

/**
 * The latest runs of a repo's image workflow (.github/workflows/image.yml): what's building, what passed, what failed
 * and at which step. Needs the token to have Actions: read. Cached briefly; less briefly when nothing is running.
 */
export async function imageBuilds(r: string, token: string, limit = 5): Promise<{builds: Build[]; error: string | null}> {
  const hit = buildCache.get(r)
  // Short while something builds, or just after a release (its run takes a few seconds to appear).
  const busy = hit?.value.builds.some((b) => b.status === 'running' || b.status === 'queued') || Date.now() - (releasedAt.get(r) ?? 0) < 120_000
  if (hit && Date.now() - hit.at < (busy ? 5_000 : 30_000)) return hit.value
  const res = await gh<{workflow_runs: GhRun[]}>(`/repos/${r}/actions/workflows/image.yml/runs?per_page=${limit}&exclude_pull_requests=true`, token)
  if (res.status !== 200 || !res.body) {
    const msg = (res.body as {message?: string} | null)?.message
    const value = {
      builds: [],
      error:
        res.status === 403 || res.status === 404
          ? `Can't read the image builds of ${r} (GitHub answered ${res.status}). The token needs Actions: read on this repo.`
          : `Reading the image builds of ${r}: GitHub answered ${res.status}${msg ? ` (${msg})` : ''}.`,
    }
    buildCache.set(r, {at: Date.now(), value})
    return value
  }
  const builds = await Promise.all(
    res.body.workflow_runs.map(async (run): Promise<Build> => {
      const status = buildStatus(run)
      const b: Build = {
        id: run.id,
        ref: run.head_branch ?? '',
        publishes: /^v\d+\.\d+\.\d+$/.test(run.head_branch ?? ''),
        sha: run.head_sha.slice(0, 7),
        title: run.display_title.split('\n')[0]!.slice(0, 200),
        status,
        startedAt: run.run_started_at,
        updatedAt: run.updated_at,
        url: run.html_url,
        step: null,
        failedStep: null,
      }
      // The step it's on (running) or the one that broke (failed): one more call, only for those.
      if (status === 'running' || status === 'failed') {
        const jobs = await gh<GhJobs>(`/repos/${r}/actions/runs/${run.id}/jobs?per_page=10`, token)
        const steps = (jobs.body?.jobs ?? []).flatMap((j) => j.steps ?? [])
        if (status === 'running' && steps.length) {
          const now = steps.find((s) => s.status === 'in_progress') ?? steps.find((s) => s.status !== 'completed')
          b.step = {name: now?.name ?? 'Starting', done: steps.filter((s) => s.status === 'completed').length, total: steps.length}
        }
        if (status === 'failed') b.failedStep = steps.find((s) => s.conclusion === 'failure')?.name ?? null
      }
      return b
    }),
  )
  const value = {builds, error: null}
  buildCache.set(r, {at: Date.now(), value})
  return value
}

export {githubToken}

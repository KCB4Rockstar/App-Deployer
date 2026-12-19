import {z} from 'zod'
import {asc, eq, ne} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {vecAppId} from '../apps.ts'
import {createRelease, githubToken, imageBuilds, nextVersion, releaseBase, repoRelease, type RepoRelease} from '../deploy/releases.ts'

const Version = z.string().regex(/^\d+\.\d+\.\d+$/, 'A version like 1.2.3')
let cache: {at: number; value: RepoRelease[]} | null = null
const CACHE_MS = 60_000

/** The components whose repos have releases here: the deployable apps' (not VEC's), one per repo. */
async function releasable() {
  const vecId = await vecAppId()
  const comps = await db.select().from(schema.components).where(ne(schema.components.appId, vecId)).orderBy(asc(schema.components.sort))
  return comps.filter((c, i) => comps.findIndex((o) => o.repo.toLowerCase() === c.repo.toLowerCase()) === i)
}

async function overview(fresh = false) {
  const token = await githubToken()
  if (!token) return {token: false as const, repos: [] as RepoRelease[]}
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return {token: true as const, repos: cache.value}
  const comps = await releasable()
  const repos = await Promise.all(
    comps.map((c) =>
      repoRelease(c, token).catch((e: Error) => ({key: c.key, name: c.name, repo: c.repo, kind: c.kind, image: c.image, running: [], error: e.message, branch: null}) as RepoRelease),
    ),
  )
  cache = {at: Date.now(), value: repos}
  return {token: true as const, repos}
}


const ReleaseInput = z.object({
  component: z.string(),
  bump: z.enum(['major', 'minor', 'patch']),
  /** The version the user saw and typed to confirm. */
  version: Version,
  head: z.string().regex(/^[0-9a-f]{7,40}$/),
  title: z.string().trim().min(3).max(120),
  notes: z.string().max(20_000),
  requiresBackend: Version.nullable(),
})
type ReleaseInput = z.infer<typeof ReleaseInput>
type Ctx = {user: Parameters<typeof audit>[0] & {label: string}; ip: string | undefined}

/** Tags one release (and publishes its notes); its image build then runs on GitHub. */
async function makeRelease(ctx: Ctx, input: ReleaseInput) {
      const token = await githubToken()
      if (!token) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Add a GitHub token in Settings → Deploy first.'})
      const [c] = await db.select().from(schema.components).where(eq(schema.components.key, input.component))
      if (!c) throw new TRPCError({code: 'NOT_FOUND'})
      const r = await repoRelease(c, token)
      if (r.error) throw new TRPCError({code: 'BAD_REQUEST', message: r.error})
      if (!('latest' in r) || !r.branch) throw new TRPCError({code: 'PRECONDITION_FAILED', message: ('blocked' in r && r.blocked) || 'No release branch'})
      if (r.latest && r.ahead === 0) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `Nothing new on ${r.branch} since v${r.latest}`})
      const version = nextVersion(releaseBase(r), input.bump)
      if (version !== input.version)
        throw new TRPCError({code: 'CONFLICT', message: `This would be ${version}, not ${input.version}: the repo changed meanwhile. Reload and check again.`})

      const lines = [input.notes.trim()]
      if (c.kind === 'spa' && input.requiresBackend) lines.push(`**Requires:** vec-core-backend ${input.requiresBackend} or later.`)
      if (r.commits.length) lines.push(`### Commits since v${r.latest}\n` + r.commits.map((x) => `- ${x.message} (${x.sha})`).join('\n'))
      const notes = lines.filter(Boolean).join('\n\n')
      try {
        const out = await createRelease(c.repo, r.branch, input.head, version, input.title, notes, token)
        cache = null
        await audit(ctx.user, 'release.create', `component:${c.key}`, {repo: c.repo, branch: r.branch, version, bump: input.bump, commit: out.sha}, ctx.ip)
        return {version, branch: r.branch, ...out}
      } catch (e) {
        cache = null
        throw new TRPCError({code: 'BAD_REQUEST', message: (e as Error).message})
      }
}

// ---- several releases, one after another: each waits for the one before to be tagged AND its image built, so an
// admin that needs the new backend isn't released when that backend's build failed. Kept in the API process, like the
// bulk agent update, so it carries on when the page is left (an API restart ends it).

type BatchItem = {
  component: string
  name: string
  version: string
  state: 'waiting' | 'releasing' | 'building' | 'passed' | 'failed' | 'skipped'
  url?: string
  buildUrl?: string
  error?: string
}
type Batch = {running: boolean; startedBy: string; startedAt: string; items: BatchItem[]}
let batch: Batch | null = null
const BUILD_APPEAR_MS = 5 * 60_000
const BUILD_GIVE_UP_MS = 90 * 60_000

async function waitForBuild(repo: string, version: string, item: BatchItem) {
  const token = await githubToken()
  if (!token) throw new Error('The GitHub token is gone')
  const started = Date.now()
  for (;;) {
    await new Promise((r) => setTimeout(r, 10_000))
    const {builds, error} = await imageBuilds(repo, token)
    const b = builds.find((x) => x.ref === `v${version}`)
    if (b) item.buildUrl = b.url
    if (b?.status === 'passed') return
    if (b && (b.status === 'failed' || b.status === 'cancelled' || b.status === 'skipped'))
      throw new Error(`The image build ${b.status}${b.failedStep ? ` at "${b.failedStep}"` : ''}`)
    if (!b && Date.now() - started > BUILD_APPEAR_MS) throw new Error(error ?? `No image build of v${version} started on GitHub within 5 minutes`)
    if (Date.now() - started > BUILD_GIVE_UP_MS) throw new Error('The image build was still running after 90 minutes')
  }
}

async function runBatch(ctx: Ctx, run: Batch, inputs: ReleaseInput[], repos: Map<string, string>) {
  for (const [i, item] of run.items.entries()) {
    try {
      item.state = 'releasing'
      const out = await makeRelease(ctx, inputs[i]!)
      item.url = out.url
      item.state = 'building'
      await waitForBuild(repos.get(item.component)!, item.version, item)
      item.state = 'passed'
    } catch (e) {
      item.state = 'failed'
      item.error = e instanceof Error ? e.message : String(e)
      for (const rest of run.items.slice(i + 1)) Object.assign(rest, {state: 'skipped', error: `Not released: ${item.name} ${item.version} failed`})
      break
    }
  }
  run.running = false
  cache = null
}

export const releasesRouter = router({
  /** Every component repo: its last release, the commits on its release branch since, and who runs which version. */
  list: protectedProcedure.input(z.object({fresh: z.boolean().optional()}).optional()).query(async ({input}) => {
    const o = await overview(input?.fresh)
    return {
      token: o.token,
      repos: o.repos.map((r) => ({...r, base: 'latest' in r ? releaseBase(r) : null})),
    }
  }),

  /** Each repo's latest image builds (GitHub Actions runs of image.yml): running, passed or failed, with links. */
  builds: protectedProcedure.query(async () => {
    const token = await githubToken()
    if (!token) return {token: false as const, repos: []}
    const comps = await releasable()
    const repos = await Promise.all(
      comps.map(async (c) => ({
        key: c.key,
        actionsUrl: `https://github.com/${c.repo}/actions/workflows/image.yml`,
        ...(await imageBuilds(c.repo, token).catch((e: Error) => ({builds: [], error: e.message}))),
      })),
    )
    return {token: true as const, repos}
  }),

  create: protectedProcedure
    .input(ReleaseInput)
    .mutation(({ctx, input}) => makeRelease(ctx, input)),

  /** Several releases in the components' order (the backend first); see runBatch. */
  releaseMany: protectedProcedure.input(z.object({items: z.array(ReleaseInput).min(1).max(20)})).mutation(async ({ctx, input}) => {
    if (batch?.running) throw new TRPCError({code: 'CONFLICT', message: 'Several releases are already being made'})
    const token = await githubToken()
    if (!token) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Add a GitHub token in Settings → Deploy first.'})
    const comps = await db.select().from(schema.components).orderBy(asc(schema.components.sort))
    const keys = new Set(input.items.map((i) => i.component))
    if (keys.size !== input.items.length) throw new TRPCError({code: 'BAD_REQUEST', message: 'A component is listed twice'})
    const chosen = comps.filter((c) => keys.has(c.key))
    if (chosen.length !== keys.size) throw new TRPCError({code: 'NOT_FOUND', message: 'An unknown component'})
    // Everything checked before anything is tagged, so a stale form doesn't stop the batch halfway.
    const inputs: ReleaseInput[] = []
    for (const c of chosen) {
      const it = input.items.find((i) => i.component === c.key)!
      const r = await repoRelease(c, token)
      if (r.error) throw new TRPCError({code: 'BAD_REQUEST', message: `${c.name}: ${r.error}`})
      if (!('latest' in r) || !r.branch) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${c.name}: ${('blocked' in r && r.blocked) || 'no release branch'}`})
      if (r.latest && r.ahead === 0) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${c.name}: nothing new on ${r.branch} since v${r.latest}`})
      const version = nextVersion(releaseBase(r), it.bump)
      if (version !== it.version) throw new TRPCError({code: 'CONFLICT', message: `${c.name} would be ${version}, not ${it.version}: the repo changed meanwhile. Reload and check again.`})
      if (!r.commits[0]?.sha.startsWith(it.head.slice(0, 7))) throw new TRPCError({code: 'CONFLICT', message: `${c.name}: ${r.branch} moved on meanwhile. Reload and check the commits again.`})
      inputs.push(it)
    }
    const run: Batch = {
      running: true,
      startedBy: ctx.user.label,
      startedAt: new Date().toISOString(),
      items: chosen.map((c) => ({component: c.key, name: c.name, version: inputs.find((i) => i.component === c.key)!.version, state: 'waiting'})),
    }
    batch = run
    await audit(ctx.user, 'release.batch', null, {releases: run.items.map((i) => `${i.component} ${i.version}`)}, ctx.ip)
    void runBatch(ctx, run, inputs, new Map(chosen.map((c) => [c.key, c.repo])))
    return {ok: true}
  }),

  /** The current or last batch of releases, until cleared. */
  batch: protectedProcedure.query(() => batch),

  batchClear: protectedProcedure.mutation(() => {
    if (batch && !batch.running) batch = null
  }),
})

import {z} from 'zod'
import {asc, eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {createRelease, githubToken, imageBuilds, nextVersion, releaseBase, repoRelease, type RepoRelease} from '../deploy/releases.ts'

const Version = z.string().regex(/^\d+\.\d+\.\d+$/, 'A version like 1.2.3')
let cache: {at: number; value: RepoRelease[]} | null = null
const CACHE_MS = 60_000

async function overview(fresh = false) {
  const token = await githubToken()
  if (!token) return {token: false as const, repos: [] as RepoRelease[]}
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return {token: true as const, repos: cache.value}
  const comps = await db.select().from(schema.components).orderBy(asc(schema.components.sort))
  const repos = await Promise.all(
    comps.map((c) =>
      repoRelease(c, token).catch((e: Error) => ({key: c.key, name: c.name, repo: c.repo, kind: c.kind, image: c.image, running: [], error: e.message, branch: null}) as RepoRelease),
    ),
  )
  cache = {at: Date.now(), value: repos}
  return {token: true as const, repos}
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
    const comps = await db.select().from(schema.components).orderBy(asc(schema.components.sort))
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
    .input(
      z.object({
        component: z.string(),
        bump: z.enum(['major', 'minor', 'patch']),
        /** The version the user saw and typed to confirm. */
        version: Version,
        head: z.string().regex(/^[0-9a-f]{7,40}$/),
        title: z.string().trim().min(3).max(120),
        notes: z.string().max(20_000),
        requiresBackend: Version.nullable(),
      }),
    )
    .mutation(async ({ctx, input}) => {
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
    }),
})

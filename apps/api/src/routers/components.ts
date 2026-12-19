import {z} from 'zod'
import {TRPCError} from '@trpc/server'
import {and, eq, inArray, ne, sql} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {vecAppId} from '../apps.ts'
import {GhcrImage} from '@deployer/shared'
import {githubToken} from '../deploy/changes.ts'
import {currentName, forgetRepos, ownRepos, readManifest} from '../deploy/githubRepos.ts'
import {keyFromRepo, manifestComponents, type Manifest} from '../deploy/manifest.ts'

const prefix = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits and dashes')
  .max(30)

/** The run settings of an app's service or worker (VEC's own components are run as the agent knows them). */
const runSettings = {
  image: GhcrImage.nullable(),
  port: z.number().int().min(1).max(65535).nullable(),
  healthPath: z
    .string()
    .regex(/^\/[A-Za-z0-9._~\/-]{0,200}$/, 'a path starting with /')
    .nullable(),
  volumes: z.array(z.string().regex(/^\/[A-Za-z0-9._\/-]{1,200}$/, 'absolute folder paths in the container')).max(10),
  migrateCommand: z.array(z.string().min(1).max(200)).min(1).max(20).nullable(),
  needsDatabase: z.boolean(),
  /** Read-only folders from the server (see schema.components.serverFolders); the agent checks them again. */
  serverFolders: z
    .array(
      z.object({
        host: z
          .string()
          .regex(/^\/(srv|var\/www|mnt|media)\/[A-Za-z0-9._\/ -]{1,190}$/, 'a folder under /srv, /var/www, /mnt or /media')
          .refine((p) => !p.includes('..'), 'no ..'),
        path: z.string().regex(/^\/[A-Za-z0-9._\/ -]{1,200}$/, 'an absolute path in the container').refine((p) => p !== '/' && !p.includes('..'), 'not / and no ..'),
      }),
    )
    .max(10),
}

const appKey = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,20}$/, 'lowercase letters, digits and dashes, starting with a letter')

async function checkKind(appId: string, kind: string) {
  const vec = appId === (await vecAppId())
  if (vec !== (kind === 'api' || kind === 'spa'))
    throw new TRPCError({code: 'BAD_REQUEST', message: vec ? "VEC's components are api or spa" : "Another app's components are services or workers"})
}

/** JSON with object keys sorted (Postgres keeps jsonb keys in its own order). */
const stableJson = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(stableJson).join(',')}]`
    : v && typeof v === 'object'
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
          .join(',')}}`
      : JSON.stringify(v ?? null)

async function needToken() {
  const token = await githubToken()
  if (!token)
    throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Add a GitHub token first (Settings → Deploy → Release notes): apps come from your GitHub repos.'})
  return token
}

/** Puts a manifest's components in place for an app: updates the ones it has, adds new ones, removes unused old ones. */
async function applyManifest(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], appId: string, appKey: string, repo: string, m: Manifest) {
  let rows: ReturnType<typeof manifestComponents>
  try {
    rows = manifestComponents(m, repo, appKey)
  } catch (e) {
    throw new TRPCError({code: 'BAD_REQUEST', message: (e as Error).message})
  }
  const taken = await tx
    .select({key: schema.components.key})
    .from(schema.components)
    .where(and(inArray(schema.components.key, rows.map((r) => r.key)), ne(schema.components.appId, appId)))
  if (taken.length)
    throw new TRPCError({code: 'CONFLICT', message: `Another app already has a component called ${taken[0]!.key}; give this one another "key" in deployer.json`})
  const have = await tx.select().from(schema.components).where(eq(schema.components.appId, appId))
  for (const r of rows) {
    const old = have.find((c) => c.key === r.key)
    if (old) await tx.update(schema.components).set(r).where(eq(schema.components.id, old.id))
    else await tx.insert(schema.components).values({...r, appId, serverFolders: []})
  }
  const gone = have.filter((c) => !rows.some((r) => r.key === c.key))
  if (gone.length) {
    const used = await tx
      .select({componentId: schema.deploymentComponents.componentId, n: sql<number>`count(*)::int`})
      .from(schema.deploymentComponents)
      .where(inArray(schema.deploymentComponents.componentId, gone.map((c) => c.id)))
      .groupBy(schema.deploymentComponents.componentId)
    if (used.length) {
      const c = gone.find((g) => g.id === used[0]!.componentId)!
      throw new TRPCError({code: 'CONFLICT', message: `deployer.json no longer has ${c.name}, but ${used[0]!.n} deployment(s) still run it. Remove it from them first.`})
    }
    await tx.delete(schema.components).where(inArray(schema.components.id, gone.map((c) => c.id)))
  }
  return {added: rows.filter((r) => !have.some((c) => c.key === r.key)).map((r) => r.key), removed: gone.map((c) => c.key)}
}

export const componentsRouter = router({
  /**
   * Settings → Apps: the GitHub repos you own, with their deployer.json, and which are deployable (an app here). An
   * app made before it was linked to its repo is linked through its components' repo (following renames).
   */
  github: protectedProcedure.input(z.object({fresh: z.boolean().optional()}).optional()).query(async ({input}) => {
    const token = await githubToken()
    if (!token) return {token: false as const, error: null, repos: [], orphans: []}
    let repos
    try {
      repos = await ownRepos(token, input?.fresh)
    } catch (e) {
      return {token: true as const, error: (e as Error).message, repos: [], orphans: []}
    }
    const vecId = await vecAppId()
    const [apps, comps, counts] = await Promise.all([
      db.select().from(schema.apps).where(ne(schema.apps.id, vecId)),
      db.select().from(schema.components).where(ne(schema.components.appId, vecId)),
      db.select({appId: schema.deployments.appId, n: sql<number>`count(*)::int`}).from(schema.deployments).groupBy(schema.deployments.appId),
    ])
    const byName = new Map(repos.map((r) => [r.repo.toLowerCase(), r.repo]))
    for (const a of apps) {
      const want = a.repo ?? comps.find((c) => c.appId === a.id)?.repo
      if (!want || (a.repo && byName.has(a.repo.toLowerCase()) && a.repo === byName.get(a.repo.toLowerCase()))) continue
      const now = byName.get(want.toLowerCase()) ?? (await currentName(token, want))
      if (!now || !byName.has(now.toLowerCase())) continue
      const linked = byName.get(now.toLowerCase())!
      if (apps.some((o) => o.id !== a.id && o.repo?.toLowerCase() === linked.toLowerCase())) continue
      await db.update(schema.apps).set({repo: linked}).where(eq(schema.apps.id, a.id))
      await db.update(schema.components).set({repo: linked}).where(and(eq(schema.components.appId, a.id), eq(schema.components.repo, want)))
      a.repo = linked
    }
    const appOf = (repo: string) => apps.find((a) => a.repo?.toLowerCase() === repo.toLowerCase())
    return {
      token: true as const,
      error: null,
      repos: repos.map((r) => {
        const a = appOf(r.repo)
        return {
          ...r,
          app: a
            ? {
                id: a.id,
                key: a.key,
                name: a.name,
                deployments: counts.find((c) => c.appId === a.id)?.n ?? 0,
                components: comps.filter((c) => c.appId === a.id),
                /** deployer.json on GitHub differs from what the app was last set up from. */
                changed: !!r.manifest && stableJson(r.manifest) !== stableJson(a.manifest),
              }
            : null,
        }
      }),
      /** Apps whose repo the token doesn't see (deleted, or not in a fine-grained token's repos). */
      orphans: apps
        .filter((a) => !a.repo || !byName.has(a.repo.toLowerCase()))
        .map((a) => ({id: a.id, key: a.key, name: a.name, repo: a.repo, deployments: counts.find((c) => c.appId === a.id)?.n ?? 0})),
    }
  }),

  /** Makes a repo deployable: an app (and its components) from its deployer.json. */
  enable: protectedProcedure.input(z.object({repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)})).mutation(async ({ctx, input}) => {
    const token = await needToken()
    const repo = (await ownRepos(token, true)).find((r) => r.repo.toLowerCase() === input.repo.toLowerCase())
    if (!repo) throw new TRPCError({code: 'NOT_FOUND', message: `${input.repo} isn't one of your repos that the GitHub token can see`})
    const read = await readManifest(token, repo.repo)
    if (!read.manifest) throw new TRPCError({code: 'BAD_REQUEST', message: read.error})
    const m = read.manifest
    const key = m.key ?? keyFromRepo(repo.repo)
    const id = await db.transaction(async (tx) => {
      const [taken] = await tx.select({id: schema.apps.id, repo: schema.apps.repo}).from(schema.apps).where(eq(schema.apps.key, key))
      if (taken) throw new TRPCError({code: 'CONFLICT', message: `An app with the key ${key} already exists${taken.repo ? ` (${taken.repo})` : ''}; set another "key" in deployer.json`})
      const [row] = await tx
        .insert(schema.apps)
        .values({key, name: m.name ?? repo.repo.split('/')[1]!, notes: m.description ?? repo.description, repo: repo.repo, manifest: m})
        .returning({id: schema.apps.id})
      await applyManifest(tx, row!.id, key, repo.repo, m)
      return row!.id
    })
    forgetRepos()
    await audit(ctx.user, 'app.enable', `app:${id}`, {repo: repo.repo, key}, ctx.ip)
    return {id, key}
  }),

  /** Reads an app's deployer.json again and updates the app and its components to match. */
  sync: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const token = await needToken()
    const [a] = await db.select().from(schema.apps).where(eq(schema.apps.id, input.id))
    if (!a || a.id === (await vecAppId())) throw new TRPCError({code: 'NOT_FOUND'})
    if (!a.repo) throw new TRPCError({code: 'BAD_REQUEST', message: `${a.name} isn't linked to a GitHub repo yet`})
    const read = await readManifest(token, a.repo)
    if (!read.manifest) throw new TRPCError({code: 'BAD_REQUEST', message: read.error})
    const m = read.manifest
    const changes = await db.transaction(async (tx) => {
      await tx.update(schema.apps).set({name: m.name ?? a.name, notes: m.description ?? a.notes, manifest: m}).where(eq(schema.apps.id, a.id))
      return applyManifest(tx, a.id, a.key, a.repo!, m)
    })
    forgetRepos()
    await audit(ctx.user, 'app.sync', `app:${a.id}`, {repo: a.repo, ...changes}, ctx.ip)
    return changes
  }),

  /** No longer deployable: the app and its components go. Only once no deployment of it is left. */
  disable: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const [a] = await db.select().from(schema.apps).where(eq(schema.apps.id, input.id))
    if (!a || a.id === (await vecAppId())) throw new TRPCError({code: 'NOT_FOUND'})
    const [{n}] = (await db.select({n: sql<number>`count(*)::int`}).from(schema.deployments).where(eq(schema.deployments.appId, a.id))) as [{n: number}]
    if (n) throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${a.name} still has ${n} deployment${n === 1 ? '' : 's'}. Remove ${n === 1 ? 'it' : 'them'} first.`})
    try {
      await db.transaction(async (tx) => {
        await tx.delete(schema.components).where(eq(schema.components.appId, a.id))
        await tx.delete(schema.apps).where(eq(schema.apps.id, a.id))
      })
    } catch (e) {
      throw new TRPCError({code: 'CONFLICT', message: `${a.name} is still referenced (old rollouts, say), so it can't be removed: ${(e as Error).message}`})
    }
    forgetRepos()
    await audit(ctx.user, 'app.disable', `app:${a.id}`, {repo: a.repo, key: a.key}, ctx.ip)
  }),

  list: protectedProcedure.query(() =>
    db.select().from(schema.components).orderBy(schema.components.sort, schema.components.key),
  ),

  /** The apps with their components, VEC first. */
  apps: protectedProcedure.query(async () => {
    const [apps, comps, counts] = await Promise.all([
      db.select().from(schema.apps).orderBy(schema.apps.sort, schema.apps.name),
      db.select().from(schema.components).orderBy(schema.components.sort, schema.components.key),
      db.select({appId: schema.deployments.appId}).from(schema.deployments),
    ])
    return apps.map((a) => ({
      ...a,
      vec: a.key === schema.VEC_APP_KEY,
      deployments: counts.filter((c) => c.appId === a.id).length,
      components: comps.filter((c) => c.appId === a.id),
    }))
  }),

  createApp: protectedProcedure
    .input(z.object({key: appKey, name: z.string().trim().min(1).max(60), notes: z.string().max(2000).nullable().optional()}))
    .mutation(async ({ctx, input}) => {
      const [row] = await db
        .insert(schema.apps)
        .values({...input, notes: input.notes ?? null})
        .onConflictDoNothing({target: schema.apps.key})
        .returning({id: schema.apps.id})
      if (!row) throw new TRPCError({code: 'CONFLICT', message: `An app called ${input.key} already exists`})
      await audit(ctx.user, 'app.create', `app:${row.id}`, input, ctx.ip)
      return row
    }),

  updateApp: protectedProcedure
    .input(z.object({id: z.string().uuid(), name: z.string().trim().min(1).max(60).optional(), notes: z.string().max(2000).nullable().optional()}))
    .mutation(async ({ctx, input}) => {
      const {id, ...rest} = input
      await db.update(schema.apps).set(rest).where(eq(schema.apps.id, id))
      await audit(ctx.user, 'app.update', `app:${id}`, rest, ctx.ip)
    }),

  create: protectedProcedure
    .input(
      z.object({
        appId: z.string().uuid().optional(), // VEC when left out
        key: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
        name: z.string().min(1),
        repo: z.string().min(1),
        kind: z.enum(schema.COMPONENT_KINDS),
        defaultPrefix: prefix,
        required: z.boolean().optional(),
        image: runSettings.image.optional(),
        port: runSettings.port.optional(),
        healthPath: runSettings.healthPath.optional(),
        volumes: runSettings.volumes.optional(),
        migrateCommand: runSettings.migrateCommand.optional(),
        needsDatabase: runSettings.needsDatabase.optional(),
        serverFolders: runSettings.serverFolders.optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const appId = input.appId ?? (await vecAppId())
      await checkKind(appId, input.kind)
      if (input.kind === 'service' && !input.port) throw new TRPCError({code: 'BAD_REQUEST', message: 'A service needs the port it listens on'})
      const [row] = await db
        .insert(schema.components)
        .values({...input, appId, volumes: input.volumes ?? [], serverFolders: input.serverFolders ?? [], needsDatabase: input.needsDatabase ?? false})
        .onConflictDoNothing({target: schema.components.key})
        .returning({id: schema.components.id})
      if (!row) throw new TRPCError({code: 'CONFLICT', message: `A component called ${input.key} already exists (keys are unique across apps)`})
      await audit(ctx.user, 'component.create', `component:${row.id}`, input, ctx.ip)
      return row
    }),

  /**
   * Changing a default prefix only affects new deployments; existing hostnames are stored per deployment. Run settings
   * apply from the component's next deploy.
   */
  update: protectedProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        name: z.string().min(1).optional(),
        repo: z.string().min(1).optional(),
        defaultPrefix: prefix.optional(),
        required: z.boolean().optional(),
        image: runSettings.image.optional(),
        port: runSettings.port.optional(),
        healthPath: runSettings.healthPath.optional(),
        volumes: runSettings.volumes.optional(),
        migrateCommand: runSettings.migrateCommand.optional(),
        needsDatabase: runSettings.needsDatabase.optional(),
        serverFolders: runSettings.serverFolders.optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const {id, ...rest} = input
      const [c] = await db.select().from(schema.components).where(eq(schema.components.id, id))
      if (!c) throw new TRPCError({code: 'NOT_FOUND'})
      if (c.appId === (await vecAppId()) && Object.keys(rest).some((k) => ['port', 'healthPath', 'volumes', 'migrateCommand', 'needsDatabase'].includes(k)))
        throw new TRPCError({code: 'BAD_REQUEST', message: "VEC's components are run as the agent knows them; those settings are for other apps"})
      if (c.kind === 'service' && rest.port === null) throw new TRPCError({code: 'BAD_REQUEST', message: 'A service needs the port it listens on'})
      await db.update(schema.components).set(rest).where(eq(schema.components.id, id))
      await audit(ctx.user, 'component.update', `component:${id}`, rest, ctx.ip)
    }),
})

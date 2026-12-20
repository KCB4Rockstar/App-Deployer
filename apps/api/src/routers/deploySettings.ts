import {z} from 'zod'
import {eq, isNotNull} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {audit} from '../audit.ts'
import {BUCKET_NAME, BUCKET_PROVIDERS, CF_ACCOUNT_ID, KEY_PREFIX, S3_REGION, SPACES_REGION, backupTarget, checkTarget} from '../deploy/bucket.ts'
import {AUTO_KEEP_DEFAULT, AUTO_REASONS, autoKeep, automaticToPrune, nextDue, nightlyConfig, prune, pruneAutomatic, setAutoKeep, setNightlyConfig} from '../deploy/nightly.ts'
import {github, versionChanges} from '../deploy/changes.ts'
import {listTags, registryCredentials, removeShared, setShared} from '../deploy/settings.ts'

/** Some component's image, to check pull credentials against (null before any component has one). */
async function someImage() {
  const [c] = await db.select({image: schema.components.image}).from(schema.components).where(isNotNull(schema.components.image)).limit(1)
  return c?.image ?? null
}

/** Without an image to try, checks that the token is valid for that user and has read:packages (classic tokens list their scopes). */
async function checkPullToken(username: string, token: string) {
  const res = await github('/user', token)
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  const login = ((await res.json()) as {login?: string}).login ?? ''
  if (login.toLowerCase() !== username.toLowerCase()) throw new Error(`the token belongs to ${login}, not ${username}`)
  const scopes = (res.headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim())
  if (!scopes.includes('read:packages') && !scopes.includes('write:packages')) throw new Error('the token needs the read:packages scope (a classic token)')
}

export const deploySettingsRouter = router({
  get: protectedProcedure.query(async () => {
    const rows = await db.select().from(schema.sharedSettings)
    const reg = rows.filter((r) => r.scope === 'registry')
    const env = rows.filter((r) => r.scope === 'env')
    const bk = rows.filter((r) => r.scope === 'backup')
    const plain = (k: string) => {
      const r = bk.find((x) => x.key === k)
      return r ? decryptSecret(r.valueEnc) : null
    }
    return {
      backup: {
        provider: plain('provider') ?? (plain('region') ? 'spaces' : null),
        region: plain('region'),
        accountId: plain('accountId'),
        endpoint: plain('endpoint'),
        /** The Cloudflare account the tunnels use, offered as R2's. */
        cloudflareAccountId: (await db.select({a: schema.cloudflareTunnels.accountId}).from(schema.cloudflareTunnels).limit(1))[0]?.a ?? null,
        bucket: plain('bucket'),
        prefix: plain('prefix') ?? 'app-deployer-backups',
        accessKeyId: plain('accessKeyId'),
        hasSecret: bk.some((r) => r.key === 'secretAccessKey'),
        updatedAt: bk.find((r) => r.key === 'secretAccessKey')?.updatedAt ?? null,
        nightly: await nightlyConfig().then((c) => ({...c, next: c.enabled ? nextDue(new Date(), c.hourUtc).toISOString() : null})),
        /** Automatic backups (before an update, a move...) each client keeps; null until saved once. */
        autoKeep: await autoKeep(),
        autoKeepDefault: AUTO_KEEP_DEFAULT,
        autoReasons: [...AUTO_REASONS],
      },
      registry: {
        username: (() => {
          const u = reg.find((r) => r.key === 'username')
          return u ? decryptSecret(u.valueEnc) : null
        })(),
        hasToken: reg.some((r) => r.key === 'token'),
        updatedAt: reg.find((r) => r.key === 'token')?.updatedAt ?? null,
      },
      releaseNotes: {
        hasToken: reg.some((r) => r.key === 'githubToken'),
        updatedAt: reg.find((r) => r.key === 'githubToken')?.updatedAt ?? null,
      },
    }
  }),

  /**
   * Saves the bucket backups go to (R2, Spaces or another S3), after writing and removing a test object with the key. Leave the secret
   * empty to keep the stored one.
   */
  setBackup: protectedProcedure
    .input(
      z
        .object({
        provider: z.enum(BUCKET_PROVIDERS),
        region: z.string().max(30),
        accountId: z.string().trim().toLowerCase().max(40),
        endpoint: z.string().trim().max(200),
        bucket: z.string().regex(BUCKET_NAME, 'A bucket name: lowercase letters, digits and dashes'),
        prefix: z.string().regex(KEY_PREFIX, 'Folder names separated by /').max(200),
        accessKeyId: z.string().min(10).max(200),
        secretAccessKey: z.string().max(200),
      })
        .superRefine((v, c) => {
          const bad = (path: string, message: string) => c.addIssue({code: 'custom', path: [path], message})
          if (v.provider === 'spaces' && !SPACES_REGION.test(v.region)) bad('region', 'A Spaces region like nyc3 or fra1')
          if (v.provider === 'r2' && !CF_ACCOUNT_ID.test(v.accountId)) bad('accountId', 'The Cloudflare account id: 32 letters and digits')
          if (v.provider === 's3' && v.region && !S3_REGION.test(v.region)) bad('region', 'A region like us-east-1')
          if (v.provider === 's3' && v.endpoint && !/^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(v.endpoint)) bad('endpoint', 'An https:// address, with no path')
        }),
    )
    .mutation(async ({ctx, input}) => {
      const stored = await backupTarget()
      const secretAccessKey = input.secretAccessKey || stored?.secretAccessKey
      if (!secretAccessKey) throw new TRPCError({code: 'BAD_REQUEST', message: 'Enter the secret key'})
      const target = {
        ...input,
        region: input.provider === 'r2' ? 'auto' : input.region,
        accountId: input.provider === 'r2' ? input.accountId : '',
        endpoint: input.provider === 's3' ? input.endpoint.replace(/\/+$/, '') : '',
        secretAccessKey,
      }
      try {
        await checkTarget(target)
      } catch (e) {
        throw new TRPCError({code: 'BAD_REQUEST', message: `The bucket didn't accept it: ${(e as Error).message}`})
      }
      for (const k of ['provider', 'region', 'accountId', 'endpoint', 'bucket', 'prefix', 'accessKeyId'] as const)
        await setShared('backup', k, target[k], false, ctx.user.label)
      await setShared('backup', 'secretAccessKey', secretAccessKey, true, ctx.user.label)
      await audit(ctx.user, 'settings.backup', 'settings:backup', {provider: input.provider, region: target.region, bucket: input.bucket, prefix: input.prefix}, ctx.ip)
    }),

  /** Turns nightly backups on or off, and sets when they start (an hour in UTC) and how many days they're kept. */
  setNightly: protectedProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        hourUtc: z.number().int().min(0).max(23),
        keepDays: z.number().int().min(1).max(365),
        localKeepDays: z.number().int().min(1).max(365),
      }),
    )
    .mutation(async ({ctx, input}) => {
      if (input.enabled && !(await backupTarget()))
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up the backup bucket first'})
      await setNightlyConfig(input, ctx.user.label)
      await audit(ctx.user, 'settings.nightly', 'settings:backup', input, ctx.ip)
      // A shorter keep applies straight away rather than at the next hourly check.
      if (input.enabled) await prune(input.keepDays)
    }),

  /** What keeping `keep` automatic backups per client would delete now. */
  autoKeepPreview: protectedProcedure.input(z.object({keep: z.number().int().min(1).max(100)})).query(async ({input}) => {
    const rows = await automaticToPrune(input.keep)
    const clients = new Set(rows.map((b) => b.codename ?? b.databaseName))
    return {count: rows.length, bytes: rows.reduce((n, b) => n + (b.sizeBytes ?? 0), 0), clients: [...clients].sort()}
  }),

  /** Sets how many automatic backups each client keeps, and deletes the older ones straight away. */
  setAutoKeep: protectedProcedure.input(z.object({keep: z.number().int().min(1).max(100)})).mutation(async ({ctx, input}) => {
    if (!(await backupTarget())) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up the backup bucket first'})
    await setAutoKeep(input.keep, ctx.user.label)
    const r = await pruneAutomatic(input.keep)
    await audit(ctx.user, 'settings.auto_backups', 'settings:backup', {keep: input.keep, deleted: r.deleted}, ctx.ip)
    return r
  }),

  /** Saves GHCR pull credentials after checking they can list a component image's tags (or, with none yet, the token itself). */
  setRegistry: protectedProcedure
    .input(z.object({username: z.string().min(1).max(100), token: z.string().min(10).max(400)}))
    .mutation(async ({ctx, input}) => {
      const image = await someImage()
      let versions: string[] = []
      try {
        if (image) versions = await listTags(image, {username: input.username, password: input.token})
        else await checkPullToken(input.username, input.token)
      } catch (e) {
        throw new TRPCError({code: 'BAD_REQUEST', message: `GHCR didn't accept it: ${(e as Error).message}`})
      }
      await setShared('registry', 'username', input.username, false, ctx.user.label)
      await setShared('registry', 'token', input.token, true, ctx.user.label)
      await audit(ctx.user, 'settings.registry', 'settings:registry', {username: input.username}, ctx.ip)
      return {versions}
    }),

  /**
   * Saves (or with null, removes) a GitHub token that can read the component repos, used only to show what changed
   * between two versions. Checked first against a component's repo, or with no repo set yet, against GitHub's /user.
   */
  setGithubToken: protectedProcedure.input(z.object({token: z.string().min(10).max(400).nullable()})).mutation(async ({ctx, input}) => {
    if (input.token === null) await removeShared('registry', 'githubToken')
    else {
      const [c] = await db.select({repo: schema.components.repo}).from(schema.components).where(isNotNull(schema.components.repo)).limit(1)
      const res = await github(c?.repo ? `/repos/${c.repo}/tags?per_page=1` : '/user', input.token)
      if (!res.ok) throw new TRPCError({code: 'BAD_REQUEST', message: `GitHub answered ${res.status}: the token needs read access to the repos' contents.`})
      await setShared('registry', 'githubToken', input.token, true, ctx.user.label)
    }
    await audit(ctx.user, 'settings.github_token', 'settings:registry', {removed: input.token === null}, ctx.ip)
  }),

  /** The commits between two versions of a component. */
  changes: protectedProcedure
    .input(z.object({component: z.string(), from: z.string().regex(/^\d+\.\d+\.\d+$/), to: z.string().regex(/^\d+\.\d+\.\d+$/)}))
    .query(async ({input}) => {
      const [c] = await db.select({repo: schema.components.repo}).from(schema.components).where(eq(schema.components.key, input.component))
      if (!c) throw new TRPCError({code: 'NOT_FOUND'})
      return versionChanges(c.repo, input.from, input.to)
    }),

  /** Release versions of a component's image, newest first. */
  versions: protectedProcedure.input(z.object({component: z.string()})).query(async ({input}) => {
    const [c] = await db.select().from(schema.components).where(eq(schema.components.key, input.component))
    if (!c?.image) return {versions: [] as string[], error: `${c?.name ?? input.component} isn't deployable yet`}
    const creds = await registryCredentials()
    if (!creds) return {versions: [] as string[], error: 'No GHCR pull token yet. Add one in Settings → Deploy.'}
    try {
      return {versions: await listTags(c.image, creds), error: null}
    } catch (e) {
      return {versions: [] as string[], error: (e as Error).message}
    }
  }),
})

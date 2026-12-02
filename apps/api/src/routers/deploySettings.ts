import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {audit} from '../audit.ts'
import {ENV_KEY, KNOWN_SHARED, MANAGED_KEYS, listTags, registryCredentials, removeShared, setShared} from '../deploy/settings.ts'

async function backendImage() {
  const [c] = await db.select({image: schema.components.image}).from(schema.components).where(eq(schema.components.key, 'backend'))
  if (!c?.image) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The backend component has no image set'})
  return c.image
}

export const deploySettingsRouter = router({
  get: protectedProcedure.query(async () => {
    const rows = await db.select().from(schema.sharedSettings)
    const reg = rows.filter((r) => r.scope === 'registry')
    const env = rows.filter((r) => r.scope === 'env')
    const keys = [...new Set([...KNOWN_SHARED.map((k) => k.key), ...env.map((r) => r.key)])]
    return {
      registry: {
        username: (() => {
          const u = reg.find((r) => r.key === 'username')
          return u ? decryptSecret(u.valueEnc) : null
        })(),
        hasToken: reg.some((r) => r.key === 'token'),
        updatedAt: reg.find((r) => r.key === 'token')?.updatedAt ?? null,
      },
      shared: keys.map((key) => {
        const known = KNOWN_SHARED.find((k) => k.key === key)
        const row = env.find((r) => r.key === key)
        const secret = row?.secret ?? known?.secret ?? true
        return {
          key,
          about: known?.about ?? null,
          known: !!known,
          secret,
          set: !!row,
          value: row && !secret ? decryptSecret(row.valueEnc) : null,
          updatedBy: row?.updatedBy ?? null,
          updatedAt: row?.updatedAt ?? null,
        }
      }),
    }
  }),

  /** Saves GHCR pull credentials after checking they can list the backend's tags. */
  setRegistry: protectedProcedure
    .input(z.object({username: z.string().min(1).max(100), token: z.string().min(10).max(400)}))
    .mutation(async ({ctx, input}) => {
      const image = await backendImage()
      let versions: string[]
      try {
        versions = await listTags(image, {username: input.username, password: input.token})
      } catch (e) {
        throw new TRPCError({code: 'BAD_REQUEST', message: `GHCR didn't accept it: ${(e as Error).message}`})
      }
      await setShared('registry', 'username', input.username, false, ctx.user.email)
      await setShared('registry', 'token', input.token, true, ctx.user.email)
      await audit(ctx.user, 'settings.registry', 'settings:registry', {username: input.username}, ctx.ip)
      return {versions}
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

  setShared: protectedProcedure
    .input(z.object({key: z.string().regex(ENV_KEY, 'Use UPPER_CASE letters, digits and _'), value: z.string().max(10_000), secret: z.boolean()}))
    .mutation(async ({ctx, input}) => {
      if (MANAGED_KEYS.has(input.key))
        throw new TRPCError({code: 'BAD_REQUEST', message: `${input.key} is set per deployment by the dashboard`})
      await setShared('env', input.key, input.value, input.secret, ctx.user.email)
      await audit(ctx.user, 'settings.shared_set', `setting:${input.key}`, {key: input.key, secret: input.secret}, ctx.ip)
    }),

  removeShared: protectedProcedure.input(z.object({key: z.string()})).mutation(async ({ctx, input}) => {
    await removeShared('env', input.key)
    await audit(ctx.user, 'settings.shared_remove', `setting:${input.key}`, {key: input.key}, ctx.ip)
  }),

  /** Shows one secret value. Every reveal is in the audit log. */
  revealShared: protectedProcedure.input(z.object({key: z.string()})).mutation(async ({ctx, input}) => {
    const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'env'))
    const row = rows.find((r) => r.key === input.key)
    if (!row) throw new TRPCError({code: 'NOT_FOUND'})
    await audit(ctx.user, 'settings.shared_reveal', `setting:${input.key}`, {key: input.key}, ctx.ip)
    return {value: decryptSecret(row.valueEnc)}
  }),
})

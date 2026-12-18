import {z} from 'zod'
import {TRPCError} from '@trpc/server'
import {eq} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {vecAppId} from '../apps.ts'
import {GhcrImage} from '@deployer/shared'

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

export const componentsRouter = router({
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

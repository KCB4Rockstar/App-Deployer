import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'

const prefix = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits and dashes')
  .max(30)

export const componentsRouter = router({
  list: protectedProcedure.query(() =>
    db.select().from(schema.components).orderBy(schema.components.sort, schema.components.key),
  ),

  create: protectedProcedure
    .input(
      z.object({
        key: z.string().regex(/^[a-z0-9-]+$/),
        name: z.string().min(1),
        repo: z.string().min(1),
        kind: z.enum(['api', 'spa']),
        defaultPrefix: prefix,
      }),
    )
    .mutation(async ({ctx, input}) => {
      const [row] = await db.insert(schema.components).values(input).returning({id: schema.components.id})
      await audit(ctx.user, 'component.create', `component:${row!.id}`, input, ctx.ip)
      return row!
    }),

  /** Changing a default prefix only affects new deployments; existing hostnames are stored per deployment. */
  update: protectedProcedure
    .input(z.object({id: z.string().uuid(), name: z.string().min(1).optional(), repo: z.string().min(1).optional(), defaultPrefix: prefix.optional()}))
    .mutation(async ({ctx, input}) => {
      const {id, ...rest} = input
      await db.update(schema.components).set(rest).where(eq(schema.components.id, id))
      await audit(ctx.user, 'component.update', `component:${id}`, rest, ctx.ip)
    }),
})

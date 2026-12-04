// Settings → Users: only the user "admin" can see and change the list.
import {TRPCError} from '@trpc/server'
import {desc, eq, sql} from 'drizzle-orm'
import {z} from 'zod'
import {router, protectedProcedure} from '../trpc.ts'
import {db, authSchema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {ADMIN, USERNAME, createUser, deleteUser, setPassword, usernameTaken} from '../users.ts'

const adminProcedure = protectedProcedure.use(async ({ctx, next}) => {
  const [me] = await db.select({username: authSchema.user.username}).from(authSchema.user).where(eq(authSchema.user.id, ctx.user.id))
  if (me?.username !== ADMIN) throw new TRPCError({code: 'FORBIDDEN', message: `Only the user "${ADMIN}" can manage users.`})
  return next()
})

const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(USERNAME, 'Use 3 to 30 characters: letters, digits, dots and underscores.')
const password = z.string().min(8, 'Use at least 8 characters.').max(128)

async function target(id: string) {
  const [u] = await db.select({id: authSchema.user.id, username: authSchema.user.username}).from(authSchema.user).where(eq(authSchema.user.id, id))
  if (!u) throw new TRPCError({code: 'NOT_FOUND', message: 'That user no longer exists.'})
  return u
}

export const usersRouter = router({
  list: adminProcedure.query(async () => {
    const u = authSchema.user
    return db
      .select({
        id: u.id,
        username: u.username,
        name: u.name,
        createdAt: u.createdAt,
        twoFactorEnabled: u.twoFactorEnabled,
        passkeys: sql<number>`(select count(*)::int from ${authSchema.passkey} p where p.user_id = ${u.id})`,
        lastActive: sql<string | null>`(select max(s.updated_at) from ${authSchema.session} s where s.user_id = ${u.id})`,
      })
      .from(u)
      .orderBy(desc(sql`${u.username} = ${ADMIN}`), u.username)
  }),

  create: adminProcedure
    .input(z.object({username, name: z.string().trim().max(80).optional(), password}))
    .mutation(async ({ctx, input}) => {
      if (await usernameTaken(input.username)) throw new TRPCError({code: 'CONFLICT', message: `The username ${input.username} is taken.`})
      const user = await createUser(input.username, input.name || input.username, input.password)
      await audit(ctx.user, 'user.create', `user:${user.id}`, {username: input.username}, ctx.ip)
      return {id: user.id}
    }),

  setPassword: adminProcedure.input(z.object({id: z.string(), password})).mutation(async ({ctx, input}) => {
    const u = await target(input.id)
    if (u.id === ctx.user.id) throw new TRPCError({code: 'BAD_REQUEST', message: 'Change your own password under Settings → Security.'})
    await setPassword(u.id, input.password)
    await audit(ctx.user, 'user.password', `user:${u.id}`, {username: u.username}, ctx.ip)
    return {ok: true}
  }),

  remove: adminProcedure.input(z.object({id: z.string()})).mutation(async ({ctx, input}) => {
    const u = await target(input.id)
    if (u.username === ADMIN) throw new TRPCError({code: 'BAD_REQUEST', message: `The user "${ADMIN}" can't be deleted.`})
    if (u.id === ctx.user.id) throw new TRPCError({code: 'BAD_REQUEST', message: "You can't delete yourself."})
    await deleteUser(u.id)
    await audit(ctx.user, 'user.delete', `user:${u.id}`, {username: u.username}, ctx.ip)
    return {ok: true}
  }),
})

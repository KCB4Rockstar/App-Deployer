import {initTRPC, TRPCError} from '@trpc/server'
import type {CreateFastifyContextOptions} from '@trpc/server/adapters/fastify'
import {fromNodeHeaders} from 'better-auth/node'
import {auth} from './auth.ts'
import {db} from './db/index.ts'

export async function createContext({req}: CreateFastifyContextOptions) {
  const session = await auth.api.getSession({headers: fromNodeHeaders(req.headers)})
  return {db, session, ip: req.ip}
}
export type Context = Awaited<ReturnType<typeof createContext>>

// Stack traces stay on the server: tRPC would otherwise send them to the browser whenever NODE_ENV isn't set.
const t = initTRPC.context<Context>().create({isDev: process.env.NODE_ENV === 'development'})

export const router = t.router

export const protectedProcedure = t.procedure.use(({ctx, next}) => {
  if (!ctx.session) throw new TRPCError({code: 'UNAUTHORIZED'})
  const user = ctx.session.user
  // label: how this user shows in the audit log and task history (their username; the email for old accounts).
  return next({ctx: {...ctx, user: {...user, label: user.username ?? user.email}}})
})

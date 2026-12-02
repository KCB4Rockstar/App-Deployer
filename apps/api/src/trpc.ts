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

const t = initTRPC.context<Context>().create()

export const router = t.router

export const protectedProcedure = t.procedure.use(({ctx, next}) => {
  if (!ctx.session) throw new TRPCError({code: 'UNAUTHORIZED'})
  return next({ctx: {...ctx, user: ctx.session.user}})
})

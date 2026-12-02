import Fastify from 'fastify'
import cors from '@fastify/cors'
import {fastifyTRPCPlugin, type FastifyTRPCPluginOptions} from '@trpc/server/adapters/fastify'
import {env} from './env.ts'
import {auth} from './auth.ts'
import {appRouter, type AppRouter} from './routers/index.ts'
import {createContext} from './trpc.ts'
import {startAgentHub} from './agent/hub.ts'
import {seed} from './seed.ts'
import {pool} from './db/index.ts'

await seed()

const app = Fastify({logger: {level: 'info'}, trustProxy: true})
await app.register(cors, {origin: env.WEB_ORIGIN, credentials: true})

app.get('/healthz', async () => {
  await pool.query('select 1')
  return {ok: true}
})

// Better Auth speaks Fetch Request/Response; bridge Fastify to it.
app.route({
  method: ['GET', 'POST'],
  url: '/api/auth/*',
  async handler(req, reply) {
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.append(k, String(v))
    const res = await auth.handler(
      new Request(new URL(req.url, env.WEB_ORIGIN), {
        method: req.method,
        headers,
        body: req.body ? JSON.stringify(req.body) : undefined,
      }),
    )
    reply.status(res.status)
    res.headers.forEach((value, key) => {
      if (key !== 'set-cookie') reply.header(key, value)
    })
    const cookies = res.headers.getSetCookie()
    if (cookies.length) reply.header('set-cookie', cookies)
    return reply.send(res.body ? await res.text() : null)
  },
})

await app.register(fastifyTRPCPlugin, {
  prefix: '/trpc',
  trpcOptions: {
    router: appRouter,
    createContext,
    onError({path, error}) {
      if (error.code === 'INTERNAL_SERVER_ERROR') app.log.error({path, err: error}, 'tRPC error')
    },
  } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
})

await app.listen({port: env.PORT, host: '127.0.0.1'})
await startAgentHub(env.AGENT_PORT)

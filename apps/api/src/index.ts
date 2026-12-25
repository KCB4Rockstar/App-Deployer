import {existsSync} from 'node:fs'
import {ensureAdminUser} from './users.ts'
import {fileURLToPath} from 'node:url'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import {fastifyTRPCPlugin, type FastifyTRPCPluginOptions} from '@trpc/server/adapters/fastify'
import {env} from './env.ts'
import {auth} from './auth.ts'
import {appRouter, type AppRouter} from './routers/index.ts'
import {createContext} from './trpc.ts'
import {agentRoutes, startAgentHub} from './agent/hub.ts'
import {handoverRoutes} from './deploy/handover.ts'
import {failOrphanedJobs} from './deploy/jobs.ts'
import {startNightlyBackups} from './deploy/nightly.ts'
import {startAlerts} from './deploy/alerts.ts'
import {startMetrics} from './deploy/metrics.ts'
import {startBackendEvents} from './deploy/backendEvents.ts'
import {startRequestStats} from './deploy/requests.ts'
import {pool} from './db/index.ts'
import {siteUploadRoutes} from './deploy/siteUploads.ts'

await failOrphanedJobs()

// maxParamLength: batched tRPC calls put every procedure name in one path segment ("a.list,b.versions,…"). Past
// Fastify's default of 100 characters the route doesn't match, and the page gets a plain 404 it can't read.
const app = Fastify({logger: {level: 'info'}, trustProxy: true, routerOptions: {maxParamLength: 5000}})
await app.register(cors, {origin: [env.WEB_ORIGIN, ...env.EXTRA_ORIGINS], credentials: true})

app.get('/healthz', async () => {
  await pool.query('select 1')
  return {ok: true, ...(env.APP_VERSION ? {version: env.APP_VERSION} : {})}
})
handoverRoutes(app)
siteUploadRoutes(app)
// AGENT_PORT=0: agents connect on this same port (the dashboard's image, behind one hostname).
if (env.AGENT_PORT === 0) await agentRoutes(app)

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

// Production: serve the built dashboard (apps/web/dist) from this same port, so one address carries everything.
// In development Vite serves the pages on 5190 and proxies /api and /trpc here instead.
const webDist = fileURLToPath(new URL('../../web/dist/', import.meta.url))
if (existsSync(webDist + 'index.html')) {
  // Files are looked up on each request (wildcard), so a rebuild of the web app is served without a restart.
  await app.register(fastifyStatic, {root: webDist, wildcard: true, maxAge: '1h', index: false})
  // Hashed assets are safe to cache forever; index.html must not be cached so new builds are picked up.
  app.get('/', (_req, reply) => reply.header('cache-control', 'no-store').sendFile('index.html', webDist, {maxAge: 0}))
  app.setNotFoundHandler((req, reply) => {
    // A missing script or stylesheet is a 404, not the page: the browser would refuse to run HTML as a script.
    if (req.method !== 'GET' || req.url.startsWith('/trpc') || req.url.startsWith('/api/') || req.url.startsWith('/assets/'))
      return reply.code(404).send({error: 'not found'})
    return reply.header('cache-control', 'no-store').sendFile('index.html', webDist, {maxAge: 0})
  })
  app.log.info(`serving the dashboard from ${webDist}`)
}

await ensureAdminUser()
await app.listen({port: env.PORT, host: env.HOST})
if (env.AGENT_PORT !== 0) await startAgentHub(env.AGENT_PORT)
startNightlyBackups()
startAlerts()
startMetrics()
startBackendEvents()
startRequestStats()

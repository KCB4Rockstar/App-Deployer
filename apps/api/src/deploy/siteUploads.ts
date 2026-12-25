// Zips of static sites, uploaded from the browser in parts (Cloudflare turns away a request body over 100 MB, and a
// slow upload in one request could outlast its 100 seconds), kept on this machine's disk until the site is deployed
// or for 12 hours. The server's agent downloads the zip from here (/agent/site-zip/<id>/<token>): only with the
// token made for that deploy, which nothing else sees.
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir, open, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {FastifyInstance, FastifyRequest} from 'fastify'
import {fromNodeHeaders} from 'better-auth/node'
import {z} from 'zod'
import {auth} from '../auth.ts'
import {analyzeSite, zipEntries, zipText, type SiteAnalysis} from './siteZip.ts'

export const SITE_CHUNK = 16 * 1024 * 1024
export const SITE_MAX_ZIP = 2 * 1024 * 1024 * 1024
const KEEP_MS = 12 * 3600_000
const DIR = join(tmpdir(), 'deployer-site-uploads')

type Upload = {
  id: string
  userId: string
  fileName: string
  file: string
  size: number
  received: number
  createdAt: number
  sha256: string | null
  analysis: SiteAnalysis | null
  /** The hash of the token the agent downloads it with, once a deploy has asked for it. */
  tokenHash: Buffer | null
  writing: boolean
}
const uploads = new Map<string, Upload>()

const sha = (s: string) => createHash('sha256').update(s).digest()

async function drop(u: Upload) {
  uploads.delete(u.id)
  await rm(u.file, {force: true})
}

setInterval(() => {
  for (const u of uploads.values()) if (Date.now() - u.createdAt > KEEP_MS) void drop(u)
}, 15 * 60_000).unref()

/** A finished upload of this user's, for a deploy. */
export function finishedUpload(id: string, userId: string) {
  const u = uploads.get(id)
  if (!u || u.userId !== userId) throw new Error('That upload is gone (uploads are kept for 12 hours, and until the dashboard restarts). Upload the zip again.')
  if (!u.sha256 || !u.analysis) throw new Error("That upload isn't finished")
  return u
}

/**
 * Where the agent downloads it, good until the upload is dropped: a path, which the agent fetches from the address it's
 * connected to this dashboard through (agents reach it in different ways, a local address or the public one).
 */
export function agentDownload(u: Upload) {
  const token = randomBytes(32).toString('hex')
  u.tokenHash = sha(token)
  return {url: `/agent/site-zip/${u.id}/${token}`, sha256: u.sha256!, size: u.size}
}

export async function dropUpload(id: string) {
  const u = uploads.get(id)
  if (u) await drop(u)
}

async function sessionUser(req: FastifyRequest) {
  const s = await auth.api.getSession({headers: fromNodeHeaders(req.headers)})
  return s?.user ?? null
}

/** The browser's side: start an upload, send its parts in order, finish it (which reads what the site is). */
export function siteUploadRoutes(app: FastifyInstance) {
  app.post('/api/site-uploads', async (req, reply) => {
    const user = await sessionUser(req)
    if (!user) return reply.code(401).send({error: 'Sign in first'})
    const body = z.object({fileName: z.string().max(255), size: z.number().int().positive()}).safeParse(req.body)
    if (!body.success) return reply.code(400).send({error: 'Bad request'})
    if (!/\.zip$/i.test(body.data.fileName)) return reply.code(400).send({error: 'Upload a .zip file'})
    if (body.data.size > SITE_MAX_ZIP) return reply.code(413).send({error: 'The zip is over 2 GB'})
    await mkdir(DIR, {recursive: true})
    const id = randomUUID()
    const file = join(DIR, `${id}.zip`)
    await (await open(file, 'w', 0o600)).close()
    uploads.set(id, {
      id,
      userId: user.id,
      fileName: body.data.fileName,
      file,
      size: body.data.size,
      received: 0,
      createdAt: Date.now(),
      sha256: null,
      analysis: null,
      tokenHash: null,
      writing: false,
    })
    return {id, chunkSize: SITE_CHUNK}
  })

  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', {parseAs: 'buffer', bodyLimit: SITE_CHUNK + 1024}, (_req, body, done) => done(null, body))
    scope.put<{Params: {id: string}; Querystring: {offset?: string}}>('/api/site-uploads/:id', {bodyLimit: SITE_CHUNK + 1024}, async (req, reply) => {
      const user = await sessionUser(req)
      const u = uploads.get(req.params.id)
      if (!user || !u || u.userId !== user.id) return reply.code(404).send({error: 'No such upload'})
      const chunk = req.body as Buffer
      const offset = Number(req.query.offset)
      // A part sent again (its answer was lost) is fine; one out of order isn't.
      if (offset + chunk.length <= u.received) return {received: u.received}
      if (offset !== u.received || u.writing || u.sha256) return reply.code(409).send({error: `Expected the part at ${u.received}`, received: u.received})
      if (u.received + chunk.length > u.size) return reply.code(400).send({error: 'More than the size given'})
      u.writing = true
      try {
        const fh = await open(u.file, 'r+')
        await fh.write(chunk, 0, chunk.length, offset)
        await fh.close()
        u.received += chunk.length
      } finally {
        u.writing = false
      }
      return {received: u.received}
    })
  })

  app.post<{Params: {id: string}}>('/api/site-uploads/:id/finish', async (req, reply) => {
    const user = await sessionUser(req)
    const u = uploads.get(req.params.id)
    if (!user || !u || u.userId !== user.id) return reply.code(404).send({error: 'No such upload'})
    if (u.received !== u.size) return reply.code(409).send({error: `Only ${u.received} of ${u.size} bytes arrived`})
    if (!u.analysis) {
      try {
        const h = createHash('sha256')
        for await (const b of createReadStream(u.file)) h.update(b as Buffer)
        const entries = await zipEntries(u.file)
        u.analysis = await analyzeSite(entries, (e) => zipText(u.file, e))
        u.sha256 = h.digest('hex')
      } catch (e) {
        await drop(u)
        return reply.code(400).send({error: (e as Error).message})
      }
    }
    return {id: u.id, fileName: u.fileName, size: u.size, analysis: u.analysis}
  })

  app.delete<{Params: {id: string}}>('/api/site-uploads/:id', async (req, reply) => {
    const user = await sessionUser(req)
    const u = uploads.get(req.params.id)
    if (user && u && u.userId === user.id) await drop(u)
    return reply.code(204).send()
  })
}

/** The agent's side: the zip, in parts on request (Range), so a cut download continues where it stopped. */
export function siteZipAgentRoute(app: FastifyInstance) {
  app.get<{Params: {id: string; token: string}}>('/agent/site-zip/:id/:token', async (req, reply) => {
    const u = uploads.get(req.params.id)
    const given = sha(req.params.token)
    if (!u?.tokenHash || !timingSafeEqual(u.tokenHash, given)) return reply.code(404).send()
    const {size} = await stat(u.file)
    reply.header('accept-ranges', 'bytes').type('application/zip')
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!range) return reply.header('content-length', size).send(createReadStream(u.file))
    const start = Number(range[1])
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start >= size || start > end) return reply.code(416).header('content-range', `bytes */${size}`).send()
    return reply
      .code(206)
      .header('content-range', `bytes ${start}-${end}/${size}`)
      .header('content-length', end - start + 1)
      .send(createReadStream(u.file, {start, end}))
  })
}

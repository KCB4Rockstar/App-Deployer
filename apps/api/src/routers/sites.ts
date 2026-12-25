// Uploaded static sites: the form's choices and checks, deploying a new site or a new release of one, going back,
// changing how it's served, and removing it. The zip itself arrives through /api/site-uploads (deploy/siteUploads.ts).
import {and, desc, eq, or, sql} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {z} from 'zod'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {startJob} from '../deploy/jobs.ts'
import {hostnameProblems, isMainName, labelHosts} from '../deploy/hostnames.ts'
import {SITES_AGENT_SINCE, deploySiteJob, removeSiteJob, siteCode, siteServerProblem, siteZone} from '../deploy/sites.ts'
import {SITE_CHUNK, SITE_MAX_ZIP, finishedUpload} from '../deploy/siteUploads.ts'

const Entry = z.string().regex(/^[A-Za-z0-9._ ()@+-]+$/)
const Label = z
  .string()
  .max(63)
  .transform((s) => s.toLowerCase().trim())

async function loadSite(code: string) {
  const [site] = await db.select().from(schema.sites).where(eq(schema.sites.code, code))
  if (!site) throw new TRPCError({code: 'NOT_FOUND', message: 'No such site'})
  return site
}

async function serverOf(id: string) {
  const [server] = await db.select().from(schema.servers).where(eq(schema.servers.id, id))
  if (!server) throw new TRPCError({code: 'NOT_FOUND', message: 'No such server'})
  return server
}

async function assertServer(server: typeof schema.servers.$inferSelect) {
  const problem = await siteServerProblem(server)
  if (problem) throw new TRPCError({code: 'PRECONDITION_FAILED', message: problem})
}

/** The upload, with the folder and start file checked against what's in it. */
function checkedUpload(uploadId: string, userId: string, root: string, entry: string) {
  let u
  try {
    u = finishedUpload(uploadId, userId)
  } catch (e) {
    throw new TRPCError({code: 'NOT_FOUND', message: (e as Error).message})
  }
  const folder = u.analysis!.folders.find((f) => f.path === root)
  if (!folder) throw new TRPCError({code: 'BAD_REQUEST', message: `The zip has no site folder ${root || '(top level)'}`})
  if (!folder.htmlFiles.includes(entry)) throw new TRPCError({code: 'BAD_REQUEST', message: `${entry} isn't at the top of ${root || 'the zip'}`})
  return u
}

async function hostCheck(label: string, server: {kind: string}, exceptSiteId?: string) {
  const zone = await siteZone()
  if (!zone) return {hosts: [] as string[], problems: ['Set a base DNS zone in Settings → Providers first'], takeOver: []}
  if (!isMainName(label)) return {hosts: [], problems: ['Letters, digits and dashes, up to 63, starting and ending with a letter or digit; or @ for the zone itself'], takeOver: []}
  const hosts = labelHosts(label, zone.domain)
  return {hosts, ...(await hostnameProblems(hosts, {zone, server, exceptSiteId}))}
}

const siteTasks = (code: string) => {
  const t = schema.serverTasks
  return and(eq(t.kind, 'site'), or(sql`${t.args}->'deploySite'->>'code' = ${code}`, sql`${t.args}->'removeSite'->>'code' = ${code}`))
}

export const sitesRouter = router({
  /** What the upload form offers: servers a site can go on (and why not), the zone, the upload limits. */
  formOptions: protectedProcedure.query(async () => {
    const zone = await siteZone()
    const servers = await db.select().from(schema.servers).orderBy(schema.servers.name)
    return {
      domain: zone?.domain ?? null,
      since: SITES_AGENT_SINCE,
      maxZip: SITE_MAX_ZIP,
      chunkSize: SITE_CHUNK,
      servers: await Promise.all(servers.map(async (s) => ({id: s.id, name: s.name, kind: s.kind, problem: await siteServerProblem(s)}))),
    }
  }),

  /** The hostnames a subdomain gives, and whether they fit. */
  checkName: protectedProcedure
    .input(z.object({label: Label, serverId: z.string().uuid().nullable(), exceptCode: z.string().optional()}))
    .query(async ({input}) => {
      const server = input.serverId ? await serverOf(input.serverId) : {kind: 'droplet'}
      const except = input.exceptCode ? (await loadSite(input.exceptCode)).id : undefined
      return hostCheck(input.label, server, except)
    }),

  list: protectedProcedure.query(async () => {
    return db
      .select({
        code: schema.sites.code,
        name: schema.sites.name,
        hostnames: schema.sites.hostnames,
        release: schema.sites.release,
        status: schema.sites.status,
        spa: schema.sites.spa,
        deployedAt: schema.sites.deployedAt,
        server: schema.servers.name,
        serverId: schema.servers.id,
      })
      .from(schema.sites)
      .innerJoin(schema.servers, eq(schema.servers.id, schema.sites.serverId))
      .orderBy(schema.sites.name)
  }),

  get: protectedProcedure.input(z.object({code: z.string()})).query(async ({input}) => {
    const site = await loadSite(input.code)
    const server = await serverOf(site.serverId)
    const t = schema.serverTasks
    const tasks = await db
      .select({id: t.id, status: t.status, args: t.args, error: t.error, requestedBy: t.requestedBy, createdAt: t.createdAt, finishedAt: t.finishedAt})
      .from(t)
      .where(siteTasks(site.code))
      .orderBy(desc(t.createdAt))
      .limit(20)
    return {site, server: {id: server.id, name: server.name, kind: server.kind}, serverProblem: await siteServerProblem(server), tasks}
  }),

  /** A new site from an upload: checks the name and the folder, then deploys it as r1. */
  create: protectedProcedure
    .input(
      z.object({
        uploadId: z.string().uuid(),
        name: z.string().trim().min(1).max(80),
        label: Label,
        serverId: z.string().uuid(),
        root: z.string().max(1000),
        entry: Entry,
        spa: z.boolean(),
        takeOver: z.boolean().default(false),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const server = await serverOf(input.serverId)
      await assertServer(server)
      checkedUpload(input.uploadId, ctx.user.id, input.root, input.entry)
      const {hosts, problems, takeOver} = await hostCheck(input.label, server)
      if (!input.takeOver) problems.push(...takeOver.map((t) => `${t.hostname} is ${t.now.join(' and ')}`))
      if (problems.length) throw new TRPCError({code: 'CONFLICT', message: problems.join('; ')})
      const code = await siteCode(input.label, input.name)
      const [site] = await db
        .insert(schema.sites)
        .values({code, name: input.name, serverId: server.id, hostnames: hosts, takeOver: takeOver.map((t) => t.hostname), entry: input.entry, spa: input.spa})
        .returning()
      const args = {deploySite: {code, release: 'r1', root: input.root, entry: input.entry, spa: input.spa, hostnames: hosts}}
      try {
        const r = await startJob({serverId: server.id, deploymentId: null, kind: 'site', args, requestedBy: ctx.user.label}, (job) =>
          deploySiteJob(job, site!.id, {uploadId: input.uploadId, userId: ctx.user.id, root: input.root, entry: input.entry, spa: input.spa}),
        )
        await audit(ctx.user, 'site.create', `site:${code}`, {hostnames: hosts, server: server.name, task: r.taskId}, ctx.ip)
        return {code, taskId: r.taskId}
      } catch (e) {
        await db.delete(schema.sites).where(eq(schema.sites.id, site!.id))
        throw e
      }
    }),

  /** A new release of a site from an upload. */
  upload: protectedProcedure
    .input(z.object({code: z.string(), uploadId: z.string().uuid(), root: z.string().max(1000), entry: Entry, spa: z.boolean()}))
    .mutation(async ({ctx, input}) => {
      const site = await loadSite(input.code)
      const server = await serverOf(site.serverId)
      await assertServer(server)
      checkedUpload(input.uploadId, ctx.user.id, input.root, input.entry)
      const release = `r${site.uploads + 1}`
      const args = {deploySite: {code: site.code, release, root: input.root, entry: input.entry, spa: input.spa, hostnames: site.hostnames}}
      const r = await startJob({serverId: server.id, deploymentId: null, kind: 'site', args, requestedBy: ctx.user.label}, (job) =>
        deploySiteJob(job, site.id, {uploadId: input.uploadId, userId: ctx.user.id, root: input.root, entry: input.entry, spa: input.spa}),
      )
      await audit(ctx.user, 'site.upload', `site:${site.code}`, {release, task: r.taskId}, ctx.ip)
      return {taskId: r.taskId}
    }),

  /** Serves the release before the current one again (it's kept on the server). */
  rollback: protectedProcedure.input(z.object({code: z.string()})).mutation(async ({ctx, input}) => {
    const site = await loadSite(input.code)
    if (!site.previousRelease) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'There is no earlier release to go back to'})
    const server = await serverOf(site.serverId)
    await assertServer(server)
    const release = site.previousRelease
    const args = {deploySite: {code: site.code, release, root: '', entry: site.entry, spa: site.spa, hostnames: site.hostnames}}
    const r = await startJob({serverId: server.id, deploymentId: null, kind: 'site', args, requestedBy: ctx.user.label}, (job) =>
      deploySiteJob(job, site.id, {userId: ctx.user.id, entry: site.entry, spa: site.spa, release}),
    )
    await audit(ctx.user, 'site.rollback', `site:${site.code}`, {from: site.release, to: release, task: r.taskId}, ctx.ip)
    return {taskId: r.taskId}
  }),

  /** Changes how the release served now is served: its start file, and whether it's a single-page app. */
  settings: protectedProcedure.input(z.object({code: z.string(), entry: Entry, spa: z.boolean()})).mutation(async ({ctx, input}) => {
    const site = await loadSite(input.code)
    if (!site.release) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'The site has no release yet'})
    const server = await serverOf(site.serverId)
    await assertServer(server)
    const args = {deploySite: {code: site.code, release: site.release, root: '', entry: input.entry, spa: input.spa, hostnames: site.hostnames}}
    const r = await startJob({serverId: server.id, deploymentId: null, kind: 'site', args, requestedBy: ctx.user.label}, (job) =>
      deploySiteJob(job, site.id, {userId: ctx.user.id, entry: input.entry, spa: input.spa, release: site.release!}),
    )
    await audit(ctx.user, 'site.settings', `site:${site.code}`, {entry: input.entry, spa: input.spa, task: r.taskId}, ctx.ip)
    return {taskId: r.taskId}
  }),

  remove: protectedProcedure.input(z.object({code: z.string()})).mutation(async ({ctx, input}) => {
    const site = await loadSite(input.code)
    const server = await serverOf(site.serverId)
    const r = await startJob({serverId: server.id, deploymentId: null, kind: 'site', args: {removeSite: {code: site.code}}, requestedBy: ctx.user.label}, (job) =>
      removeSiteJob(job, site.id),
    )
    await audit(ctx.user, 'site.remove', `site:${site.code}`, {hostnames: site.hostnames, task: r.taskId}, ctx.ip)
    return {taskId: r.taskId}
  }),
})

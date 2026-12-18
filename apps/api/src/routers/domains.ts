import {z} from 'zod'
import {eq} from 'drizzle-orm'
import type {CommandArgs} from '@deployer/shared'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {startJob} from '../deploy/jobs.ts'
import {baseZone, loadDeployment, serverNotReady} from '../deploy/deployments.ts'
import {canonicalHost, checkDns, connectAlias, disconnectAlias, HOSTNAME} from '../deploy/domains.ts'
import {sameSiteApiHost, suggestedApiHost} from '../deploy/helpers.ts'

const fail = (code: 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT' | 'PRECONDITION_FAILED', message: string): never => {
  throw new TRPCError({code, message})
}

async function aliasOrThrow(id: string) {
  const [row] = await db
    .select({alias: schema.domainAliases, component: schema.components})
    .from(schema.domainAliases)
    .innerJoin(schema.components, eq(schema.components.id, schema.domainAliases.componentId))
    .where(eq(schema.domainAliases.id, id))
  return row ?? fail('NOT_FOUND', 'That domain is no longer on this client')
}

async function deployment(id: string) {
  try {
    return await loadDeployment(id)
  } catch (e) {
    return fail('NOT_FOUND', (e as Error).message)
  }
}

/** A client mid-migration has its hostnames swapped by the migration, so domains wait until it's live. */
async function migrating(deploymentId: string) {
  const [m] = await db.select({stage: schema.migrations.stage}).from(schema.migrations).where(eq(schema.migrations.deploymentId, deploymentId))
  return !!m && m.stage !== 'live'
}

export const domainsRouter = router({
  /** A deployment's custom domains, each with the DNS record it needs. */
  list: protectedProcedure.input(z.object({deploymentId: z.string().uuid()})).query(async ({input}) => {
    const d = await deployment(input.deploymentId)
    const zone = await baseZone()
    const rows = await db
      .select({alias: schema.domainAliases, component: schema.components})
      .from(schema.domainAliases)
      .innerJoin(schema.components, eq(schema.components.id, schema.domainAliases.componentId))
      .where(eq(schema.domainAliases.deploymentId, input.deploymentId))
      .orderBy(schema.domainAliases.createdAt)
    // A page calls the backend on its own domain (the session cookie only goes there), so a frontend's custom domain
    // needs a backend name beside it. Names added but not yet connected count, so the hint goes once it's added.
    const apiHosts = [
      ...(d.components.find((c) => c.component.kind === 'api')?.link.hostnames ?? []),
      ...rows.filter((r) => r.component.kind === 'api').map((r) => r.alias.hostname),
    ]
    return {
      serverIp: d.server.publicIp,
      migrating: await migrating(input.deploymentId),
      aliases: rows.map(({alias, component}) => {
        const link = d.components.find((c) => c.component.id === component.id)?.link
        return {
          id: alias.id,
          hostname: alias.hostname,
          componentKey: component.key,
          componentName: component.name,
          status: alias.status,
          lastCheck: alias.lastCheck,
          target: canonicalHost(link?.hostnames ?? [], zone.domain),
          createdAt: alias.createdAt,
          /** For a frontend's domain: the backend name it would call, or the one to add (missingApi) if there's none. */
          apiHost: component.kind === 'api' ? null : sameSiteApiHost(alias.hostname, apiHosts),
          missingApi: component.kind !== 'api' && !sameSiteApiHost(alias.hostname, apiHosts) ? suggestedApiHost(alias.hostname) : null,
        }
      }),
    }
  }),

  add: protectedProcedure
    .input(z.object({deploymentId: z.string().uuid(), component: z.string(), hostname: z.string().trim().toLowerCase()}))
    .mutation(async ({ctx, input}) => {
      const host = input.hostname.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '')
      if (!HOSTNAME.test(host)) fail('BAD_REQUEST', `${host} isn't a valid hostname`)
      const zone = await baseZone()
      if (host === zone.domain || host.endsWith('.' + zone.domain))
        fail('BAD_REQUEST', `${host} is under ${zone.domain}, which the dashboard manages itself; custom domains are the client's own names`)
      const d = await deployment(input.deploymentId)
      const c = d.components.find((x) => x.component.key === input.component) ?? fail('NOT_FOUND', `${input.component} isn't part of this client`)
      if (await migrating(d.deployment.id)) fail('PRECONDITION_FAILED', 'Finish or cancel the migration first; it replaces the hostnames when it switches')
      const [taken] = await db.select().from(schema.domainAliases).where(eq(schema.domainAliases.hostname, host))
      if (taken) fail('CONFLICT', `${host} is already added`)
      const used = await db.select({hostnames: schema.deploymentComponents.hostnames}).from(schema.deploymentComponents)
      if (used.some((u) => u.hostnames.includes(host))) fail('CONFLICT', `${host} is already served by a client`)
      const check = d.server.publicIp ? await checkDns(host, d.server.publicIp, canonicalHost(c.link.hostnames, zone.domain)) : null
      const [row] = await db
        .insert(schema.domainAliases)
        .values({deploymentId: d.deployment.id, componentId: c.component.id, hostname: host, lastCheck: check, createdBy: ctx.user.label})
        .returning({id: schema.domainAliases.id})
      await audit(ctx.user, 'domain.add', `deployment:${d.deployment.id}`, {hostname: host, component: c.component.key}, ctx.ip)
      return {id: row!.id}
    }),

  /** Looks the name up again in public DNS. Nothing changes on the server. */
  check: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({input}) => {
    const {alias} = await aliasOrThrow(input.id)
    const d = await deployment(alias.deploymentId)
    if (!d.server.publicIp) fail('PRECONDITION_FAILED', `${d.server.name} has no public IP`)
    const zone = await baseZone()
    const link = d.components.find((c) => c.component.id === alias.componentId)?.link
    const check = await checkDns(alias.hostname, d.server.publicIp!, canonicalHost(link?.hostnames ?? [], zone.domain))
    await db.update(schema.domainAliases).set({lastCheck: check}).where(eq(schema.domainAliases.id, alias.id))
    return check
  }),

  /** Starts serving the name: checks DNS, adds it to the component's hostnames and redeploys at the same version. */
  connect: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const {alias} = await aliasOrThrow(input.id)
    const d = await deployment(alias.deploymentId)
    const notReady = serverNotReady(d.server)
    if (notReady) fail('PRECONDITION_FAILED', notReady)
    if (await migrating(d.deployment.id)) fail('PRECONDITION_FAILED', 'Finish or cancel the migration first')
    const r = await startJob(
      {serverId: d.server.id, deploymentId: d.deployment.id, kind: 'domain', args: {domain: {code: d.client.codename, hostname: alias.hostname, action: 'connect'}} as unknown as CommandArgs, requestedBy: ctx.user.label},
      (job) => connectAlias(job, alias.id, ctx.user.label),
    )
    await audit(ctx.user, 'domain.connect', `deployment:${d.deployment.id}`, {hostname: alias.hostname, task: r.taskId}, ctx.ip)
    return r
  }),

  /** Stops serving the name (redeploying if it was being served) and removes it. */
  remove: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const {alias} = await aliasOrThrow(input.id)
    const d = await deployment(alias.deploymentId)
    const served = d.components.some((c) => c.component.id === alias.componentId && c.link.hostnames.includes(alias.hostname))
    if (!served) {
      await db.delete(schema.domainAliases).where(eq(schema.domainAliases.id, alias.id))
      await audit(ctx.user, 'domain.remove', `deployment:${d.deployment.id}`, {hostname: alias.hostname}, ctx.ip)
      return {taskId: null}
    }
    if (await migrating(d.deployment.id)) fail('PRECONDITION_FAILED', 'Finish or cancel the migration first')
    const r = await startJob(
      {serverId: d.server.id, deploymentId: d.deployment.id, kind: 'domain', args: {domain: {code: d.client.codename, hostname: alias.hostname, action: 'remove'}} as unknown as CommandArgs, requestedBy: ctx.user.label},
      (job) => disconnectAlias(job, alias.id, ctx.user.label),
    )
    await audit(ctx.user, 'domain.remove', `deployment:${d.deployment.id}`, {hostname: alias.hostname, task: r.taskId}, ctx.ip)
    return r
  }),
})

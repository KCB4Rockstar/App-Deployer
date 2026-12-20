import {desc, eq, sql} from 'drizzle-orm'
import {env} from '../env.ts'
import {z} from 'zod'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema, authSchema} from '../db/index.ts'
import {serversRouter} from './servers.ts'
import {clustersRouter} from './clusters.ts'
import {providersRouter} from './providers.ts'
import {dnsRouter} from './dns.ts'
import {componentsRouter} from './components.ts'
import {deploymentsRouter} from './deployments.ts'
import {deploySettingsRouter} from './deploySettings.ts'
import {backupsRouter} from './backups.ts'
import {lanRouter} from './lan.ts'
import {domainsRouter} from './domains.ts'
import {rolloutsRouter} from './rollouts.ts'
import {alertsRouter} from './alerts.ts'
import {fleetRouter} from './fleet.ts'
import {metricsRouter} from './metrics.ts'
import {errorsRouter} from './errors.ts'
import {auditRouter} from './audit.ts'
import {tasksRouter} from './tasks.ts'
import {tunnelsRouter} from './tunnels.ts'
import {usersRouter} from './users.ts'
import {localBackupsRouter} from './localBackups.ts'
import {logsRouter} from './logs.ts'
import {releasesRouter} from './releases.ts'
import {handoverRouter} from './handover.ts'
import {ADMIN} from '../users.ts'

export const appRouter = router({
  servers: serversRouter,
  handover: handoverRouter,
  clusters: clustersRouter,
  providers: providersRouter,
  dns: dnsRouter,
  components: componentsRouter,
  deployments: deploymentsRouter,
  deploySettings: deploySettingsRouter,
  backups: backupsRouter,
  lan: lanRouter,
  domains: domainsRouter,
  rollouts: rolloutsRouter,
  alerts: alertsRouter,
  fleet: fleetRouter,
  metrics: metricsRouter,
  errors: errorsRouter,
  tasks: tasksRouter,
  releases: releasesRouter,
  tunnels: tunnelsRouter,
  users: usersRouter,
  localBackups: localBackupsRouter,
  logs: logsRouter,
  auditLog: auditRouter,

  me: protectedProcedure.query(async ({ctx}) => {
    const [{passkeys}] = (await db
      .select({passkeys: sql<number>`count(*)::int`})
      .from(authSchema.passkey)
      .where(eq(authSchema.passkey.userId, ctx.user.id))) as [{passkeys: number}]
    return {
      id: ctx.user.id,
      username: ctx.user.username ?? null,
      isAdmin: ctx.user.username === ADMIN,
      name: ctx.user.name,
      twoFactorEnabled: !!ctx.user.twoFactorEnabled,
      passkeys,
      /** The dashboard's own version (from its image); empty when run from a checkout. */
      version: env.APP_VERSION,
    }
  }),

  overview: protectedProcedure.query(async () => {
    const servers = await db
      .select({status: schema.servers.agentStatus, inventory: schema.servers.inventory})
      .from(schema.servers)
    const [clusters] = await db.select({n: sql<number>`count(*)::int`}).from(schema.dbClusters)
    return {
      servers: servers.length,
      online: servers.filter((s) => s.status === 'online').length,
      neverConnected: servers.filter((s) => s.status === 'never_connected').length,
      pm2Processes: servers.reduce((n, s) => n + (s.inventory?.pm2.length ?? 0), 0),
      pm2Unhealthy: servers.reduce((n, s) => n + (s.inventory?.pm2.filter((p) => p.status !== 'online').length ?? 0), 0),
      clusters: clusters?.n ?? 0,
    }
  }),
})

export type AppRouter = typeof appRouter

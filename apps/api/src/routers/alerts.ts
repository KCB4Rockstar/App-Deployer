import {z} from 'zod'
import {and, desc, eq, gte, ilike, inArray, lt, or, sql} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {alertConfig, alertEvent, channelsOf, dismissAlert, setAlertConfig} from '../deploy/alerts.ts'
import {sendPush, vapidKeys} from '../deploy/push.ts'

const opt = (s: z.ZodString) => s.trim().max(500).optional()

export const alertsRouter = router({
  /** The settings, with secrets only said to be set, never sent. */
  settings: protectedProcedure.query(async () => {
    const c = await alertConfig()
    return {
      enabled: c.enabled,
      diskPercent: c.diskPercent,
      rules: c.rules,
      channels: channelsOf(c),
      discordWebhookSet: !!c.discordWebhook,
      discordRoleId: c.discordRoleId,
      telegramTokenSet: !!c.telegramToken,
      telegramChatId: c.telegramChatId,
      smtpHost: c.smtpHost,
      smtpPort: c.smtpPort,
      smtpUser: c.smtpUser,
      smtpPassSet: !!c.smtpPass,
      emailFrom: c.emailFrom,
      emailTo: c.emailTo,
    }
  }),

  /** Saves what's given. A secret left out keeps its value; an empty string removes it. */
  save: protectedProcedure
    .input(
      z.object({
        enabled: z.boolean().optional(),
        diskPercent: z.number().int().min(50).max(99).optional(),
        rules: z.object({clientDown: z.boolean(), disk: z.boolean(), serverOffline: z.boolean(), taskFailed: z.boolean(), crashLoop: z.boolean(), newError: z.boolean()}).partial().optional(),
        discordWebhook: opt(z.string()).refine((v) => !v || /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(v), 'A Discord webhook URL (https://discord.com/api/webhooks/…)'),
        // The role's id, or what Discord shows for \@ALERTS in a message: <@&123…>.
        discordRoleId: opt(z.string())
          .transform((v) => (v === undefined ? v : v.replace(/^<@&(\d+)>$/, '$1')))
          .refine((v) => !v || /^\d{15,25}$/.test(v), "The role's id (a long number), or <@&…> as Discord shows it"),
        telegramToken: opt(z.string()).refine((v) => !v || /^\d+:[\w-]{20,}$/.test(v), 'A bot token from @BotFather, like 123456:ABC…'),
        telegramChatId: opt(z.string()).refine((v) => !v || /^-?\d+$|^@\w+$/.test(v), 'A chat id (a number, negative for groups) or @channelname'),
        smtpHost: opt(z.string()),
        smtpPort: z.number().int().min(1).max(65535).optional(),
        smtpUser: opt(z.string()),
        smtpPass: opt(z.string()),
        emailFrom: opt(z.string()),
        emailTo: opt(z.string()),
      }),
    )
    .mutation(async ({ctx, input}) => {
      await setAlertConfig(input, ctx.user.label)
      // Only which settings changed is logged, never their values.
      await audit(ctx.user, 'alerts.settings', 'alerts', {changed: Object.keys(input)}, ctx.ip)
    }),

  // ---- browser notifications (Web Push)

  /** The dashboard's public key, which a browser needs to subscribe. */
  pushKey: protectedProcedure.query(async () => ({publicKey: (await vapidKeys()).publicKey})),

  /** The browsers this person turned notifications on in. */
  pushDevices: protectedProcedure.query(({ctx}) =>
    db
      .select({endpoint: schema.pushSubscriptions.endpoint, device: schema.pushSubscriptions.device, createdAt: schema.pushSubscriptions.createdAt, lastSentAt: schema.pushSubscriptions.lastSentAt})
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.userId, ctx.user.id)),
  ),

  /** Turns notifications on for this browser (after the browser asked the person). */
  pushSubscribe: protectedProcedure
    .input(
      z.object({
        endpoint: z.string().url().max(1000).refine((u) => u.startsWith('https://'), 'A push service address'),
        keys: z.object({p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100)}),
        device: z.string().trim().max(100).optional(),
      }),
    )
    .mutation(async ({ctx, input}) => {
      const row = {userId: ctx.user.id, endpoint: input.endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, device: input.device ?? null}
      await db.insert(schema.pushSubscriptions).values(row).onConflictDoUpdate({target: schema.pushSubscriptions.endpoint, set: row})
      await audit(ctx.user, 'alerts.push_on', 'alerts', {device: input.device ?? null}, ctx.ip)
    }),

  /** Turns them off for a browser of this person's. */
  pushUnsubscribe: protectedProcedure.input(z.object({endpoint: z.string().max(1000)})).mutation(async ({ctx, input}) => {
    await db
      .delete(schema.pushSubscriptions)
      .where(and(eq(schema.pushSubscriptions.endpoint, input.endpoint), eq(schema.pushSubscriptions.userId, ctx.user.id)))
    await audit(ctx.user, 'alerts.push_off', 'alerts', null, ctx.ip)
  }),

  /** Sends a test notification to this person's browsers only. */
  pushTest: protectedProcedure.mutation(async ({ctx}) => {
    const mine = await db.select({id: schema.pushSubscriptions.id}).from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, ctx.user.id))
    if (!mine.length) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Turn notifications on in this browser first'})
    await sendPush({title: 'Test notification from App Deployer', body: 'Alerts will show like this.', link: '/alerts', tag: 'test', userId: ctx.user.id})
  }),

  /** Sends a test message on every configured channel and says how each went. */
  test: protectedProcedure.mutation(async ({ctx}) => {
    const c = await alertConfig()
    if (!Object.values(channelsOf(c)).some(Boolean)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up at least one channel first'})
    const deliveries = await alertEvent(c, {
      key: `test:${Date.now()}`,
      kind: 'test',
      title: 'Test alert from App Deployer',
      detail: `Sent by ${ctx.user.label}. If you can read this, alerts reach this channel.`,
      link: '/settings/alerts',
    })
    return deliveries
  }),

  /** The alert history, filtered, newest first, a page at a time (`before` is the last row's start time). */
  list: protectedProcedure
    .input(
      z.object({
        status: z.enum(['all', 'firing', 'resolved', 'event']).default('all'),
        kinds: z.array(z.enum(['client_down', 'disk', 'server_offline', 'task_failed', 'crash_loop', 'new_error', 'test'])).default([]),
        range: z.enum(['24h', '7d', '30d', 'all']).default('7d'),
        search: z.string().trim().max(100).default(''),
        before: z.string().datetime().optional(),
      }),
    )
    .query(async ({input}) => {
      const a = schema.alerts
      const hours = {'24h': 24, '7d': 168, '30d': 720, all: null}[input.range]
      // The search text is matched literally: % and _ in it aren't wildcards.
      const like = input.search ? `%${input.search.replace(/[\\%_]/g, (c) => '\\' + c)}%` : null
      const base = [
        hours ? gte(a.startedAt, new Date(Date.now() - hours * 3600_000)) : undefined,
        input.kinds.length ? inArray(a.kind, input.kinds) : undefined,
        like ? or(ilike(a.title, like), ilike(a.detail, like)) : undefined,
      ]
      const counts = await db
        .select({status: a.status, n: sql<number>`count(*)::int`})
        .from(a)
        .where(and(...base))
        .groupBy(a.status)
      const PAGE = 100
      const rows = await db
        .select()
        .from(a)
        .where(and(...base, input.status === 'all' ? undefined : eq(a.status, input.status), input.before ? lt(a.startedAt, new Date(input.before)) : undefined))
        .orderBy(desc(a.startedAt))
        .limit(PAGE + 1)
      const n = (s: string) => counts.find((c) => c.status === s)?.n ?? 0
      return {
        items: rows.slice(0, PAGE),
        hasMore: rows.length > PAGE,
        counts: {all: n('firing') + n('resolved') + n('event'), firing: n('firing'), resolved: n('resolved'), event: n('event')},
      }
    }),

  /**
   * Closes an ongoing alert by hand, for a problem left that way on purpose (a pm2 app stopped by hand, say). It isn't
   * raised again until its check has seen the problem fixed; nothing is sent.
   */
  dismiss: protectedProcedure.input(z.object({id: z.string().uuid()})).mutation(async ({ctx, input}) => {
    const a = await dismissAlert(input.id, ctx.user.label)
    if (!a) throw new TRPCError({code: 'NOT_FOUND', message: "That alert isn't ongoing any more"})
    await audit(ctx.user, 'alerts.dismiss', `alert:${input.id}`, {key: a.key, title: a.title}, ctx.ip)
  }),

  /** Conditions still going on (for the overview). */
  firing: protectedProcedure.query(() => db.select().from(schema.alerts).where(eq(schema.alerts.status, 'firing')).orderBy(schema.alerts.startedAt)),
})

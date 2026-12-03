import {z} from 'zod'
import {and, desc, eq, gte, ilike, inArray, lt, or, sql} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {alertConfig, alertEvent, channelsOf, setAlertConfig} from '../deploy/alerts.ts'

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
      await setAlertConfig(input, ctx.user.email)
      // Only which settings changed is logged, never their values.
      await audit(ctx.user, 'alerts.settings', 'alerts', {changed: Object.keys(input)}, ctx.ip)
    }),

  /** Sends a test message on every configured channel and says how each went. */
  test: protectedProcedure.mutation(async ({ctx}) => {
    const c = await alertConfig()
    if (!Object.values(channelsOf(c)).some(Boolean)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Set up at least one channel first'})
    const deliveries = await alertEvent(c, {
      key: `test:${Date.now()}`,
      kind: 'test',
      title: 'Test alert from VEC Deploy',
      detail: `Sent by ${ctx.user.email}. If you can read this, alerts reach this channel.`,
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

  /** Conditions still going on (for the overview). */
  firing: protectedProcedure.query(() => db.select().from(schema.alerts).where(eq(schema.alerts.status, 'firing')).orderBy(schema.alerts.startedAt)),
})

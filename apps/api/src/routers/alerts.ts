import {z} from 'zod'
import {eq} from 'drizzle-orm'
import {TRPCError} from '@trpc/server'
import {router, protectedProcedure} from '../trpc.ts'
import {db, schema} from '../db/index.ts'
import {audit} from '../audit.ts'
import {alertConfig, alertEvent, channelsOf, recentAlerts, setAlertConfig} from '../deploy/alerts.ts'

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
        rules: z.object({clientDown: z.boolean(), disk: z.boolean(), serverOffline: z.boolean(), taskFailed: z.boolean()}).partial().optional(),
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

  list: protectedProcedure.query(() => recentAlerts(100)),

  /** Conditions still going on (for the overview). */
  firing: protectedProcedure.query(() => db.select().from(schema.alerts).where(eq(schema.alerts.status, 'firing')).orderBy(schema.alerts.startedAt)),
})

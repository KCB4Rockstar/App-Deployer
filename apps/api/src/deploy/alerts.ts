// Alerts: tells the team (Discord, Telegram and/or email) when a client stops answering, a server's disk fills up,
// a server's agent goes quiet, or a task fails. Settings → Alerts holds the channels and which alerts are on.
//
// Conditions are checked every minute and only raised after they've held for a few checks in a row, so a blip or a
// deploy doesn't page anyone. Each condition is sent once when it starts and once when it clears; the alerts table
// keeps the history. A failed task is a one-off event.
import {and, desc, eq, gt, gte, inArray, isNotNull, isNull, like, ne, notInArray, or, sql} from 'drizzle-orm'
import nodemailer from 'nodemailer'
import {db, schema} from '../db/index.ts'
import type {AlertDelivery} from '../db/schema.ts'
import {decryptSecret} from '../crypto.ts'
import {env} from '../env.ts'
import {setShared, removeShared} from './settings.ts'
import {clusterNow} from './metrics.ts'
import {hasPushSubscribers, sendPush} from './push.ts'

export type AlertRules = {clientDown: boolean; disk: boolean; serverOffline: boolean; taskFailed: boolean; crashLoop: boolean; newError: boolean}
export type AlertConfig = {
  enabled: boolean
  diskPercent: number
  rules: AlertRules
  discordWebhook: string | null
  /** A Discord role (its id) mentioned in new alerts, so its members get a notification. */
  discordRoleId: string | null
  telegramToken: string | null
  telegramChatId: string | null
  smtpHost: string | null
  smtpPort: number
  smtpUser: string | null
  smtpPass: string | null
  emailFrom: string | null
  emailTo: string | null
}

const RULE_KEYS = ['clientDown', 'disk', 'serverOffline', 'taskFailed', 'crashLoop', 'newError'] as const
/** Settings kept encrypted and never sent back to the browser. */
export const SECRET_ALERT_KEYS = new Set(['discordWebhook', 'telegramToken', 'smtpPass'])
const TEXT_KEYS = ['discordWebhook', 'discordRoleId', 'telegramToken', 'telegramChatId', 'smtpHost', 'smtpUser', 'smtpPass', 'emailFrom', 'emailTo'] as const

export async function alertConfig(): Promise<AlertConfig> {
  const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'alerts'))
  const get = (k: string) => {
    const r = rows.find((x) => x.key === k)
    return r ? decryptSecret(r.valueEnc) : null
  }
  const rules = Object.fromEntries(RULE_KEYS.map((k) => [k, get(`rule.${k}`) !== 'false'])) as AlertRules
  return {
    enabled: get('enabled') === 'true',
    diskPercent: Number(get('diskPercent') ?? 85),
    rules,
    ...(Object.fromEntries(TEXT_KEYS.map((k) => [k, get(k) || null])) as Pick<AlertConfig, (typeof TEXT_KEYS)[number]>),
    smtpPort: Number(get('smtpPort') ?? 587),
  }
}

/** Saves settings. A secret left undefined keeps its stored value; an empty string removes it. */
export async function setAlertConfig(c: Partial<Omit<AlertConfig, 'rules'>> & {rules?: Partial<AlertRules>}, by: string) {
  const put = async (k: string, v: string | null | undefined) => {
    if (v === undefined) return
    if (v === null || v === '') await removeShared('alerts', k)
    else await setShared('alerts', k, v, SECRET_ALERT_KEYS.has(k), by)
  }
  if (c.enabled !== undefined) await put('enabled', String(c.enabled))
  if (c.diskPercent !== undefined) await put('diskPercent', String(c.diskPercent))
  if (c.smtpPort !== undefined) await put('smtpPort', String(c.smtpPort))
  for (const k of RULE_KEYS) if (c.rules?.[k] !== undefined) await put(`rule.${k}`, String(c.rules[k]))
  for (const k of TEXT_KEYS) await put(k, c[k])
}

export const channelsOf = (c: AlertConfig) => ({
  discord: !!c.discordWebhook,
  telegram: !!(c.telegramToken && c.telegramChatId),
  email: !!(c.smtpHost && c.emailFrom && c.emailTo),
})

// ---- sending

const timeout = () => AbortSignal.timeout(15_000)

async function post(url: string, body: unknown, what: string) {
  const res = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body), signal: timeout()})
  if (!res.ok) throw new Error(`${what} answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
}

/**
 * Sends one message on every configured channel. Never throws: each channel's outcome is returned. `mention`: ping
 * the Discord role (new problems and events; not when one clears).
 */
export async function deliver(c: AlertConfig, subject: string, text: string, opts: {mention?: boolean; link?: string | null; tag?: string} = {}): Promise<AlertDelivery[]> {
  const ch = channelsOf(c)
  const jobs: [AlertDelivery['channel'], () => Promise<unknown>][] = []
  const role = opts.mention !== false && c.discordRoleId ? c.discordRoleId : null
  if (ch.discord)
    jobs.push([
      'discord',
      () =>
        post(
          c.discordWebhook!,
          // A role is only pinged when allowed_mentions names it; nothing else in the text can ping anyone.
          {content: `${role ? `<@&${role}> ` : ''}**${subject}**\n${text}`.slice(0, 1990), allowed_mentions: {parse: [], roles: role ? [role] : []}},
          'Discord',
        ),
    ])
  if (await hasPushSubscribers()) jobs.push(['browser', () => sendPush({title: subject, body: text, link: opts.link ?? null, tag: opts.tag})])
  if (ch.telegram)
    jobs.push([
      'telegram',
      () => post(`https://api.telegram.org/bot${c.telegramToken}/sendMessage`, {chat_id: c.telegramChatId, text: `${subject}\n${text}`.slice(0, 4000), disable_web_page_preview: true}, 'Telegram'),
    ])
  if (ch.email)
    jobs.push([
      'email',
      () =>
        nodemailer
          .createTransport({
            host: c.smtpHost!,
            port: c.smtpPort,
            secure: c.smtpPort === 465,
            auth: c.smtpUser ? {user: c.smtpUser, pass: c.smtpPass ?? ''} : undefined,
            connectionTimeout: 15_000,
            greetingTimeout: 15_000,
          })
          .sendMail({from: c.emailFrom!, to: c.emailTo!, subject: `[VEC] ${subject}`, text}),
    ])
  return Promise.all(
    jobs.map(([channel, run]) =>
      run().then(
        () => ({channel, ok: true, error: null}),
        // Telegram's error would carry the bot token in the URL; only the message is kept.
        (e: Error) => ({channel, ok: false, error: e.message.replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, 'bot…')}),
      ),
    ),
  )
}

const linkText = (link: string | null) => (link ? `\n${env.WEB_ORIGIN.replace(/\/$/, '')}${link}` : '')

type Alert = {key: string; kind: (typeof schema.alerts.$inferInsert)['kind']; title: string; detail: string; link: string | null}

/** Starts a condition: recorded and sent, unless it's already open, or was closed by hand and hasn't been fixed since. */
async function raise(c: AlertConfig, a: Alert) {
  const [open] = await db
    .select({id: schema.alerts.id})
    .from(schema.alerts)
    .where(and(eq(schema.alerts.key, a.key), or(eq(schema.alerts.status, 'firing'), eq(schema.alerts.muted, true))))
  if (open) return
  const [row] = await db.insert(schema.alerts).values({...a, status: 'firing'}).returning({id: schema.alerts.id})
  const deliveries = await deliver(c, `🔴 ${a.title}`, a.detail + linkText(a.link), {link: a.link, tag: a.key})
  await db.update(schema.alerts).set({deliveries}).where(eq(schema.alerts.id, row!.id))
}

/** Ends an open condition and says so. */
async function clear(c: AlertConfig, key: string, how: string) {
  const [open] = await db.select().from(schema.alerts).where(and(eq(schema.alerts.key, key), eq(schema.alerts.status, 'firing')))
  if (!open) return
  await db.update(schema.alerts).set({status: 'resolved', resolvedAt: new Date()}).where(eq(schema.alerts.id, open.id))
  await deliver(c, `✅ Resolved: ${open.title}`, how + linkText(open.link), {mention: false, link: open.link, tag: open.key})
}

/** A one-off: recorded and sent. */
export async function alertEvent(c: AlertConfig, a: Alert) {
  const deliveries = await deliver(c, `⚠️ ${a.title}`, a.detail + linkText(a.link), {link: a.link, tag: a.key})
  await db.insert(schema.alerts).values({...a, status: 'event', deliveries, resolvedAt: new Date()})
  return deliveries
}

// ---- checks

/** A condition must be seen this many checks in a row (a minute apart) to be raised, and absent as many to clear. */
const RAISE_AFTER = {client_down: 3, disk: 2, server_offline: 5, crash_loop: 1} as const
const streak = new Map<string, {bad: number; good: number}>()

async function observe(c: AlertConfig, kind: keyof typeof RAISE_AFTER, key: string, bad: boolean, a: () => Alert, how: string) {
  const s = streak.get(key) ?? {bad: 0, good: 0}
  if (bad) [s.bad, s.good] = [s.bad + 1, 0]
  else [s.good, s.bad] = [s.good + 1, 0]
  streak.set(key, s)
  if (bad && s.bad >= RAISE_AFTER[kind]) await raise(c, a())
  if (!bad && s.good >= 2) {
    await clear(c, key, how)
    // Fixed now: one closed by hand can be raised again the next time it happens.
    if (s.good === 2) await unmute(key)
  }
}

async function unmute(key: string) {
  await db.update(schema.alerts).set({muted: false}).where(and(eq(schema.alerts.key, key), eq(schema.alerts.muted, true)))
}

/** Closes an ongoing alert by hand. It stays quiet until its check sees the problem gone, then it can be raised again. */
export async function dismissAlert(id: string, by: string) {
  const [a] = await db
    .update(schema.alerts)
    .set({status: 'resolved', resolvedAt: new Date(), dismissedBy: by, muted: true})
    .where(and(eq(schema.alerts.id, id), eq(schema.alerts.status, 'firing')))
    .returning({key: schema.alerts.key, title: schema.alerts.title})
  if (a) streak.delete(a.key)
  return a ?? null
}

/** Closes conditions of a kind that are switched off, so they don't stay open forever. */
async function closeKind(kind: Alert['kind']) {
  await db
    .update(schema.alerts)
    .set({status: 'resolved', resolvedAt: new Date()})
    .where(and(eq(schema.alerts.kind, kind), eq(schema.alerts.status, 'firing')))
}

async function probe(url: string) {
  try {
    const res = await fetch(url, {redirect: 'manual', signal: AbortSignal.timeout(10_000)})
    return res.status < 400 ? null : `answered ${res.status}`
  } catch (e) {
    const cause = (e as {cause?: {code?: string}}).cause?.code
    return cause ?? ((e as Error).name === 'TimeoutError' ? 'no answer in 10 s' : (e as Error).message)
  }
}

/**
 * For an app behind nginx that may not have /healthz (older pm2 backends): any answer from the app counts, even a 404.
 * Only nginx saying it can't reach the app (502/503/504), or no answer at all, means it's down.
 */
async function probeProxied(url: string) {
  try {
    const res = await fetch(url, {redirect: 'manual', signal: AbortSignal.timeout(10_000)})
    return [502, 503, 504].includes(res.status) ? `answered ${res.status}` : null
  } catch (e) {
    const cause = (e as {cause?: {code?: string}}).cause?.code
    return cause ?? ((e as Error).name === 'TimeoutError' ? 'no answer in 10 s' : (e as Error).message)
  }
}

/** The API address of each client still on pm2: live (DNS points at that server), proxied by nginx, not a dashboard deployment. */
const pm2Answered = new Set<string>()

async function pm2ApiHosts() {
  const {discoverClients} = await import('../routers/dns.ts')
  const {result, servers} = await discoverClients(false).catch(() => ({result: null, servers: []}))
  const serverName = new Map(servers.map((s) => [s.id, s.name]))
  const out: {codename: string; hostname: string; server: string; pm2Name: string | null}[] = []
  for (const c of result?.clients ?? [])
    for (const h of c.hostnames)
      // A pm2 app stopped on purpose (pm2 stop) isn't checked; one that crashed out (errored) or is online still is.
      if (h.componentKey === 'backend' && h.live && !h.managed && h.serverId && h.nginx?.proxyPass && h.pm2?.status !== 'stopped')
        out.push({codename: c.codename, hostname: h.hostname, server: serverName.get(h.serverId) ?? 'its server', pm2Name: h.pm2?.name ?? null})
  return out
}

async function checkServers(c: AlertConfig) {
  const servers = await db.select().from(schema.servers)
  // A server removed from the dashboard isn't checked any more: what was open about it closes quietly.
  const ids = new Set(servers.map((s) => s.id))
  for (const a of await db.select().from(schema.alerts).where(and(eq(schema.alerts.status, 'firing'), inArray(schema.alerts.kind, ['server_offline', 'disk', 'crash_loop'])))) {
    const serverId = a.key.split(':')[1]
    if (!serverId || ids.has(serverId)) continue
    await db.update(schema.alerts).set({status: 'resolved', resolvedAt: new Date(), detail: `${a.detail ?? ''}
Closed: the server was removed from the dashboard.`}).where(eq(schema.alerts.id, a.id))
    streak.delete(a.key)
  }
  for (const s of servers) {
    if (s.agentStatus === 'never_connected') continue
    if (c.rules.serverOffline)
      await observe(
        c,
        'server_offline',
        `offline:${s.id}`,
        s.agentStatus === 'offline',
        () => ({
          key: `offline:${s.id}`,
          kind: 'server_offline',
          title: `${s.name}'s agent is offline`,
          detail: `Last heard from ${s.lastSeenAt ? s.lastSeenAt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'never'}. The server may be down, or only its agent.`,
          link: `/servers/${s.id}`,
        }),
        `${s.name}'s agent is back online.`,
      )
    // A silent server's last heartbeat is stale, so its disks are left as they were.
    if (!c.rules.disk || s.agentStatus !== 'online') continue
    // Disks under 1 GB are system mounts, not where data lives: WSL attaches its kernel headers as a small read-only
    // disk that is always 100% full (agents from 0.11.3 don't report read-only disks at all).
    const watched: string[] = []
    for (const d of s.heartbeat?.disks ?? []) {
      if (!d.totalBytes || d.totalBytes < 1e9) continue
      const pct = Math.round((d.usedBytes / d.totalBytes) * 100)
      const key = `disk:${s.id}:${d.mount}`
      watched.push(key)
      await observe(
        c,
        'disk',
        key,
        pct >= c.diskPercent,
        () => ({
          key,
          kind: 'disk',
          title: `${s.name}: disk ${d.mount} is ${pct}% full`,
          detail: `${(d.usedBytes / 1e9).toFixed(1)} GB of ${(d.totalBytes / 1e9).toFixed(1)} GB used (alert at ${c.diskPercent}%). Old images and stopped containers are the usual suspects.`,
          link: `/servers/${s.id}`,
        }),
        `${s.name}: disk ${d.mount} is at ${pct}%.`,
      )
    }
    // A disk no longer watched (gone, or one of the above) closes quietly instead of staying open forever.
    await db
      .update(schema.alerts)
      .set({status: 'resolved', resolvedAt: new Date()})
      .where(
        and(
          eq(schema.alerts.kind, 'disk'),
          eq(schema.alerts.status, 'firing'),
          like(schema.alerts.key, `disk:${s.id}:%`),
          watched.length ? notInArray(schema.alerts.key, watched) : undefined,
        ),
      )
  }
}

async function checkClients(c: AlertConfig) {
  const rows = await db
    .select({
      deploymentId: schema.deployments.id,
      status: schema.deployments.status,
      codename: schema.clients.codename,
      componentKey: schema.components.key,
      componentName: schema.components.name,
      kind: schema.components.kind,
      hostnames: schema.deploymentComponents.hostnames,
    })
    .from(schema.deploymentComponents)
    .innerJoin(schema.deployments, eq(schema.deployments.id, schema.deploymentComponents.deploymentId))
    .innerJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .innerJoin(schema.components, eq(schema.components.id, schema.deploymentComponents.componentId))
    .where(and(isNotNull(schema.deploymentComponents.version), inArray(schema.deployments.status, ['healthy', 'degraded', 'failed'])))
  // A client stopped or removed in the dashboard isn't checked; a problem open for it ends quietly, as it's on purpose.
  const checked = new Set(rows.map((r) => r.deploymentId))
  for (const a of await db.select().from(schema.alerts).where(and(eq(schema.alerts.kind, 'client_down'), eq(schema.alerts.status, 'firing')))) {
    if (a.key.startsWith('down:pm2:') || checked.has(a.key.split(':')[1]!)) continue
    await db.update(schema.alerts).set({status: 'resolved', resolvedAt: new Date(), detail: `${a.detail ?? ''}\nClosed: the client was stopped or removed in the dashboard.`}).where(eq(schema.alerts.id, a.id))
    streak.delete(a.key)
  }
  // Clients being worked on are left alone: a deploy or a migration takes them down on purpose for a moment.
  const busy = new Set(
    (await db.select({d: schema.serverTasks.deploymentId}).from(schema.serverTasks).where(eq(schema.serverTasks.status, 'running'))).map((r) => r.d),
  )
  const migrating = new Set((await db.select({d: schema.migrations.deploymentId, stage: schema.migrations.stage}).from(schema.migrations)).filter((m) => m.stage !== 'live').map((m) => m.d))
  const targets = rows.filter((r) => r.hostnames[0] && !busy.has(r.deploymentId) && !migrating.has(r.deploymentId))
  const pm2Targets = await pm2ApiHosts()
  const [results, pm2Results] = await Promise.all([
    Promise.all(targets.map((t) => probe(`https://${t.hostnames[0]}${t.kind === 'api' ? '/healthz' : '/'}`))),
    Promise.all(pm2Targets.map((t) => probeProxied(`https://${t.hostname}/`))),
  ])
  // Everything failing at once is more likely this dashboard's own connection than every client together.
  const all = [...results, ...pm2Results]
  if (all.length > 2 && all.every(Boolean)) return
  for (const [i, t] of pm2Targets.entries()) {
    const key = `down:pm2:${t.codename}:${t.hostname}`
    // pm2 clients that were down before (old ones left switched off) only count once they've answered.
    if (!pm2Results[i]) pm2Answered.add(key)
    else if (!pm2Answered.has(key)) continue
    await observe(
      c,
      'client_down',
      key,
      !!pm2Results[i],
      () => ({
        key,
        kind: 'client_down',
        title: `${t.codename}: its backend isn't answering`,
        detail: `https://${t.hostname}/ ${pm2Results[i]}. nginx on ${t.server} can't reach the app behind it (pm2${t.pm2Name ? ` app ${t.pm2Name}` : ''}); it may have crashed without pm2 noticing.`,
        link: `/clients/found/${t.codename}`,
      }),
      `${t.codename}: its backend answers again.`,
    )
  }
  // A pm2 client that moved to the dashboard, or whose site went away, isn't checked this way any more.
  const pm2Keys = new Set(pm2Targets.map((t) => `down:pm2:${t.codename}:${t.hostname}`))
  for (const a of await db.select().from(schema.alerts).where(and(eq(schema.alerts.kind, 'client_down'), eq(schema.alerts.status, 'firing'), like(schema.alerts.key, 'down:pm2:%')))) {
    if (pm2Keys.has(a.key)) continue
    await db.update(schema.alerts).set({status: 'resolved', resolvedAt: new Date(), detail: `${a.detail ?? ''}\nClosed: its pm2 app was stopped on purpose, or this address isn't served by pm2 here any more.`}).where(eq(schema.alerts.id, a.id))
    streak.delete(a.key)
  }
  for (const [i, t] of targets.entries()) {
    const key = `down:${t.deploymentId}:${t.componentKey}`
    const url = `https://${t.hostnames[0]}${t.kind === 'api' ? '/healthz' : '/'}`
    await observe(
      c,
      'client_down',
      key,
      !!results[i],
      () => ({key, kind: 'client_down', title: `${t.codename}: ${t.componentName} isn't answering`, detail: `${url} ${results[i]}.`, link: `/clients/${t.codename}`}),
      `${t.codename}: ${t.componentName} answers again.`,
    )
  }
}

let lastTaskCheck = new Date()

async function checkTasks(c: AlertConfig) {
  const since = lastTaskCheck
  lastTaskCheck = new Date()
  const failed = await db
    .select({task: schema.serverTasks, server: schema.servers.name, codename: schema.clients.codename})
    .from(schema.serverTasks)
    .innerJoin(schema.servers, eq(schema.servers.id, schema.serverTasks.serverId))
    .leftJoin(schema.deployments, eq(schema.deployments.id, schema.serverTasks.deploymentId))
    .leftJoin(schema.clients, eq(schema.clients.id, schema.deployments.clientId))
    .where(and(eq(schema.serverTasks.status, 'failed'), gt(schema.serverTasks.finishedAt, since)))
    .orderBy(schema.serverTasks.finishedAt)
  for (const f of failed.slice(0, 10)) {
    await alertEvent(c, {
      key: `task:${f.task.id}`,
      kind: 'task_failed',
      title: `${f.task.kind} failed${f.codename ? ` for ${f.codename}` : ''} on ${f.server}`,
      detail: `${f.task.error ?? 'No error message'}${f.task.requestedBy ? `\nStarted by ${f.task.requestedBy}` : ''}`,
      link: f.codename ? `/clients/${f.codename}` : `/servers/${f.task.serverId}`,
    })
  }
  if (failed.length > 10) await alertEvent(c, {key: `task:more:${Date.now()}`, kind: 'task_failed', title: `${failed.length - 10} more tasks failed`, detail: 'See the servers pages.', link: '/servers'})
}

// ---- backend errors (from the Errors history)

const CRASH_WINDOW_MS = 15 * 60_000
const CRASHES_FOR_LOOP = 3
const notMuted = or(isNull(schema.errorMarks.state), ne(schema.errorMarks.state, 'muted'))
const sourceLink = (e: {client: string | null; source: string; serverId: string | null}) =>
  e.client ? (e.source === 'container' ? `/clients/${e.client}` : `/clients/found/${e.client}`) : e.serverId ? `/servers/${e.serverId}` : '/errors'

/** A backend that crashed or restarted CRASHES_FOR_LOOP times in the last 15 minutes. */
async function checkCrashLoops(c: AlertConfig) {
  const e = schema.backendEvents
  const rows = await db
    .select({serverId: e.serverId, source: e.source, sourceName: e.sourceName, client: e.client, times: sql<number>`sum(${e.count})::int`, server: schema.servers.name})
    .from(e)
    .leftJoin(schema.errorMarks, eq(schema.errorMarks.fingerprint, e.fingerprint))
    .leftJoin(schema.servers, eq(schema.servers.id, e.serverId))
    .where(and(inArray(e.kind, ['crash', 'restart']), gte(e.lastAt, new Date(Date.now() - CRASH_WINDOW_MS)), notMuted))
    .groupBy(e.serverId, e.source, e.sourceName, e.client, schema.servers.name)
  const looping = new Map(rows.filter((r) => r.times >= CRASHES_FOR_LOOP).map((r) => [`crash_loop:${r.serverId}:${r.sourceName}`, r]))
  for (const [key, r] of looping)
    await observe(c, 'crash_loop', key, true, () => ({
      key,
      kind: 'crash_loop',
      title: `${r.client ?? r.sourceName} keeps crashing on ${r.server ?? 'its server'}`,
      detail: `${r.source === 'pm2' ? 'pm2 app' : 'Container'} ${r.sourceName} crashed or restarted ${r.times} times in the last 15 minutes.`,
      link: sourceLink(r),
    }), '')
  // Open crash loops that are quiet now, and ones closed by hand (so they can be raised again once quiet).
  const open = await db
    .selectDistinct({key: schema.alerts.key})
    .from(schema.alerts)
    .where(and(eq(schema.alerts.kind, 'crash_loop'), or(eq(schema.alerts.status, 'firing'), eq(schema.alerts.muted, true))))
  for (const o of open) if (!looping.has(o.key)) await observe(c, 'crash_loop', o.key, false, () => ({}) as Alert, 'Fewer than 3 crashes or restarts in the last 15 minutes now.')
}

let lastErrorCheck = new Date()
const alertedFingerprints = new Set<string>()

/** Errors whose kind was never seen before from that backend. */
/** Postgres turning a connection away because it's at max_connections. */
const CONNECTIONS_FULL = /remaining connection slots are reserved|too many clients already/i

/**
 * One alert for apps on a server that were turned away by a full database: which database server (cluster) it was,
 * its limit, and what helps. Each app's Sequelize pool holds up to 5 connections on older backends (3 on current
 * ones, SEQUELIZE_MAX_CONNECTIONS), so a few busy apps can fill a small cluster's 22.
 */
async function alertConnectionsFull(c: AlertConfig, serverId: string, rows: {client: string | null; sourceName: string; server: string | null}[]) {
  const apps = [...new Set(rows.map((r) => r.client ?? r.sourceName))]
  const [server] = serverId ? await db.select().from(schema.servers).where(eq(schema.servers.id, serverId)) : []
  // Which databases the apps use, from the server's inventory (the hosts in their .env), matched to known clusters.
  const hosts = new Set(
    (server?.inventory?.databases ?? []).filter((d) => d.pm2Names.some((n) => rows.some((r) => r.sourceName === n))).map((d) => d.host),
  )
  const clusters = await db.select({id: schema.dbClusters.id, name: schema.dbClusters.name, host: schema.dbClusters.host}).from(schema.dbClusters)
  const hit = clusters.filter((k) => hosts.has(k.host))
  const limits = await Promise.all(hit.map((k) => clusterNow(k.id).then((s) => ('maxConnections' in s ? `${k.name} allows ${s.maxConnections} (${s.connections} in use now)` : k.name)).catch(() => k.name)))
  const where = hit.length ? hit.map((k) => k.name).join(', ') : 'their database server'
  await alertEvent(c, {
    key: `db_full:${serverId}:${Date.now()}`,
    kind: 'new_error',
    title: `${where} ran out of connections: ${apps.length} app${apps.length === 1 ? '' : 's'}${server ? ` on ${server.name}` : ''} couldn't connect`,
    detail:
      `${apps.join(', ')} were turned away with "remaining connection slots are reserved" at the same moment, so the database server ` +
      `was at its connection limit, not something wrong in one client.` +
      (limits.length ? `\n\n${limits.join('; ')}.` : '') +
      `\n\nEach app keeps its own pool of connections (up to 5 on older backends, 3 on current ones). Moving clients onto current ` +
      `versions, a DigitalOcean connection pool in front of the cluster, or a larger cluster gives more room.`,
    link: hit.length ? '/clusters' : '/errors',
  })
}

async function checkNewErrors(c: AlertConfig) {
  // Logs are read every 2 minutes and keep the time the line was written, so look back a little further.
  const since = new Date(lastErrorCheck.getTime() - 3 * 60_000)
  lastErrorCheck = new Date()
  const e = schema.backendEvents
  const firsts = await db
    .select({fingerprint: e.fingerprint})
    .from(e)
    .where(inArray(e.kind, ['crash', 'error', 'syntax', 'db_error', 'unhandled']))
    .groupBy(e.fingerprint)
    .having(gt(sql`min(${e.firstAt})`, since))
  const fresh = firsts.map((f) => f.fingerprint).filter((f) => !alertedFingerprints.has(f))
  if (!fresh.length) return
  const rows = await db
    .selectDistinctOn([e.fingerprint], {fingerprint: e.fingerprint, kind: e.kind, title: e.title, detail: e.detail, client: e.client, source: e.source, sourceName: e.sourceName, serverId: e.serverId, server: schema.servers.name})
    .from(e)
    .leftJoin(schema.errorMarks, eq(schema.errorMarks.fingerprint, e.fingerprint))
    .leftJoin(schema.servers, eq(schema.servers.id, e.serverId))
    .where(and(inArray(e.fingerprint, fresh), notMuted))
    .orderBy(e.fingerprint, e.firstAt)
  for (const f of fresh) alertedFingerprints.add(f)
  if (alertedFingerprints.size > 5000) alertedFingerprints.clear()
  // Apps that couldn't get a connection: the database they share ran out, which is one problem, not one per app.
  const full = rows.filter((r) => CONNECTIONS_FULL.test(r.title))
  for (const serverId of new Set(full.map((r) => r.serverId ?? '')))
    await alertConnectionsFull(c, serverId, full.filter((r) => (r.serverId ?? '') === serverId))
  const rest = rows.filter((r) => !CONNECTIONS_FULL.test(r.title))
  rows.splice(0, rows.length, ...rest)
  for (const r of rows.slice(0, 5))
    await alertEvent(c, {
      key: `new_error:${r.fingerprint}`,
      kind: 'new_error',
      title: `New ${r.kind === 'crash' ? 'crash' : r.kind === 'syntax' ? 'syntax error' : 'error'} from ${r.client ?? r.sourceName}${r.server ? ` on ${r.server}` : ''}`,
      detail: `${r.title}${r.detail ? `\n\n${r.detail.slice(0, 800)}` : ''}`,
      link: sourceLink(r),
    })
  if (rows.length > 5) await alertEvent(c, {key: `new_error:more:${Date.now()}`, kind: 'new_error', title: `${rows.length - 5} more new errors`, detail: 'See the Errors page.', link: '/errors'})
}

let ticking = false
async function tick() {
  if (ticking) return
  ticking = true
  try {
    const c = await alertConfig()
    if (!c.enabled || !Object.values(channelsOf(c)).some(Boolean)) {
      lastTaskCheck = new Date()
      lastErrorCheck = new Date()
      return
    }
    for (const [rule, kind] of [['clientDown', 'client_down'], ['disk', 'disk'], ['serverOffline', 'server_offline'], ['crashLoop', 'crash_loop']] as const)
      if (!c.rules[rule]) await closeKind(kind)
    await checkServers(c)
    if (c.rules.clientDown) await checkClients(c)
    if (c.rules.taskFailed) await checkTasks(c)
    else lastTaskCheck = new Date()
    if (c.rules.crashLoop) await checkCrashLoops(c)
    if (c.rules.newError) await checkNewErrors(c)
    else lastErrorCheck = new Date()
  } catch (e) {
    console.error('alert check failed', e)
  } finally {
    ticking = false
  }
}

export function startAlerts() {
  setInterval(() => void tick(), 60_000)
}


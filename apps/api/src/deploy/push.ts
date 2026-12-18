// Browser notifications for alerts (Web Push). A person turns them on per browser from the dashboard, which asks the
// browser's permission; the browser's push service (Google's, Mozilla's, Apple's) then delivers alerts even when no
// dashboard tab is open. The dashboard signs what it sends with its own key pair (VAPID), made once and kept with the
// alert settings; the notification itself is encrypted for that browser.
import {eq, inArray} from 'drizzle-orm'
import * as webpush from 'web-push'
import {db, schema} from '../db/index.ts'
import {decryptSecret} from '../crypto.ts'
import {env} from '../env.ts'
import {setShared} from './settings.ts'

let keys: Promise<{publicKey: string; privateKey: string}> | null = null

/** The dashboard's VAPID key pair, made the first time it's needed. */
export function vapidKeys() {
  keys ??= (async () => {
    const rows = await db.select().from(schema.sharedSettings).where(eq(schema.sharedSettings.scope, 'alerts'))
    const get = (k: string) => {
      const r = rows.find((x) => x.key === k)
      return r ? decryptSecret(r.valueEnc) : null
    }
    const pub = get('vapidPublic')
    const priv = get('vapidPrivate')
    if (pub && priv) return {publicKey: pub, privateKey: priv}
    const made = webpush.generateVAPIDKeys()
    await setShared('alerts', 'vapidPublic', made.publicKey, false, 'system')
    await setShared('alerts', 'vapidPrivate', made.privateKey, true, 'system')
    return made
  })()
  keys.catch(() => (keys = null))
  return keys
}

/**
 * Who the push services can contact about this sender: the dashboard's address. Over plain http (local development)
 * there's no public address, so a placeholder is sent: push services only use it to reach the sender about problems.
 */
const subject = () => (env.WEB_ORIGIN.startsWith('https://') ? env.WEB_ORIGIN.replace(/\/$/, '') : 'mailto:admin@localhost')

export async function hasPushSubscribers() {
  const [row] = await db.select({id: schema.pushSubscriptions.id}).from(schema.pushSubscriptions).limit(1)
  return !!row
}

/**
 * Sends a notification to every browser that asked for them. Browsers that have gone (the push service answers 404 or
 * 410: unsubscribed, or the site's permission was taken back) are forgotten. Throws only when none received it.
 */
export async function sendPush(n: {title: string; body: string; link: string | null; tag?: string; userId?: string}) {
  const subs = await db
    .select()
    .from(schema.pushSubscriptions)
    .where(n.userId ? eq(schema.pushSubscriptions.userId, n.userId) : undefined)
  if (!subs.length) return
  const {publicKey, privateKey} = await vapidKeys()
  // The text sent to Discord ends with the page's full address; the notification opens it when clicked instead.
  const body = n.body.replace(/\nhttps?:\/\/\S+$/, '')
  const payload = JSON.stringify({title: n.title, body: body.slice(0, 500), link: n.link, tag: n.tag})
  const gone: string[] = []
  const errors: string[] = []
  let sent = 0
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({endpoint: s.endpoint, keys: {p256dh: s.p256dh, auth: s.auth}}, payload, {
          vapidDetails: {subject: subject(), publicKey, privateKey},
          TTL: 6 * 3600,
          urgency: 'high',
          timeout: 15_000,
        })
        sent++
        await db.update(schema.pushSubscriptions).set({lastSentAt: new Date()}).where(eq(schema.pushSubscriptions.id, s.id))
      } catch (e) {
        const status = (e as {statusCode?: number}).statusCode
        if (status === 404 || status === 410) gone.push(s.id)
        else errors.push(`${s.device ?? 'a browser'}: ${status ?? ''} ${(e as Error).message}`.trim())
      }
    }),
  )
  if (gone.length) await db.delete(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.id, gone))
  if (!sent && errors.length) throw new Error(errors.join('; ').slice(0, 300))
}

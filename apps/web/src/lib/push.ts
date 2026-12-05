// Alert notifications in this browser (Web Push): asks the browser's permission, subscribes through the service
// worker (public/sw.js) and tells the dashboard where to send. Works on https and on localhost.
import {trpc} from '@/lib/trpc'

export type PushState = 'unsupported' | 'insecure' | 'blocked' | 'off' | 'on'

export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

async function registration() {
  return (await navigator.serviceWorker.getRegistration('/')) ?? navigator.serviceWorker.register('/sw.js', {scope: '/'})
}

export async function pushState(): Promise<PushState> {
  if (!window.isSecureContext) return 'insecure'
  if (!pushSupported()) return 'unsupported'
  if (Notification.permission === 'denied') return 'blocked'
  const reg = await navigator.serviceWorker.getRegistration('/')
  const sub = await reg?.pushManager.getSubscription()
  return sub && Notification.permission === 'granted' ? 'on' : 'off'
}

function keyBytes(base64url: string) {
  const s = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4))
  return Uint8Array.from(s, (c) => c.charCodeAt(0))
}

/** "Chrome on Windows", to tell a person's browsers apart. */
function deviceName() {
  const ua = navigator.userAgent
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${browser} on ${os}` : browser
}

/** Asks the browser (it shows its own prompt), then subscribes. Returns the resulting state. */
export async function turnPushOn(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported'
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission === 'denied' ? 'blocked' : 'off'
  const reg = await registration()
  await navigator.serviceWorker.ready
  const {publicKey} = await trpc.alerts.pushKey.query()
  let sub = await reg.pushManager.getSubscription()
  // A subscription made with another key (the dashboard's keys were remade) can't be used; start again.
  const current = sub?.options.applicationServerKey
  if (sub && current && btoa(String.fromCharCode(...new Uint8Array(current))) !== btoa(String.fromCharCode(...keyBytes(publicKey)))) {
    await sub.unsubscribe()
    sub = null
  }
  sub ??= await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: keyBytes(publicKey)})
  const json = sub.toJSON() as {endpoint: string; keys: {p256dh: string; auth: string}}
  await trpc.alerts.pushSubscribe.mutate({endpoint: json.endpoint, keys: json.keys, device: deviceName()})
  return 'on'
}

export async function turnPushOff(): Promise<PushState> {
  const reg = await navigator.serviceWorker.getRegistration('/')
  const sub = await reg?.pushManager.getSubscription()
  if (sub) {
    await trpc.alerts.pushUnsubscribe.mutate({endpoint: sub.endpoint}).catch(() => {})
    await sub.unsubscribe()
  }
  return 'off'
}

// App Deployer's service worker: only shows alert notifications (Web Push) and opens the alert's page when one is
// clicked. It caches nothing and doesn't touch the dashboard's requests.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('push', (e) => {
  let n = {title: 'App Deployer', body: '', link: '/alerts', tag: undefined}
  try {
    n = {...n, ...e.data.json()}
  } catch {
    if (e.data) n.body = e.data.text()
  }
  e.waitUntil(
    self.registration.showNotification(n.title, {
      body: n.body,
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      // The same problem replaces its earlier notification (e.g. "resolved" replaces "down").
      tag: n.tag,
      renotify: !!n.tag,
      data: {link: n.link || '/alerts'},
    }),
  )
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const url = new URL(e.notification.data?.link || '/alerts', self.location.origin).href
  e.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({type: 'window', includeUncontrolled: true})
      const tab = tabs.find((t) => new URL(t.url).origin === self.location.origin)
      if (tab) {
        await tab.focus()
        return tab.navigate(url).catch(() => self.clients.openWindow(url))
      }
      return self.clients.openWindow(url)
    })(),
  )
})

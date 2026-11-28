self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', event => {
  // Notifications can appear on a locked or shared phone. The current list requires the crew session.
  const deutsch = self.navigator.language.toLowerCase().startsWith('de')
  event.waitUntil(self.registration.showNotification('Arbio', {
    body: deutsch ? 'Deine Auftragsliste wurde aktualisiert.' : 'Your job list has been updated.',
    tag: 'arbio-crew-jobs',
  }))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const landing = new URL('/crew/',self.location.origin).href
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true})
    for (const window of windows) {
      const url = new URL(window.url)
      if (url.origin === self.location.origin && (url.pathname === '/crew' || url.pathname.startsWith('/crew/'))) {
        // Revalidate the session and assignment even if this tab previously showed an old ticket.
        try {
          const current = await window.navigate(landing)
          if (current) { await current.focus(); return }
        } catch {
          // A closing or uncontrolled tab can disappear before navigation.
        }
      }
    }
    await self.clients.openWindow(landing)
  })())
})

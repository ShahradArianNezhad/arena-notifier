/* Agent Ping service worker: receives Web Push and shows the notification. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Agent finished', body: event.data ? event.data.text() : '' };
  }

  const title = data.title || 'Agent finished';
  const options = {
    body: data.body || '',
    tag: data.tag || 'agent-ping',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    renotify: true,
    vibrate: [120, 70, 120],
    requireInteraction: false,
    data: { url: data.url || '/', source: data.source || 'agent' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/';
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      let targetUrl;
      try {
        targetUrl = new URL(target, self.location.origin);
      } catch {
        targetUrl = new URL('/', self.location.origin);
      }
      for (const client of clients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === targetUrl.origin && clientUrl.pathname === targetUrl.pathname && 'focus' in client) {
            return client.focus();
          }
        } catch {
          /* ignore */
        }
      }
      return self.clients.openWindow(targetUrl.href);
    })()
  );
});

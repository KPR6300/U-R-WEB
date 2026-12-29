self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'U R WEB', body: 'You have a new update.' };
  }

  event.waitUntil(self.registration.showNotification(data.title || 'U R WEB', {
    body: data.body || 'You have a new call booking.',
    icon: '/favicon.svg',
    badge: '/favicon.svg',
    tag: data.tag || 'ur-web-notification',
    data: { url: data.url || '/admin' }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/admin';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      const existing = windowClients.find((client) => client.url.includes(url));
      if (existing) return existing.focus();
      return clients.openWindow(url);
    })
  );
});

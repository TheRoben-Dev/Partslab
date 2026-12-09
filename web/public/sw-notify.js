// Loaded into the generated service worker. Partslab only shows local notifications
// (computed on the device); there is no push subscription and no third-party push service.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/#/alerts', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin) return w.focus().then(() => w.navigate(url));
      }
      return self.clients.openWindow(url);
    }),
  );
});

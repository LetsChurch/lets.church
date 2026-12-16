// Web push only: shows notifications and opens them. It has no fetch handler,
// so it never caches or serves pages. Registered when someone turns push on
// (src/util/push.ts).

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data?.json() ?? {};
  } catch {
    // Show something regardless: browsers require a visible notification.
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Let's Church", {
      body: data.body || '',
      icon: '/android-chrome-192x192.png',
      tag: data.tag,
      data: { url: data.url, id: data.tag, seenAt: data.seenAt },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url: target, id, seenAt } = event.notification.data ?? {};
  let url = new URL('/', self.location.origin);
  try {
    const parsed = new URL(target, self.location.origin);
    if (parsed.origin === self.location.origin) url = parsed;
  } catch {
    // Fall back to the home page.
  }

  const markRead = id
    ? fetch('/trpc/notifications.markRead', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: { id, seenAt } }),
      }).catch(() => {})
    : undefined;
  event.waitUntil(Promise.all([self.clients.openWindow(url.href), markRead]));
});

// Take over from an older version right away; there are no cached pages that
// could end up mixed.
self.addEventListener('install', () => self.skipWaiting());

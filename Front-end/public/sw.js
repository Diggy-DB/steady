// Steady's service worker: shows reminders (push notifications from the send-reminders function) and opens the app
// when one is tapped. Nothing is cached here; the app works as before without it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const scope = self.registration.scope;
  // "/" or "./" means the app; it lives under the scope (GitHub Pages serves it from /steady/).
  const url = new URL(String(data.url || "").replace(/^\/+/, "") || "./", scope).href;
  event.waitUntil(self.registration.showNotification(data.title || "Steady", {
    body: data.body || "",
    tag: data.tag || undefined,
    icon: new URL("icons/icon-192.png", scope).href,
    badge: new URL("icons/icon-192.png", scope).href,
    data: { url },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find((w) => w.url.startsWith(self.registration.scope));
    if (!open) return self.clients.openWindow(url);
    const focused = await open.focus();
    if (url !== open.url && url.includes("#/") && "navigate" in focused) {
      try {
        await focused.navigate(url); // e.g. Study groups, for a new session
      } catch {
        // not allowed (an uncontrolled window): it stays where it was
      }
    }
    return focused;
  })());
});

// When releasing: bump V here AND the ?v= numbers in index.html.
const V = 10;
const VERSION = 's-cal-v' + V;
const SHELL = ['./', `./app.js?v=${V}`, `./styles.css?v=${V}`, `./config.js?v=${V}`,
  './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) =>
    Promise.allSettled(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' }))))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const put = (req, res) => caches.open(VERSION).then((c) => c.put(req, res)).catch(() => {});
const fallback = (req) => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./'));

// The page itself: always try the network first so new versions appear on the next open.
// On a very slow connection, fall back to the saved copy after 3 seconds.
function networkFirst(req) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done && r) { done = true; resolve(r); } };
    const net = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then((res) => {
      if (res.ok) put(req, res.clone());
      return res;
    });
    const t = setTimeout(() => fallback(req).then(finish), 3000);
    net.then((r) => { clearTimeout(t); finish(r); })
      .catch(() => fallback(req).then((r) => { clearTimeout(t); if (!done) { done = true; resolve(r || Response.error()); } }));
  });
}
// Versioned files (app.js?v=9 ...) never change, so the saved copy is used instantly.
function cacheFirst(req) {
  return caches.match(req).then((hit) => hit || fetch(req).then((res) => { if (res.ok) put(req, res.clone()); return res; })
    .catch(() => fallback(req).then((r) => r || Response.error())));
}
// Icons, manifest: show the saved copy, refresh it in the background.
function staleWhileRevalidate(req, ev) {
  return caches.match(req).then((hit) => {
    const net = fetch(req).then((res) => { if (res.ok) put(req, res.clone()); return res; });
    if (hit) { ev.waitUntil(net.catch(() => {})); return hit; }
    return net.catch(() => fallback(req).then((r) => r || Response.error()));
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html')) e.respondWith(networkFirst(req));
  else if (url.searchParams.has('v')) e.respondWith(cacheFirst(req));
  else e.respondWith(staleWhileRevalidate(req, e));
});

// Reminders sent by the S_Cal server (Web Push).
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  // iOS: every push must show a notification, or Safari cancels the subscription.
  e.waitUntil(self.registration.showNotification(d.title || 'S_Cal', {
    body: d.body || '', tag: d.tag || undefined, data: { url: d.url || './' },
    icon: 'icon-192.png', badge: 'icon-192.png'
  }));
});
// Tapping a reminder opens that appointment (in the open app, or by starting it).
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if (c.url.startsWith(self.registration.scope)) {
        try { await c.focus(); } catch { /* ignore */ }
        c.postMessage({ type: 'open-url', url });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});

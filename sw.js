/* BizKipe service worker: installable app + offline invoice builder.
   Caches only PUBLIC pages and files (home/builder, dashboard page shell, about, guides, scripts, icons).
   Page shells contain no personal data. It never stores admin, orders, payments or any /api/ response.
   A signed-in user's own dashboard data is kept separately by offline-sync.js (IndexedDB), not here. */
const CACHE = 'bizkipe-shell-v3';
const NET_TIMEOUT = 4000; // on a weak connection, fall back to the saved copy after 4 seconds

const PAGES = ['/', '/dashboard', '/about', '/guides', '/support', '/privacy', '/terms', '/refunds',
  '/guide/how-to-make-an-invoice-in-kenya', '/guide/how-to-write-a-quotation-in-kenya', '/guide/how-to-get-paid-on-time-in-kenya'];
const FILES = ['/offline.html', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png',
  '/logo.svg', '/favicon.svg', '/favicon.ico', '/supabase-config.js', '/announce.js', '/install.js', '/visit.js', '/offline.js', '/offline-sync.js'];
const CDN = ['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2'];
const CACHEABLE = new Set([...PAGES, ...FILES]);

function norm(path) {
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  path = path.replace(/\.html$/, '');
  return path === '' || path === '/index' ? '/' : path;
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // One missing file must not stop the app from installing, so add them one by one.
    await Promise.allSettled([...PAGES, ...FILES].map((u) => c.add(new Request(u, { cache: 'reload' }))));
    await Promise.allSettled(CDN.map((u) => fetch(u, { mode: 'no-cors' }).then((r) => c.put(u, r))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('slow')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (err) => { clearTimeout(t); reject(err); });
  });
}

// Network first (so people always get the newest version); saved copy when offline or very slow.
async function networkFirst(req, key, fallbackOffline) {
  const cache = await caches.open(CACHE);
  const net = fetch(req);
  try {
    const res = await withTimeout(net, NET_TIMEOUT);
    if (res && res.ok && res.type === 'basic') cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key, { ignoreSearch: true });
    if (hit) { net.catch(() => {}); return hit; }
    try { return await net; } catch (e2) { /* really offline */ }
    return fallbackOffline ? (await cache.match('/offline.html')) || Response.error() : Response.error();
  }
}

// Saved copy first, refreshed quietly in the background (used for the Supabase library).
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req.url);
  const refresh = fetch(req.url, { mode: 'no-cors' }).then((r) => { cache.put(req.url, r.clone()); return r; }).catch(() => null);
  return hit || (await refresh) || Response.error();
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (CDN.includes(req.url)) { e.respondWith(cacheFirst(req)); return; }
  if (url.origin !== self.location.origin) return;          // leave Supabase and other sites alone
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_vercel/')) return; // never touch payments or data calls
  const path = norm(url.pathname);
  if (req.mode === 'navigate') {
    if (CACHEABLE.has(path)) e.respondWith(networkFirst(req, path, true));
    else e.respondWith(fetch(req).catch(() => caches.match('/offline.html')));   // admin, orders, payments: always live
    return;
  }
  if (CACHEABLE.has(url.pathname)) e.respondWith(networkFirst(req, url.pathname, false));
});

// ---- Phone reminders (web push). The server sends a small JSON message; we show it as a notification.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {}; }
  const title = String(d.title || 'BizKipe').slice(0, 80);
  const url = typeof d.url === 'string' && /^\/(?!\/)/.test(d.url) ? d.url : '/dashboard';
  e.waitUntil(self.registration.showNotification(title, {
    body: String(d.body || '').slice(0, 200), icon: '/icon-192.png', badge: '/icon-192.png',
    tag: String(d.tag || 'bizkipe').slice(0, 40), data: { url }
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/dashboard';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin) { try { await c.focus(); if ('navigate' in c) await c.navigate(url); return; } catch (err) {} }
    }
    await self.clients.openWindow(url);
  })());
});

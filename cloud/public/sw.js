/* Antigravity Cloud iOS PWA Service Worker
 * - Enables standalone PWA installability & clean app shell updates on iOS Safari.
 * - NEVER caches RPC, WebSocket, SSE, OAuth, or authenticated HTML responses.
 */
const CACHE_NAME = 'agy-cloud-static-v1';

const STATIC_EXT_RE = /\.(?:css|js|png|jpg|jpeg|svg|webp|woff2?|ttf|mp3|json)$/i;

function isBypassPath(pathname) {
  return (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname.startsWith('/exa.') ||
    pathname.startsWith('/jetski.') ||
    pathname.startsWith('/voice/') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/cloud/login') ||
    pathname.startsWith('/proxy/') ||
    pathname.includes('Service') ||
    pathname.includes('connect-websocket')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') return;
  if (isBypassPath(url.pathname)) return;
  if (!STATIC_EXT_RE.test(url.pathname)) return;

  const accept = req.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('/');
      return undefined;
    })
  );
});

// Generation URLs retain immutable assets; mutable documents always revalidate.
const CACHE_NAME = 'claude-ui-v9';
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;
  // Public share viewer: a sandboxed document that must never be proxied by the app worker.
  if (url.pathname === '/s' || url.pathname.startsWith('/s/')) return;
  if (event.request.mode === 'navigate' || url.pathname === '/version.json') {
    event.respondWith(fetch(event.request, { cache: 'no-store' }).catch(() =>
      event.request.mode === 'navigate'
        ? new Response('<h1>Offline</h1><p>Please check your connection.</p>', {
          headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' },
        })
        : Response.error()));
    return;
  }
  if (/^\/assets\/generations\/[a-f0-9]{64}\//.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME).catch(() => null);
      const cached = cache ? await cache.match(event.request).catch(() => null) : null;
      if (cached) return cached;
      const response = await fetch(event.request);
      if (response.status === 200 && response.type === 'basic' && !response.redirected) {
        if (cache) await cache.put(event.request, response.clone()).catch(() => {});
      }
      return response;
    })().catch(() => Response.error()));
    return;
  }
  event.respondWith(fetch(event.request, { cache: 'no-cache' }).catch(() => Response.error()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names
    .filter(name => /^claude-ui-v\d+$/.test(name) && name !== CACHE_NAME)
    .map(name => caches.delete(name)))).catch(() => {}).then(() => self.clients.claim()));
});

// Shared with src/utils/pushIdentity.ts. The worker only reads this store.
async function readPushIdentity() {
  return new Promise(resolve => {
    let closed = false;
    const finish = (state = null) => {
      closed = true;
      clearTimeout(timer);
      resolve(state);
    };
    const timer = setTimeout(finish, 1000);
    const open = indexedDB.open('nassaj-push-identity', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = open.onblocked = () => finish();
    open.onsuccess = () => {
      const db = open.result;
      if (closed) return db.close();
      const transaction = db.transaction('device');
      db.close();
      const read = transaction.objectStore('device').get('active');
      transaction.onabort = () => finish();
      transaction.oncomplete = () => finish(read.result);
    };
  }).catch(() => null);
}

async function verifiedIdentity(binding, generation) {
  if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) return null;
  const state = await readPushIdentity();
  if (state?.suspended !== false || state.binding !== binding
    || !Number.isSafeInteger(state.generation) || state.generation < 1) return null;
  if (arguments.length > 1 && generation !== state.generation) return null;
  return state;
}

// Only controlled app tabs can answer. A stored fingerprint alone is never
// authority to disclose content, even after a transient storage outage ends.
function askOwner(client, identity) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const finish = authorized => {
      clearTimeout(timer);
      port1.close();
      if (authorized) resolve(client);
      else reject();
    };
    const timer = setTimeout(() => finish(false), 3500);
    port1.onmessageerror = () => finish(false);
    port1.onmessage = ({ data }) => finish(data?.binding === identity.binding
      && data.generation === identity.generation);
    try {
      client.postMessage({ type: 'notification:verify' }, [port2]);
    } catch { finish(false); }
  });
}

async function verifiedOwner(identity) {
  if (!identity) return null;
  try {
    const windows = await self.clients.matchAll({ type: 'window' });
    const candidates = windows.filter(client => new URL(client.url).origin === self.location.origin);
    const client = await Promise.any(candidates.map(candidate => askOwner(candidate, identity)));
    return await verifiedIdentity(identity.binding, identity.generation) ? client : null;
  } catch {
    return null;
  }
}

async function displayPush(event) {
  let detail;
  try { detail = event.data.json()?.protectedPush; } catch { /* Legacy text is unverified. */ }
  const identity = await verifiedIdentity(detail?.binding);
  const icons = { icon: '/logo-256.png', badge: '/logo-128.png' };
  if (!await verifiedOwner(identity)) {
    const arabic = self.navigator?.language?.startsWith('ar');
    return self.registration.showNotification(arabic ? 'إشعار جديد' : 'New notification', {
      ...icons, tag: 'unverified-push', renotify: true,
    });
  }
  const data = { ...detail.data, binding: identity.binding, generation: identity.generation };
  const tag = data.tag || `${data.sessionId || 'global'}:${data.code || 'default'}`;
  await self.registration.showNotification(detail.title, {
    ...icons, body: detail.body || '', data, tag, renotify: true,
  });
  // A logout may race the OS display after the initial identity read.
  if (await verifiedIdentity(identity.binding, identity.generation)) return;
  const shown = await self.registration.getNotifications({ tag });
  for (const notification of shown) {
    if (notification.data?.generation === identity.generation) notification.close();
  }
}

self.addEventListener('push', event => {
  if (event.data) event.waitUntil(displayPush(event));
});

// Without a verified owner, only bring Nassaj forward at its root: no session path, no content.
async function openAppRoot() {
  const windows = await self.clients.matchAll({ type: 'window' });
  const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
  if (existing) return existing.focus();
  return self.clients.openWindow('/');
}

async function navigateFromPush({ binding, generation, sessionId, provider, reminderId } = {}) {
  const client = await verifiedOwner(await verifiedIdentity(binding, generation));
  if (!client) return openAppRoot();
  await client.focus();
  if (!await verifiedIdentity(binding, generation)) return;
  const urlPath = sessionId ? `/session/${encodeURIComponent(sessionId)}` : '/';
  client.postMessage({ type: 'notification:navigate', binding, generation,
    sessionId: sessionId || null, provider: provider || null, reminderId: reminderId || null, urlPath });
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(navigateFromPush(event.notification.data || {}));
});

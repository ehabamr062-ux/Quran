// Bump this version (and the ?v= numbers in index.html) with every release,
// otherwise users keep getting the old cached copy.
const CACHE_NAME = 'al-noor-cache-v5';
const ASSETS = [
    './',
    './index.html',
    './style.css',
    './app.js',
    './quran_data.js',
    './app_icon_1782665380376.png'
];

// Install Event - Cache all essential local assets
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(cache => {
            console.log('[Service Worker] Caching App Shell');
            // cache: 'reload' bypasses the browser HTTP cache so a new
            // release is never precached from stale copies.
            return cache.addAll(ASSETS.map(asset => new Request(asset, { cache: 'reload' })));
        }).then(() => self.skipWaiting())
    );
});

// Activate Event - Delete any older caches
self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(keys => {
            return Promise.all(
                keys.map(key => {
                    if (key !== CACHE_NAME) {
                        console.log('[Service Worker] Removing old cache:', key);
                        return caches.delete(key);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

// Fetch Event - Network-First for app shell + external, Cache-First for heavy local assets
self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;
    
    const url = new URL(event.request.url);
    
    // For external requests (like Google Fonts, FontAwesome, or APIs)
    if (url.origin !== self.location.origin) {
        event.respondWith(
            fetch(event.request)
                .then(response => {
                    if (response.status === 200) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
                    }
                    return response;
                })
                .catch(() => caches.match(event.request))
        );
    } else if (
        // App shell code: network-first so updates reach users immediately,
        // falling back to the cached copy when offline.
        event.request.mode === 'navigate' ||
        url.pathname.endsWith('/') ||
        url.pathname.endsWith('/index.html') ||
        url.pathname.endsWith('/app.js') ||
        url.pathname.endsWith('/style.css')
    ) {
        event.respondWith(
            fetch(event.request)
                .then(response => {
                    if (response.status === 200) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
                    }
                    return response;
                })
                // ignoreSearch: index.html requests app.js?v=5 while the
                // precache stored plain app.js; both must match offline.
                .catch(() => caches.match(event.request, { ignoreSearch: true }))
        );
    } else {
        // Heavy/rarely-changing local assets (quran_data, icons): cache-first.
        event.respondWith(
            caches.match(event.request, { ignoreSearch: true }).then(cachedResponse => {
                if (cachedResponse) return cachedResponse;
                return fetch(event.request).then(response => {
                    if (response.status === 200) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
                    }
                    return response;
                });
            })
        );
    }
});

// Alarm storage in Service Worker memory
let alarms = [];

self.addEventListener('message', event => {
    const { type, payload } = event.data;
    
    if (type === 'SHOW_NOW') {
        const { title, body, icon, badge, url, requireInteraction } = payload;
        self.registration.showNotification(title, {
            body,
            icon: icon || 'app_icon_1782665380376.png',
            badge: badge || 'app_icon_1782665380376.png',
            data: { url },
            requireInteraction: requireInteraction || false
        });
    }
    
    if (type === 'SCHEDULE_ALARM') {
        // Add to alarms list
        alarms = alarms.filter(a => a.id !== payload.id);
        alarms.push(payload);
    }
    
    if (type === 'CANCEL_ALARM') {
        alarms = alarms.filter(a => a.id !== payload.id);
    }
});

// Periodic check in Service Worker (every 10 seconds)
setInterval(() => {
    const now = Date.now();
    const activeAlarms = alarms.filter(a => a.fireAt <= now);
    activeAlarms.forEach(alarm => {
        self.registration.showNotification('تطبيق النور — ' + alarm.title, {
            body: alarm.body,
            icon: alarm.icon || 'app_icon_1782665380376.png',
            badge: alarm.badge || 'app_icon_1782665380376.png',
            data: { url: alarm.url },
            requireInteraction: alarm.requireInteraction || false
        });
    });
    alarms = alarms.filter(a => a.fireAt > now);
}, 10000);

// Notification Click Handler to open app
self.addEventListener('notificationclick', event => {
    event.notification.close();
    const url = event.notification.data?.url || '/';
    event.waitUntil(
        self.clients.matchAll({ type: 'window' }).then(windowClients => {
            for (let client of windowClients) {
                if (client.url.includes(url) && 'focus' in client) {
                    return client.focus();
                }
            }
            if (self.clients.openWindow) {
                return self.clients.openWindow(url);
            }
        })
    );
});

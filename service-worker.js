// Bump this version (and the ?v= numbers in index.html) with every release,
// otherwise users keep getting the old cached copy.
const CACHE_NAME = 'al-noor-cache-v47';
// Tafseer cache survives app updates: a surah/ayah tafseer fetched once
// stays available offline afterwards.
const TAFSEER_CACHE = 'al-noor-tafseer-v1';
// Runtime cache survives app updates: fonts, icon font, helper libraries
// and API answers fetched once stay available offline afterwards.
const RUNTIME_CACHE = 'al-noor-runtime-v1';
// Scheduled alarms survive worker restarts in their own cache; the
// in-memory list alone died whenever the browser killed the worker.
const ALARM_CACHE = 'al-noor-alarms-v1';
const ALARM_STORE_URL = './__scheduled_alarms.json';
const ASSETS = [
    './',
    './index.html',
    './style.css',
    './app.js',
    './manifest.json',
    './icon.png'
];
// Downloaded in the background on first open so the biggest part of the
// app works offline afterwards: the full mushaf text plus the helper
// libraries and fonts the sections need. Each one is best-effort: a
// single failure never blocks installing the app shell.
const OFFLINE_ASSETS = [
    './quran_data.js',
    'https://fonts.googleapis.com/css2?family=Amiri:wght@400;700&family=Cairo:wght@300;400;600;700&family=Tajawal:wght@300;400;500;700&display=swap',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
    'https://cdn.jsdelivr.net/npm/chart.js',
    'https://html2canvas.hertzen.com/dist/html2canvas.min.js'
];

async function cacheBestEffort(cache, urls) {
    await Promise.allSettled(urls.map(async url => {
        const request = new Request(url, { cache: 'reload' });
        const response = await fetch(request);
        if (response.status === 200 || response.type === 'opaque') {
            await cache.put(request, response);
        }
    }));
}

// Install Event - Cache the app shell, then the offline pack
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(async cache => {
            console.log('[Service Worker] Caching App Shell + Offline Pack');
            // cache: 'reload' bypasses the browser HTTP cache so a new
            // release is never precached from stale copies.
            await cache.addAll(ASSETS.map(asset => new Request(asset, { cache: 'reload' })));
            await cacheBestEffort(cache, OFFLINE_ASSETS);
        }).then(() => self.skipWaiting())
    );
});

// Activate Event - Delete older app caches, keep tafseer + runtime
self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(keys => {
            return Promise.all(
                keys.map(key => {
                    if (key !== CACHE_NAME && key !== TAFSEER_CACHE && key !== RUNTIME_CACHE && key !== ALARM_CACHE) {
                        console.log('[Service Worker] Removing old cache:', key);
                        return caches.delete(key);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

function isLiveAudio(url, request) {
    // Recitation files and live radio are streamed, never cached: they
    // are huge / endless and range requests break cache storage.
    return request.destination === 'audio'
        || /\.mp3($|\?)/i.test(url.pathname)
        || url.hostname.includes('qurango.net')
        || url.hostname.includes('mp3quran.net');
}

// Fetch Event
self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;

    const url = new URL(event.request.url);
    if (isLiveAudio(url, event.request)) return; // straight to network

    // Tafseer (ar.muyassar): cache-first in the permanent tafseer cache.
    if (url.hostname === 'api.alquran.cloud' && url.pathname.includes('ar.muyassar')) {
        event.respondWith(
            caches.open(TAFSEER_CACHE).then(async cache => {
                const cached = await cache.match(event.request);
                if (cached) return cached;
                const response = await fetch(event.request);
                if (response.status === 200) cache.put(event.request, response.clone());
                return response;
            })
        );
        return;
    }

    // External libraries/fonts/APIs: network-first so answers stay fresh,
    // with the last saved copy served offline (prayer times, occasions,
    // imsakiya, chart/image libraries, fonts and icon font).
    if (url.origin !== self.location.origin) {
        event.respondWith(
            fetch(event.request)
                .then(response => {
                    if (response.status === 200 || response.type === 'opaque') {
                        const copy = response.clone();
                        caches.open(RUNTIME_CACHE).then(cache => cache.put(event.request, copy)).catch(() => {});
                    }
                    return response;
                })
                .catch(async () => {
                    const cached = await caches.match(event.request, { ignoreSearch: false });
                    if (cached) return cached;
                    return new Response(JSON.stringify({ offline: true }), {
                        status: 503,
                        headers: { 'Content-Type': 'application/json' }
                    });
                })
        );
        return;
    }

    // App shell code: network-first so updates reach users immediately,
    // falling back to the cached copy when offline.
    if (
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
                // ignoreSearch: index.html requests app.js?v=47 while the
                // precache stored plain app.js; both must match offline.
                .catch(async () => {
                    const cached = await caches.match(event.request, { ignoreSearch: true });
                    if (cached) return cached;
                    if (event.request.mode === 'navigate') {
                        return caches.match('./index.html', { ignoreSearch: true });
                    }
                    return new Response('', { status: 503 });
                })
        );
        return;
    }

    // Heavy/rarely-changing local assets (quran_data, icons, manifest):
    // cache-first, so the mushaf opens offline after the first visit.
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
});

// Alarm storage: memory + persistent cache copy, so a worker restart
// does not lose fallback alarms before periodic sync revives it.
let alarms = [];
let alarmQueue = Promise.resolve();

async function loadPersistedAlarms() {
    try {
        const cache = await caches.open(ALARM_CACHE);
        const response = await cache.match(ALARM_STORE_URL);
        if (!response) return [];
        const saved = await response.json();
        return Array.isArray(saved) ? saved : [];
    } catch (e) {
        return [];
    }
}

async function persistAlarms() {
    try {
        const cache = await caches.open(ALARM_CACHE);
        await cache.put(ALARM_STORE_URL, new Response(JSON.stringify(alarms), {
            headers: { 'Content-Type': 'application/json' }
        }));
    } catch (e) { /* best-effort */ }
}

function queueAlarmWork(work) {
    alarmQueue = alarmQueue.then(work, work);
    return alarmQueue;
}

async function mergePersistedAlarms() {
    const persisted = await loadPersistedAlarms();
    const byId = new Map();
    persisted.forEach(alarm => { if (alarm && alarm.id) byId.set(alarm.id, alarm); });
    alarms.forEach(alarm => { if (alarm && alarm.id) byId.set(alarm.id, alarm); });
    alarms = [...byId.values()];
    return alarms;
}

self.addEventListener('message', event => {
    const { type, payload } = event.data || {};
    const work = queueAlarmWork(async () => {
        await mergePersistedAlarms();
        if (type === 'SHOW_NOW') {
            const { title, body, icon, badge, url, requireInteraction, vibrate } = payload;
            await self.registration.showNotification(title, {
                body,
                icon: icon || 'icon.png',
                badge: badge || 'icon.png',
                data: { url },
                requireInteraction: requireInteraction || false,
                vibrate: vibrate || undefined
            });
        }
        if (type === 'SCHEDULE_ALARM') {
            alarms = alarms.filter(a => a.id !== payload.id);
            alarms.push(payload);
            await persistAlarms();
        }
        if (type === 'CANCEL_ALARM') {
            alarms = alarms.filter(a => a.id !== payload.id);
            await persistAlarms();
        }
        if (type === 'CHECK_ALARMS') {
            await checkDueAlarmsLocked();
        }
    });
    if (event.waitUntil) event.waitUntil(work);
});

async function checkDueAlarmsLocked() {
    await mergePersistedAlarms();
    const now = Date.now();
    const due = alarms.filter(a => a.fireAt <= now);
    for (const alarm of due) {
        await self.registration.showNotification('تطبيق النور — ' + alarm.title, {
            body: alarm.body,
            tag: alarm.id,
            icon: alarm.icon || 'icon.png',
            badge: alarm.badge || 'icon.png',
            data: { url: alarm.url },
            requireInteraction: alarm.requireInteraction || false,
            vibrate: alarm.vibrate || undefined
        });
    }
    alarms = alarms.filter(a => a.fireAt > now);
    await persistAlarms();
}

function checkDueAlarms() {
    return queueAlarmWork(checkDueAlarmsLocked);
}

// Periodic Background Sync wake-up (installed PWA, where supported):
// the browser revives this worker so due alarms can fire.
self.addEventListener('periodicsync', event => {
    if (event.tag === 'check-alarms') event.waitUntil(checkDueAlarms());
});

// Periodic check while this worker is alive (every 10 seconds).
// Note: browsers kill idle workers, so the reliable paths are
// scheduled notifications (showTrigger) and periodic sync above.
setInterval(checkDueAlarms, 10000);

// Notification Click Handler to open app
self.addEventListener('notificationclick', event => {
    event.notification.close();
    const rawUrl = event.notification.data?.url || './';
    const url = new URL(rawUrl.replace(/^\/#/, './#'), self.registration.scope).href;
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windowClients => {
            for (let client of windowClients) {
                if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
                    if ('navigate' in client) client.navigate(url).catch(() => {});
                    return client.focus();
                }
            }
            if (self.clients.openWindow) {
                return self.clients.openWindow(url);
            }
        })
    );
});

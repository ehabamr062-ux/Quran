// Bump this version (and the ?v= numbers in index.html) with every release,
// otherwise users keep getting the old cached copy.
const CACHE_NAME = 'al-noor-cache-v70';
// Downloaded surah audio survives app updates in its own cache; it is
// only ever filled by the user's explicit download button.
const AUDIO_CACHE = 'al-noor-audio-v1';
// Built-in adhan voices saved on the device survive app updates, so the
// adhan plays with no internet after the first online open.
const ADHAN_CACHE = 'al-noor-adhan-v1';
const ADHAN_URLS = new Set([
    'https://www.islamcan.com/audio/adhan/azan1.mp3',
    'https://www.islamcan.com/audio/adhan/azan2.mp3',
    'https://www.islamcan.com/audio/adhan/azan3.mp3',
    'https://www.islamcan.com/audio/adhan/azan4.mp3',
    'https://archive.org/download/Athan_Mawsoa_mp3/076-3.mp3',
    'https://archive.org/download/Athan_Mawsoa_mp3/026.mp3'
]);
const DEFAULT_ADHAN_URL = 'https://www.islamcan.com/audio/adhan/azan1.mp3';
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
    './push-config.js',
    './push-client.js',
    './app.js',
    './manifest.json',
    './icon.svg',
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
    'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js'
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
                    if (key !== CACHE_NAME && key !== TAFSEER_CACHE && key !== RUNTIME_CACHE && key !== ALARM_CACHE && key !== AUDIO_CACHE && key !== ADHAN_CACHE) {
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
    const canonicalAdhan = url.origin + url.pathname;
    if (ADHAN_URLS.has(canonicalAdhan)) {
        event.respondWith(serveAdhanAudio(event.request, canonicalAdhan));
        return;
    }
    if (isLiveAudio(url, event.request)) {
        // A surah the user downloaded for offline plays from the audio
        // cache (with range support for seeking); anything else streams
        // straight from the network and is never cached implicitly.
        if (/\.mp3($|\?)/i.test(url.pathname) && url.hostname.includes('mp3quran.net')) {
            event.respondWith(serveDownloadedAudio(event.request));
        }
        return;
    }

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

    // Location searches carry precise coordinates in the URL: never
    // persist them in Cache Storage on a shared device.
    if (url.hostname === 'nominatim.openstreetmap.org') return;

    // Public visit/install counters must reach the network directly and
    // must never be answered from (or written to) Cache Storage.
    if (url.hostname === 'abacus.jasoncameron.dev') return;

    // External libraries/fonts/APIs: network-first so answers stay fresh,
    // with the last saved copy served offline (prayer times, occasions,
    // imsakiya, chart/image libraries, fonts and icon font).
    if (url.origin !== self.location.origin) {
        event.respondWith(
            fetch(event.request)
                .then(response => {
                    const cacheableHost = [
                        'fonts.googleapis.com', 'fonts.gstatic.com',
                        'cdnjs.cloudflare.com', 'cdn.jsdelivr.net',
                        'www.gstatic.com',
                        'api.aladhan.com', 'api.alquran.cloud',
                        'mihrab-api.elghamri.se'
                    ].includes(url.hostname);
                    if (cacheableHost && (response.status === 200 || response.type === 'opaque')) {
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
        url.pathname.endsWith('/push-config.js') ||
        url.pathname.endsWith('/push-client.js') ||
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
                // ignoreSearch: index.html requests app.js?v=58 while the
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
    persisted.forEach(alarm => { const safe = sanitizeAlarm(alarm); if (safe) byId.set(safe.id, safe); });
    alarms.forEach(alarm => { const safe = sanitizeAlarm(alarm); if (safe) byId.set(safe.id, safe); });
    alarms = [...byId.values()];
    return alarms;
}

const ALLOWED_NOTIFICATION_PAGES = new Set(['home', 'read', 'listen', 'azkar', 'dhikr', 'qibla', 'settings', 'calendar', 'imsakiya']);
function safeNotificationUrl(raw) {
    try {
        const text = String(raw || './#home').replace(/^\/#/, './#');
        const url = new URL(text, self.registration.scope);
        const scope = new URL(self.registration.scope);
        if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return scope.href + '#home';
        const page = url.hash.replace('#', '');
        const autoplayAdhan = url.searchParams.get('autoplay_adhan') === 'true';
        const prayer = url.searchParams.get('prayer') || '';
        url.search = '';
        if (autoplayAdhan) {
            url.searchParams.set('autoplay_adhan', 'true');
            if (['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'].includes(prayer)) {
                url.searchParams.set('prayer', prayer);
            }
        }
        url.hash = ALLOWED_NOTIFICATION_PAGES.has(page) ? '#' + page : '#home';
        return url.href;
    } catch (e) {
        return self.registration.scope + '#home';
    }
}
function sanitizeAlarm(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const id = String(payload.id || '').slice(0, 80);
    const fireAt = Number(payload.fireAt);
    if (!id || !Number.isFinite(fireAt)) return null;
    const now = Date.now();
    if (fireAt < now - 5 * 60 * 1000 || fireAt > now + 8 * 24 * 60 * 60 * 1000) return null;
    const vibrate = Array.isArray(payload.vibrate)
        ? payload.vibrate.slice(0, 8).map(v => Math.min(2000, Math.max(0, Number(v) || 0))).filter(Boolean)
        : undefined;
    return {
        id,
        fireAt,
        title: String(payload.title || 'تطبيق النور').slice(0, 120),
        body: String(payload.body || '').slice(0, 300),
        icon: 'icon.png',
        badge: 'icon.png',
        url: safeNotificationUrl(payload.url),
        requireInteraction: !!payload.requireInteraction,
        vibrate: vibrate && vibrate.length ? vibrate : undefined
    };
}

self.addEventListener('message', event => {
    const { type, payload } = event.data || {};
    const work = queueAlarmWork(async () => {
        await mergePersistedAlarms();
        if (type === 'SHOW_NOW') {
            const safe = sanitizeAlarm({ ...payload, id: 'now', fireAt: Date.now() });
            if (!safe) return;
            await self.registration.showNotification(safe.title, {
                body: safe.body,
                icon: 'icon.png',
                badge: 'icon.png',
                data: { url: safe.url },
                requireInteraction: safe.requireInteraction,
                vibrate: safe.vibrate
            });
        }
        if (type === 'SCHEDULE_ALARM') {
            const safe = sanitizeAlarm(payload);
            if (!safe) return;
            alarms = alarms.filter(a => a.id !== safe.id);
            alarms.push(safe);
            await persistAlarms();
        }
        if (type === 'CANCEL_ALARM') {
            const id = String((payload && payload.id) || '').slice(0, 80);
            alarms = alarms.filter(a => a.id !== id);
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
            icon: 'icon.png',
            badge: 'icon.png',
            data: { url: safeNotificationUrl(alarm.url) },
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

// Server Web Push (Cloudflare Worker): the push service wakes this
// worker while the PWA is closed. A web service worker cannot play the
// full adhan by itself; it shows a loud, persistent prayer notification
// (system sound + vibration) and tapping it opens the app with
// autoplay_adhan=true so the saved adhan voice starts there.
self.addEventListener('push', event => {
    let payload = {};
    try { payload = event.data ? event.data.json() : {}; } catch (e) { payload = {}; }
    // Our Worker sends a flat payload; accept a nested data/notification
    // shape too so older senders keep working.
    const data = { ...(payload || {}), ...((payload && payload.data) || {}) };
    const notification = (payload && payload.notification) || {};
    const kind = ['prayer', 'pre', 'test'].includes(data.kind) ? data.kind : 'prayer';
    const prayerKey = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'].includes(data.prayerKey)
        ? data.prayerKey : '';
    const title = String(data.title || notification.title || 'تطبيق النور').slice(0, 120);
    const body = String(data.body || notification.body || 'حان وقت الصلاة — حيّ على الصلاة').slice(0, 300);
    const alarmId = String(data.alarmId || ('push_' + kind + '_' + prayerKey)).slice(0, 100);
    const rawUrl = kind === 'prayer'
        ? './?autoplay_adhan=true' + (prayerKey ? '&prayer=' + encodeURIComponent(prayerKey) : '') + '#home'
        : (data.url || './#home');
    const url = safeNotificationUrl(rawUrl);
    const soundOff = data.soundEnabled === false || data.soundEnabled === 'false';
    event.waitUntil(self.registration.showNotification(title, {
        body,
        icon: 'icon.png',
        badge: 'icon.png',
        tag: alarmId,
        renotify: true,
        requireInteraction: kind === 'prayer',
        silent: soundOff,
        vibrate: soundOff ? undefined : [400, 200, 400, 200, 800],
        data: { url, prayerKey, kind }
    }));
});

// If the browser rotates the push subscription, resubscribe with the
// same key and tell any open page to re-register with the Worker. With
// no page open, the next app open re-registers (push-client init sync).
self.addEventListener('pushsubscriptionchange', event => {
    const key = event.oldSubscription && event.oldSubscription.options
        && event.oldSubscription.options.applicationServerKey;
    event.waitUntil((async () => {
        try {
            if (key) {
                await self.registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: key
                });
            }
        } catch (e) { }
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
            client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
        }
    })());
});

// Notification Click Handler to open app
self.addEventListener('notificationclick', event => {
    event.notification.close();
    const url = safeNotificationUrl(event.notification.data?.url || './#home');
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


// Serve a stored audio file, honouring Range requests so the player
// can seek inside it offline. Opaque (no-CORS) copies are returned
// whole; media elements accept a full 200 answer to a Range request.
async function serveCachedAudio(cache, key, request) {
    const cached = await cache.match(key, { ignoreSearch: true });
    if (!cached) return null;
    if (cached.type === 'opaque') return cached;
    const range = request.headers.get('range');
    if (!range) return cached;
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) return cached;
    const blob = await cached.clone().blob();
    const total = blob.size;
    let start = match[1] === '' ? Math.max(0, total - (parseInt(match[2], 10) || 0)) : parseInt(match[1], 10);
    let end = match[1] === '' || match[2] === '' ? total - 1 : Math.min(parseInt(match[2], 10), total - 1);
    if (!Number.isFinite(start) || start < 0 || start >= total || end < start) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    return new Response(blob.slice(start, end + 1), {
        status: 206,
        headers: {
            'Content-Type': cached.headers.get('Content-Type') || 'audio/mpeg',
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(end - start + 1),
            'Accept-Ranges': 'bytes'
        }
    });
}

// Built-in adhan: cache-first from the permanent adhan cache. On a
// miss, download the whole file once, save it, then serve it; if the
// download fails (offline, voice never saved), fall back to the saved
// default voice so an adhan still sounds.
async function serveAdhanAudio(request, canonicalUrl) {
    const cache = await caches.open(ADHAN_CACHE);
    const saved = await serveCachedAudio(cache, canonicalUrl, request);
    if (saved) return saved;
    try {
        let response = null;
        try {
            response = await fetch(canonicalUrl, { mode: 'cors', cache: 'reload' });
            if (!response.ok) response = null;
        } catch (e) { response = null; }
        if (!response) response = await fetch(canonicalUrl, { mode: 'no-cors', cache: 'reload' });
        if (response.type !== 'opaque') {
            const type = response.headers.get('Content-Type') || '';
            if (!response.ok || !/(audio|octet-stream)/i.test(type)) throw new Error('not audio');
        }
        await cache.put(canonicalUrl, response.clone());
        return (await serveCachedAudio(cache, canonicalUrl, request)) || response;
    } catch (e) {
        if (canonicalUrl !== DEFAULT_ADHAN_URL) {
            const fallback = await serveCachedAudio(cache, DEFAULT_ADHAN_URL, request);
            if (fallback) return fallback;
        }
        return new Response('', { status: 503 });
    }
}

// Downloaded-surah playback: serve the stored file offline; anything
// not downloaded streams from the network as before.
async function serveDownloadedAudio(request) {
    try {
        const cache = await caches.open(AUDIO_CACHE);
        return (await serveCachedAudio(cache, request.url, request)) || fetch(request);
    } catch (e) {
        return fetch(request);
    }
}

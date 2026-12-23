// Al-Noor prayer push Worker (free Cloudflare plan, no card needed).
// The same Worker also serves Bayan warehouse push (warehouse.js):
// separate routes (/warehouse/*), separate KV keys (wh:*), same cron,
// same VAPID key pair. Warehouse polling stays off until its env vars
// are filled in, and its failures never break adhan.
//
// The PWA registers its Web Push subscription + prayer settings here.
// A cron trigger runs every minute, checks each device's precomputed
// alarm list in KV, and sends due prayer / pre-prayer notifications
// with standard Web Push (VAPID + RFC 8291 encryption, see webpush.js).
//
// KV free-tier note: list() is limited to 1,000/day, so the cron never
// lists. Device ids live in one index key; the cron reads the index
// plus one record per device (reads are 100,000/day). Writes stay low:
// registration, one schedule refresh a day, and one dedup write per
// notification sent. That fits the free tier for a small user base;
// move to D1 if registrations ever grow into the thousands.

import { generateSchedule, validateSettings } from './prayer-schedule.js';
import { sendWebPush } from './webpush.js';
import {
    ALLOWED_ORIGIN, jsonResponse, readJsonBody, validateSubscription, vapidFromEnv
} from './shared.js';
import { handleWarehouseFetch, runWarehouseScheduled, warehouseConfigured } from './warehouse.js';

const INDEX_KEY = 'index:devices';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const TEST_MIN_INTERVAL_MS = 30 * 1000;
const REGISTER_MIN_INTERVAL_MS = 2000;
const REFRESH_WHEN_LEFT_MS = 24 * 60 * 60 * 1000;
const LATE_GRACE_MS = 10 * 60 * 1000;

function deviceKey(deviceId) {
    return 'dev:' + deviceId;
}

async function loadIndex(kv) {
    try {
        const ids = JSON.parse(await kv.get(INDEX_KEY) || '[]');
        return Array.isArray(ids) ? ids.filter(id => DEVICE_ID_PATTERN.test(id)) : [];
    } catch (e) {
        return [];
    }
}

async function saveIndex(kv, ids) {
    await kv.put(INDEX_KEY, JSON.stringify([...new Set(ids)]));
}

async function loadDevice(kv, deviceId) {
    const raw = await kv.get(deviceKey(deviceId));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

async function saveDevice(kv, deviceId, record) {
    await kv.put(deviceKey(deviceId), JSON.stringify(record));
}

async function removeDevice(kv, deviceId) {
    await kv.delete(deviceKey(deviceId));
    const ids = await loadIndex(kv);
    if (ids.includes(deviceId)) await saveIndex(kv, ids.filter(id => id !== deviceId));
}

function pruneSent(sent, nowMs) {
    const kept = {};
    for (const [id, at] of Object.entries(sent || {})) {
        if (Number(at) > nowMs - 7 * 24 * 60 * 60 * 1000) kept[id] = at;
    }
    return kept;
}

async function refreshSchedule(record, nowMs, fetchImpl) {
    const schedule = await generateSchedule(
        record.settings, nowMs, Object.keys(record.sent || {}), fetchImpl
    );
    record.settings = schedule.settings;
    record.alarms = schedule.alarms;
    record.scheduleUntil = schedule.scheduleUntil;
    record.nextFireAt = schedule.nextFireAt;
    return record;
}

async function handleRegister(request, env, deps, origin) {
    const body = await readJsonBody(request);
    const deviceId = String(body.deviceId || '');
    if (!DEVICE_ID_PATTERN.test(deviceId)) return jsonResponse(400, { ok: false, error: 'invalid-device' }, origin);
    let subscription;
    let settings;
    try {
        subscription = validateSubscription(body.subscription);
        settings = validateSettings(body.settings);
    } catch (e) {
        return jsonResponse(400, { ok: false, error: e.message }, origin);
    }
    const nowMs = deps.nowMs();
    const existing = await loadDevice(env.PUSH_KV, deviceId);
    if (existing && existing.lastRegisterAt && nowMs - existing.lastRegisterAt < REGISTER_MIN_INTERVAL_MS) {
        return jsonResponse(200, { ok: true, nextFireAt: existing.nextFireAt || null }, origin);
    }
    const record = {
        subscription,
        settings,
        sent: pruneSent(existing && existing.sent, nowMs),
        alarms: [],
        scheduleUntil: 0,
        nextFireAt: null,
        createdAt: (existing && existing.createdAt) || nowMs,
        updatedAt: nowMs,
        lastRegisterAt: nowMs,
        lastTestAt: (existing && existing.lastTestAt) || 0
    };
    try {
        await refreshSchedule(record, nowMs, deps.fetchImpl);
    } catch (e) {
        // Registration still succeeds; the cron retries the schedule.
        record.scheduleError = String(e && e.message || e).slice(0, 120);
    }
    await saveDevice(env.PUSH_KV, deviceId, record);
    if (!existing) {
        const ids = await loadIndex(env.PUSH_KV);
        if (!ids.includes(deviceId)) {
            ids.push(deviceId);
            await saveIndex(env.PUSH_KV, ids);
        }
    }
    return jsonResponse(200, { ok: true, nextFireAt: record.nextFireAt }, origin);
}

async function handleUnregister(request, env, origin) {
    const body = await readJsonBody(request);
    const deviceId = String(body.deviceId || '');
    if (!DEVICE_ID_PATTERN.test(deviceId)) return jsonResponse(400, { ok: false, error: 'invalid-device' }, origin);
    await removeDevice(env.PUSH_KV, deviceId);
    return jsonResponse(200, { ok: true }, origin);
}

async function handleTest(request, env, deps, origin) {
    const body = await readJsonBody(request);
    const deviceId = String(body.deviceId || '');
    if (!DEVICE_ID_PATTERN.test(deviceId)) return jsonResponse(400, { ok: false, error: 'invalid-device' }, origin);
    const record = await loadDevice(env.PUSH_KV, deviceId);
    if (!record) return jsonResponse(404, { ok: false, error: 'not-registered' }, origin);
    const nowMs = deps.nowMs();
    if (record.lastTestAt && nowMs - record.lastTestAt < TEST_MIN_INTERVAL_MS) {
        return jsonResponse(429, { ok: false, error: 'test-too-soon' }, origin);
    }
    const status = await sendWebPush(record.subscription, {
        title: 'تطبيق النور — 🔔 إشعار تجربة',
        body: 'الإشعار وصل والتطبيق مقفول. كده تنبيه الصلاة هيوصلك في وقته إن شاء الله.',
        kind: 'test',
        prayerKey: '',
        alarmId: 'test_' + nowMs,
        soundEnabled: record.settings.soundEnabled !== false,
        url: './#home'
    }, vapidFromEnv(env), { ttlSeconds: 600, urgency: 'high', nowMs }, deps.fetchImpl);
    if (status === 404 || status === 410) {
        await removeDevice(env.PUSH_KV, deviceId);
        return jsonResponse(410, { ok: false, error: 'subscription-gone' }, origin);
    }
    if (status < 200 || status >= 300) {
        return jsonResponse(502, { ok: false, error: 'push-service-' + status }, origin);
    }
    record.lastTestAt = nowMs;
    await saveDevice(env.PUSH_KV, deviceId, record);
    return jsonResponse(200, { ok: true }, origin);
}

export async function handleFetch(request, env, depsInput) {
    const deps = {
        fetchImpl: (depsInput && depsInput.fetchImpl) || ((input, init) => fetch(input, init)),
        nowMs: (depsInput && depsInput.nowMs) || (() => Date.now())
    };
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') {
        if (origin !== ALLOWED_ORIGIN) return new Response(null, { status: 403 });
        return new Response(null, {
            status: 204,
            headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type',
                'Access-Control-Max-Age': '86400',
                'Vary': 'Origin'
            }
        });
    }
    if (origin && origin !== ALLOWED_ORIGIN) {
        return jsonResponse(403, { ok: false, error: 'origin-not-allowed' }, origin);
    }
    try {
        if (request.method === 'GET' && url.pathname === '/health') {
            return jsonResponse(200, {
                ok: true,
                service: 'al-noor-prayer-push',
                warehouseConfigured: warehouseConfigured(env)
            }, origin);
        }
        if (request.method !== 'POST') return jsonResponse(404, { ok: false, error: 'not-found' }, origin);
        if (url.pathname === '/register') return await handleRegister(request, env, deps, origin);
        if (url.pathname === '/unregister') return await handleUnregister(request, env, origin);
        if (url.pathname === '/test') return await handleTest(request, env, deps, origin);
        if (url.pathname.startsWith('/warehouse/')) {
            const warehouseResponse = await handleWarehouseFetch(request, env, deps, origin, url.pathname);
            if (warehouseResponse) return warehouseResponse;
        }
        return jsonResponse(404, { ok: false, error: 'not-found' }, origin);
    } catch (e) {
        const message = String(e && e.message || e);
        const status = message === 'body-too-large' ? 413 : 500;
        return jsonResponse(status, { ok: false, error: message.slice(0, 120) }, origin);
    }
}

async function processDevice(env, deviceId, nowMs, deps, summary) {
    const record = await loadDevice(env.PUSH_KV, deviceId);
    if (!record) {
        await removeDevice(env.PUSH_KV, deviceId);
        summary.removed++;
        return;
    }
    record.sent = pruneSent(record.sent, nowMs);
    let dirty = false;

    const needsRefresh = !record.scheduleUntil
        || record.scheduleUntil - nowMs < REFRESH_WHEN_LEFT_MS;
    if (needsRefresh) {
        try {
            await refreshSchedule(record, nowMs, deps.fetchImpl);
            delete record.scheduleError;
            dirty = true;
            summary.refreshed++;
        } catch (e) {
            record.scheduleError = String(e && e.message || e).slice(0, 120);
            dirty = true;
            summary.errors++;
        }
    }

    const due = (record.alarms || []).filter(alarm =>
        alarm.fireAt <= nowMs && !record.sent[alarm.id]
    );
    for (const alarm of due) {
        if (alarm.fireAt < nowMs - LATE_GRACE_MS) {
            // Too late to be useful; mark it so it never fires stale.
            record.sent[alarm.id] = nowMs;
            dirty = true;
            summary.expired++;
            continue;
        }
        const status = await sendWebPush(record.subscription, {
            title: alarm.title,
            body: alarm.body,
            kind: alarm.kind,
            prayerKey: alarm.prayerKey,
            alarmId: alarm.id,
            soundEnabled: alarm.soundEnabled !== false,
            url: alarm.kind === 'prayer'
                ? './?autoplay_adhan=true&prayer=' + encodeURIComponent(alarm.prayerKey) + '#home'
                : './#home'
        }, vapidFromEnv(env), {
            ttlSeconds: alarm.kind === 'prayer' ? 1800 : 600,
            urgency: alarm.kind === 'prayer' ? 'high' : 'normal',
            topic: (alarm.kind + '-' + alarm.prayerKey).slice(0, 32),
            nowMs
        }, deps.fetchImpl);
        if (status === 404 || status === 410) {
            await removeDevice(env.PUSH_KV, deviceId);
            summary.removed++;
            return;
        }
        if (status >= 200 && status < 300) {
            record.sent[alarm.id] = nowMs;
            summary.sent++;
        } else {
            // Leave unsent: the next minute retries inside the grace window.
            summary.errors++;
        }
        dirty = true;
    }

    if (dirty) {
        record.alarms = (record.alarms || []).filter(alarm => alarm.fireAt > nowMs - LATE_GRACE_MS);
        const upcoming = record.alarms.filter(alarm => alarm.fireAt > nowMs && !record.sent[alarm.id]);
        record.nextFireAt = upcoming.length ? upcoming[0].fireAt : null;
        record.updatedAt = nowMs;
        await saveDevice(env.PUSH_KV, deviceId, record);
    }
}

export async function runScheduled(env, nowMs, depsInput) {
    const deps = { fetchImpl: (depsInput && depsInput.fetchImpl) || ((input, init) => fetch(input, init)) };
    const summary = { devices: 0, sent: 0, expired: 0, refreshed: 0, removed: 0, errors: 0 };
    const ids = await loadIndex(env.PUSH_KV);
    summary.devices = ids.length;
    for (const deviceId of ids) {
        try {
            await processDevice(env, deviceId, nowMs, deps, summary);
        } catch (e) {
            summary.errors++;
        }
    }
    // Warehouse push runs after adhan, in the same minute. It is a
    // no-op until FIREBASE_API_KEY + WAREHOUSE_SERIALS are set, and a
    // failure there must never take adhan down with it.
    try {
        summary.warehouse = await runWarehouseScheduled(env, nowMs, deps);
    } catch (e) {
        summary.warehouse = { configured: warehouseConfigured(env), errors: 1 };
        summary.errors++;
    }
    return summary;
}

export default {
    fetch(request, env) {
        return handleFetch(request, env);
    },
    async scheduled(event, env, ctx) {
        ctx.waitUntil((async () => {
            try {
                const summary = await runScheduled(env, Date.now());
                console.log('scheduled', JSON.stringify(summary));
            } catch (e) {
                console.error('scheduled-failed', String(e && e.stack || e));
            }
        })());
    }
};

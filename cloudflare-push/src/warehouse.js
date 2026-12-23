// Bayan warehouse push, served by the same Worker as Al-Noor adhan.
//
// Flow: the Bayan app writes notifications to Firestore
//   users/{serial}/warehouse_notifications/{id}
// with pushStatus='pending_server', audience='approved_devices',
// excludeDeviceId (the sender), scheduledFor (null or a due time) and
// dedupeKey. Devices register their Web Push subscription here via
// POST /warehouse/register using the SAME deviceId as their
// users/{serial}/warehouse_devices/{deviceId} document. Every minute
// the cron polls Firestore REST for pending notifications per serial,
// sends Web Push to the registered devices that are still approved in
// warehouse_devices (status='approved', or appType='admin'), except
// excludeDeviceId, then PATCHes pushStatus to 'sent'/'failed'.
//
// Configuration (no secrets in code):
//   FIREBASE_API_KEY   var: the public Firebase web API key. It is not
//                      a secret (it ships in the web app), but it is
//                      read from env so nothing is hard-coded here.
//                      Empty = warehouse polling disabled, Al-Noor
//                      keeps working untouched.
//   WAREHOUSE_SERIALS  var: comma-separated serials to poll. Empty =
//                      polling disabled. When set, registration is
//                      only accepted for these serials.
//   FIREBASE_PROJECT_ID var, defaults to 'ehab-accounting'.
//   VAPID_PRIVATE_JWK  secret, shared with Al-Noor (see shared.js).
//
// Firestore access is unauthenticated REST with the API key, so the
// project's security rules decide what this Worker may read/write.
// Rules must allow, for the configured serials only as far as rules
// can express it: read warehouse_notifications / warehouse_devices /
// warehouse_items (selected fields only) and update pushStatus /
// pushSentAt / pushDeliveredCount / pushResult on notifications.
// Review that with Amr before deploy; do not widen rules silently.
//
// Free-tier budget (Cloudflare KV + Firestore Spark):
//   KV free: 100k reads/day, 1k writes/day, 1k list/day (never used).
//   Per serial per minute the cron reads 1 daily-setting key
//   (1,440 reads/day/serial) and, only when notifications are due,
//   the device index + one record per device. Writes: registration,
//   one dedupe key per notification, one daily-sent key per day.
//   Firestore free: 50k document reads/day, 20k writes/day. One
//   runQuery per serial per minute (1,440/day/serial; an empty query
//   bills one read), device/item reads only when needed, one PATCH
//   write per notification. Comfortable for a handful of serials;
//   with many serials, poll less often or stagger serials by minute.

import { sendWebPush } from './webpush.js';
import { jsonResponse, readJsonBody, validateSubscription, vapidFromEnv } from './shared.js';

const SERIAL_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const APP_TYPES = new Set(['admin', 'mobile', 'desktop']);
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_DEVICES_PER_SERIAL = 50;
const MAX_SERIALS = 20;
const PENDING_LIMIT = 50;
const DAILY_COUNT_LIMIT = 200;
const REGISTER_MIN_INTERVAL_MS = 2000;
const TRANSIENT_RETRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEDUPE_TTL_SECONDS = 7 * 24 * 60 * 60;
const CAIRO_TIMEZONE = 'Africa/Cairo';

// KV keys, all under wh: so they never collide with Al-Noor keys
// (index:devices, dev:{deviceId}).
function indexKey(serial) { return 'wh:index:' + serial; }
function deviceKey(serial, deviceId) { return 'wh:dev:' + serial + ':' + deviceId; }
function dedupeKey(serial, key) {
    return 'wh:dedup:' + serial + ':' + String(key).replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 200);
}
function dailySettingKey(serial) { return 'wh:daily-setting:' + serial; }
function dailySentKey(serial, cairoDate) { return 'wh:daily-sent:' + serial + ':' + cairoDate; }

export function parseSerials(env) {
    const raw = String((env && env.WAREHOUSE_SERIALS) || '');
    const serials = raw.split(/[\s,;]+/).map(s => s.trim()).filter(s => SERIAL_PATTERN.test(s));
    return [...new Set(serials)].slice(0, MAX_SERIALS);
}

export function warehouseConfigured(env) {
    return Boolean(env && env.FIREBASE_API_KEY) && parseSerials(env).length > 0;
}

function serialAllowed(env, serial) {
    const serials = parseSerials(env);
    // Before the vars are filled in, registration still works so
    // devices can pre-register; once serials are configured, only
    // those serials may register or change settings.
    return serials.length === 0 || serials.includes(serial);
}

async function loadJson(kv, key) {
    const raw = await kv.get(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
}

async function loadDeviceIds(kv, serial) {
    const ids = await loadJson(kv, indexKey(serial));
    return Array.isArray(ids) ? ids.filter(id => DEVICE_ID_PATTERN.test(id)) : [];
}

async function saveDeviceIds(kv, serial, ids) {
    await kv.put(indexKey(serial), JSON.stringify([...new Set(ids)]));
}

async function loadDevices(kv, serial) {
    const ids = await loadDeviceIds(kv, serial);
    const devices = [];
    for (const deviceId of ids) {
        const record = await loadJson(kv, deviceKey(serial, deviceId));
        if (record && record.subscription) devices.push({ ...record, deviceId });
    }
    return devices;
}

async function removeDevice(kv, serial, deviceId) {
    await kv.delete(deviceKey(serial, deviceId));
    const ids = await loadDeviceIds(kv, serial);
    if (ids.includes(deviceId)) {
        await saveDeviceIds(kv, serial, ids.filter(id => id !== deviceId));
    }
}

// ---- HTTP handlers -------------------------------------------------

async function handleRegister(request, env, deps, origin) {
    const body = await readJsonBody(request);
    const serial = String(body.serial || '');
    const deviceId = String(body.deviceId || '');
    if (!SERIAL_PATTERN.test(serial)) return jsonResponse(400, { ok: false, error: 'invalid-serial' }, origin);
    if (!DEVICE_ID_PATTERN.test(deviceId)) return jsonResponse(400, { ok: false, error: 'invalid-device' }, origin);
    if (!serialAllowed(env, serial)) return jsonResponse(403, { ok: false, error: 'serial-not-configured' }, origin);
    const appType = body.appType === undefined ? 'mobile' : String(body.appType);
    if (!APP_TYPES.has(appType)) return jsonResponse(400, { ok: false, error: 'invalid-app-type' }, origin);
    let subscription;
    try {
        subscription = validateSubscription(body.subscription);
    } catch (e) {
        return jsonResponse(400, { ok: false, error: e.message }, origin);
    }
    const nowMs = deps.nowMs();
    const existing = await loadJson(env.PUSH_KV, deviceKey(serial, deviceId));
    if (existing && existing.lastRegisterAt && nowMs - existing.lastRegisterAt < REGISTER_MIN_INTERVAL_MS) {
        return jsonResponse(200, { ok: true, serial, deviceId, appType: existing.appType || appType }, origin);
    }
    if (!existing) {
        const ids = await loadDeviceIds(env.PUSH_KV, serial);
        if (ids.length >= MAX_DEVICES_PER_SERIAL) {
            return jsonResponse(429, { ok: false, error: 'too-many-devices' }, origin);
        }
    }
    const record = {
        serial,
        deviceId,
        appType,
        subscription,
        createdAt: (existing && existing.createdAt) || nowMs,
        updatedAt: nowMs,
        lastRegisterAt: nowMs
    };
    await env.PUSH_KV.put(deviceKey(serial, deviceId), JSON.stringify(record));
    if (!existing) {
        const ids = await loadDeviceIds(env.PUSH_KV, serial);
        if (!ids.includes(deviceId)) {
            ids.push(deviceId);
            await saveDeviceIds(env.PUSH_KV, serial, ids);
        }
    }
    return jsonResponse(200, { ok: true, serial, deviceId, appType }, origin);
}

async function handleUnregister(request, env, origin) {
    const body = await readJsonBody(request);
    const serial = String(body.serial || '');
    const deviceId = String(body.deviceId || '');
    if (!SERIAL_PATTERN.test(serial)) return jsonResponse(400, { ok: false, error: 'invalid-serial' }, origin);
    if (!DEVICE_ID_PATTERN.test(deviceId)) return jsonResponse(400, { ok: false, error: 'invalid-device' }, origin);
    await removeDevice(env.PUSH_KV, serial, deviceId);
    return jsonResponse(200, { ok: true }, origin);
}

// Daily summary setting per serial. Default is OFF: nothing is sent
// until Amr explicitly enables it with a Cairo wall-clock time.
async function handleDailySetting(request, env, deps, origin) {
    const body = await readJsonBody(request);
    const serial = String(body.serial || '');
    if (!SERIAL_PATTERN.test(serial)) return jsonResponse(400, { ok: false, error: 'invalid-serial' }, origin);
    if (!serialAllowed(env, serial)) return jsonResponse(403, { ok: false, error: 'serial-not-configured' }, origin);
    const existing = await loadJson(env.PUSH_KV, dailySettingKey(serial));
    const enabled = body.enabled === true;
    const time = body.time === undefined
        ? ((existing && existing.time) || '09:00')
        : String(body.time);
    if (!TIME_PATTERN.test(time)) return jsonResponse(400, { ok: false, error: 'invalid-time' }, origin);
    const setting = { serial, enabled, time, timezone: CAIRO_TIMEZONE, updatedAt: deps.nowMs() };
    await env.PUSH_KV.put(dailySettingKey(serial), JSON.stringify(setting));
    return jsonResponse(200, { ok: true, setting }, origin);
}

export async function handleWarehouseFetch(request, env, deps, origin, pathname) {
    if (pathname === '/warehouse/register') return handleRegister(request, env, deps, origin);
    if (pathname === '/warehouse/unregister') return handleUnregister(request, env, origin);
    if (pathname === '/warehouse/daily-setting') return handleDailySetting(request, env, deps, origin);
    return null;
}

// ---- Firestore REST ------------------------------------------------

function firestoreBase(env) {
    const project = String(env.FIREBASE_PROJECT_ID || 'ehab-accounting');
    return 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(project)
        + '/databases/(default)/documents';
}

function decodeField(field) {
    if (!field || typeof field !== 'object') return null;
    if ('stringValue' in field) return field.stringValue;
    if ('integerValue' in field) return Number(field.integerValue);
    if ('doubleValue' in field) return Number(field.doubleValue);
    if ('booleanValue' in field) return field.booleanValue === true;
    if ('timestampValue' in field) return field.timestampValue;
    if ('nullValue' in field) return null;
    return null;
}

function decodeDocument(doc) {
    const name = String((doc && doc.name) || '');
    const id = name.split('/').pop() || '';
    const fields = {};
    for (const [key, value] of Object.entries((doc && doc.fields) || {})) {
        fields[key] = decodeField(value);
    }
    return { id, name, fields };
}

// createdAt / scheduledFor arrive as ms numbers in newer writers and
// ISO strings in the current app; accept both, plus Firestore
// timestamps (decoded to ISO strings above).
function timeValueMs(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) {
        const asNumber = Number(text);
        return asNumber > 0 ? asNumber : null;
    }
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : parsed;
}

async function firestoreRunQuery(env, deps, serial, structuredQuery) {
    const url = firestoreBase(env) + '/users/' + encodeURIComponent(serial)
        + ':runQuery?key=' + encodeURIComponent(env.FIREBASE_API_KEY);
    const response = await deps.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ structuredQuery })
    });
    if (!response || response.status < 200 || response.status >= 300) {
        throw new Error('firestore-query-' + (response ? response.status : 'no-response'));
    }
    const rows = await response.json();
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => row && row.document).map(row => decodeDocument(row.document));
}

async function fetchPendingNotifications(env, deps, serial) {
    return firestoreRunQuery(env, deps, serial, {
        from: [{ collectionId: 'warehouse_notifications' }],
        select: {
            fields: ['title', 'body', 'type', 'createdAt', 'audience', 'excludeDeviceId',
                'createdByDeviceId', 'pushStatus', 'scheduledFor', 'dedupeKey', 'itemId', 'itemName']
                .map(fieldPath => ({ fieldPath }))
        },
        where: {
            fieldFilter: {
                field: { fieldPath: 'pushStatus' },
                op: 'EQUAL',
                value: { stringValue: 'pending_server' }
            }
        },
        limit: PENDING_LIMIT
    });
}

// Approved device ids from Firestore: status='approved', or the
// owner/admin device (appType='admin'), matching the app's own
// canDeviceReceiveNotification rule.
async function fetchApprovedDeviceIds(env, deps, serial) {
    const docs = await firestoreRunQuery(env, deps, serial, {
        from: [{ collectionId: 'warehouse_devices' }],
        select: { fields: [{ fieldPath: 'status' }, { fieldPath: 'appType' }, { fieldPath: 'name' }] },
        limit: 200
    });
    const approved = new Set();
    for (const doc of docs) {
        if (doc.fields.status === 'approved' || doc.fields.appType === 'admin') {
            approved.add(doc.id);
        }
    }
    return approved;
}

async function patchNotificationStatus(env, deps, serial, notificationId, result, nowMs) {
    const mask = ['pushStatus', 'pushSentAt', 'pushDeliveredCount', 'pushResult']
        .map(field => 'updateMask.fieldPaths=' + encodeURIComponent(field)).join('&');
    const url = firestoreBase(env) + '/users/' + encodeURIComponent(serial)
        + '/warehouse_notifications/' + encodeURIComponent(notificationId)
        + '?' + mask + '&key=' + encodeURIComponent(env.FIREBASE_API_KEY);
    const response = await deps.fetchImpl(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
            fields: {
                pushStatus: { stringValue: result.status },
                pushSentAt: { stringValue: new Date(nowMs).toISOString() },
                pushDeliveredCount: { integerValue: String(result.delivered || 0) },
                pushResult: { stringValue: String(result.reason || '').slice(0, 120) }
            }
        })
    });
    return Boolean(response && response.status >= 200 && response.status < 300);
}

// Sends one payload to devices; removes dead subscriptions (404/410)
// from KV. Returns { delivered, dead, transient } counts.
async function sendToDevices(env, deps, serial, devices, payload, options, nowMs) {
    const outcome = { delivered: 0, dead: 0, transient: 0 };
    const vapid = vapidFromEnv(env);
    for (const device of devices) {
        let status;
        try {
            status = await sendWebPush(device.subscription, payload, vapid, {
                ttlSeconds: options.ttlSeconds,
                urgency: options.urgency,
                topic: options.topic,
                nowMs
            }, deps.fetchImpl);
        } catch (e) {
            outcome.transient++;
            continue;
        }
        if (status >= 200 && status < 300) {
            outcome.delivered++;
        } else if (status === 404 || status === 410) {
            outcome.dead++;
            await removeDevice(env.PUSH_KV, serial, device.deviceId);
        } else {
            outcome.transient++;
        }
    }
    return outcome;
}

async function processNotification(env, deps, serial, notification, devices, approvedIds, nowMs, summary) {
    const fields = notification.fields;
    const dedupe = String(fields.dedupeKey || notification.id);
    const dedupeKvKey = dedupeKey(serial, dedupe);

    const scheduledForMs = timeValueMs(fields.scheduledFor);
    if (scheduledForMs !== null && scheduledForMs > nowMs) {
        summary.scheduled++;
        return;
    }

    // Already sent in an earlier minute but the Firestore PATCH did
    // not land: never resend, just retry marking it.
    const previous = await loadJson(env.PUSH_KV, dedupeKvKey);
    if (previous) {
        summary.deduped++;
        const patched = await patchNotificationStatus(env, deps, serial, notification.id, previous, nowMs)
            .catch(() => false);
        if (!patched) summary.errors++;
        return;
    }

    if (fields.audience && fields.audience !== 'approved_devices') {
        const result = { status: 'failed', delivered: 0, reason: 'unsupported-audience' };
        await env.PUSH_KV.put(dedupeKvKey, JSON.stringify(result), { expirationTtl: DEDUPE_TTL_SECONDS });
        const patched = await patchNotificationStatus(env, deps, serial, notification.id, result, nowMs)
            .catch(() => false);
        if (!patched) summary.errors++;
        summary.failed++;
        return;
    }

    const exclude = new Set(
        [fields.excludeDeviceId, fields.createdByDeviceId].map(v => String(v || '')).filter(Boolean)
    );
    const recipients = devices.filter(device =>
        approvedIds.has(device.deviceId) && !exclude.has(device.deviceId)
    );

    if (!recipients.length) {
        // Nobody to send to (e.g. only the sender is registered).
        // Mark sent with delivered=0 so it does not poll forever.
        const result = { status: 'sent', delivered: 0, reason: 'no-eligible-devices' };
        await env.PUSH_KV.put(dedupeKvKey, JSON.stringify(result), { expirationTtl: DEDUPE_TTL_SECONDS });
        const patched = await patchNotificationStatus(env, deps, serial, notification.id, result, nowMs)
            .catch(() => false);
        if (!patched) summary.errors++;
        summary.sent++;
        return;
    }

    const payload = {
        title: String(fields.title || 'بيان — المخزن').slice(0, 160),
        body: String(fields.body || '').slice(0, 1000),
        kind: 'warehouse',
        type: String(fields.type || 'alert'),
        notificationId: notification.id,
        dedupeKey: dedupe,
        itemId: fields.itemId ? String(fields.itemId) : null,
        url: './'
    };
    const outcome = await sendToDevices(env, deps, serial, recipients, payload, {
        ttlSeconds: 24 * 60 * 60,
        urgency: fields.type === 'alert' ? 'high' : 'normal',
        topic: ('wh-' + dedupe.replace(/[^A-Za-z0-9_-]/g, '-')).slice(0, 32)
    }, nowMs);
    summary.removed += outcome.dead;

    if (outcome.delivered > 0) {
        const result = { status: 'sent', delivered: outcome.delivered, reason: 'delivered' };
        // Dedupe first, then PATCH: if the PATCH fails, the next
        // minute retries the PATCH only, never the push.
        await env.PUSH_KV.put(dedupeKvKey, JSON.stringify(result), { expirationTtl: DEDUPE_TTL_SECONDS });
        const patched = await patchNotificationStatus(env, deps, serial, notification.id, result, nowMs)
            .catch(() => false);
        if (!patched) summary.errors++;
        summary.sent++;
        summary.delivered += outcome.delivered;
        return;
    }

    if (outcome.transient > 0) {
        // Push service hiccup: leave pushStatus pending and retry
        // next minute, unless the notification is already a day old.
        const createdMs = timeValueMs(fields.createdAt);
        const ageBase = Math.max(createdMs || 0, scheduledForMs || 0);
        if (!ageBase || nowMs - ageBase <= TRANSIENT_RETRY_MAX_AGE_MS) {
            summary.errors++;
            return;
        }
    }

    const result = {
        status: 'failed',
        delivered: 0,
        reason: outcome.dead > 0 && outcome.transient === 0
            ? 'all-subscriptions-gone'
            : 'push-service-error'
    };
    await env.PUSH_KV.put(dedupeKvKey, JSON.stringify(result), { expirationTtl: DEDUPE_TTL_SECONDS });
    const patched = await patchNotificationStatus(env, deps, serial, notification.id, result, nowMs)
        .catch(() => false);
    if (!patched) summary.errors++;
    summary.failed++;
}

// ---- Daily summary ---------------------------------------------------

function cairoParts(nowMs) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: CAIRO_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date(nowMs));
    const values = {};
    for (const part of parts) {
        if (part.type !== 'literal') values[part.type] = part.value;
    }
    return {
        date: values.year + '-' + values.month + '-' + values.day,
        time: values.hour + ':' + values.minute
    };
}

async function countRecent(env, deps, serial, collectionId, extraFields, nowMs) {
    // Select only the fields we count: warehouse_items documents can
    // carry photoData, which must never be pulled into the Worker.
    // createdAt may be an ISO string or ms number depending on the
    // writer, so fetch the newest page and count locally.
    const docs = await firestoreRunQuery(env, deps, serial, {
        from: [{ collectionId }],
        select: {
            fields: ['createdAt', ...extraFields].map(fieldPath => ({ fieldPath }))
        },
        orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
        limit: DAILY_COUNT_LIMIT
    });
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    let count = 0;
    for (const doc of docs) {
        const createdMs = timeValueMs(doc.fields.createdAt);
        if (createdMs !== null && createdMs >= cutoff && doc.fields.deleted !== true) count++;
    }
    return { count, capped: docs.length >= DAILY_COUNT_LIMIT };
}

async function processDailySummary(env, deps, serial, nowMs, summary) {
    const setting = await loadJson(env.PUSH_KV, dailySettingKey(serial));
    if (!setting || setting.enabled !== true || !TIME_PATTERN.test(String(setting.time || ''))) return;
    const cairo = cairoParts(nowMs);
    if (cairo.time < setting.time) return;
    const sentKvKey = dailySentKey(serial, cairo.date);
    if (await env.PUSH_KV.get(sentKvKey)) return;

    const [notifications, items, approvedIds, devices] = await Promise.all([
        countRecent(env, deps, serial, 'warehouse_notifications', ['type'], nowMs),
        countRecent(env, deps, serial, 'warehouse_items', ['deleted'], nowMs),
        fetchApprovedDeviceIds(env, deps, serial),
        loadDevices(env.PUSH_KV, serial)
    ]);
    const recipients = devices.filter(device => approvedIds.has(device.deviceId));
    const notifText = (notifications.capped ? 'أكثر من ' : '') + notifications.count;
    const itemText = (items.capped ? 'أكثر من ' : '') + items.count;
    const payload = {
        title: 'بيان — ملخص المخزن اليومي',
        body: 'آخر 24 ساعة: ' + notifText + ' إشعار، و' + itemText + ' منتج جديد في المخزن.',
        kind: 'warehouse_daily',
        type: 'daily_summary',
        notificationId: 'daily_' + cairo.date,
        dedupeKey: 'daily:' + serial + ':' + cairo.date,
        url: './'
    };
    let outcome = { delivered: 0, dead: 0, transient: 0 };
    if (recipients.length) {
        outcome = await sendToDevices(env, deps, serial, recipients, payload, {
            ttlSeconds: 12 * 60 * 60,
            urgency: 'normal',
            topic: 'wh-daily'
        }, nowMs);
        summary.removed += outcome.dead;
    }
    if (recipients.length && outcome.delivered === 0 && outcome.transient > 0) {
        // Retry next minute; do not burn today's dedupe key.
        summary.errors++;
        return;
    }
    await env.PUSH_KV.put(sentKvKey, JSON.stringify({
        date: cairo.date,
        sentAt: nowMs,
        delivered: outcome.delivered,
        notifications: notifications.count,
        newItems: items.count
    }), { expirationTtl: DEDUPE_TTL_SECONDS });
    summary.dailySent++;
    summary.delivered += outcome.delivered;
}

// ---- Cron entry ------------------------------------------------------

// Runs inside the same every-minute cron as Al-Noor, after it. Any
// failure here is contained per serial and never breaks adhan.
export async function runWarehouseScheduled(env, nowMs, depsInput) {
    const deps = { fetchImpl: (depsInput && depsInput.fetchImpl) || ((input, init) => fetch(input, init)) };
    const summary = {
        configured: warehouseConfigured(env),
        serials: 0,
        pending: 0,
        sent: 0,
        delivered: 0,
        failed: 0,
        deduped: 0,
        scheduled: 0,
        dailySent: 0,
        removed: 0,
        errors: 0
    };
    if (!summary.configured) return summary;
    const serials = parseSerials(env);
    summary.serials = serials.length;
    for (const serial of serials) {
        try {
            const pending = await fetchPendingNotifications(env, deps, serial);
            summary.pending += pending.length;
            if (pending.length) {
                const [approvedIds, devices] = await Promise.all([
                    fetchApprovedDeviceIds(env, deps, serial),
                    loadDevices(env.PUSH_KV, serial)
                ]);
                for (const notification of pending) {
                    try {
                        await processNotification(
                            env, deps, serial, notification, devices, approvedIds, nowMs, summary
                        );
                    } catch (e) {
                        console.error('warehouse-notification-failed', serial, notification.id, String(e && e.stack || e));
                        summary.errors++;
                    }
                }
            }
            await processDailySummary(env, deps, serial, nowMs, summary);
        } catch (e) {
            console.error('warehouse-serial-failed', serial, String(e && e.stack || e));
            summary.errors++;
        }
    }
    return summary;
}

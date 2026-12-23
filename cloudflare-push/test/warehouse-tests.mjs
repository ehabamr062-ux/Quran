// Local simulations for Bayan warehouse push (src/warehouse.js).
// No network: Firestore REST and the push service are stubbed, KV is
// a Map. Run: node test/warehouse-tests.mjs
import assert from 'node:assert/strict';
import { base64UrlEncode, base64UrlDecode } from '../src/webpush.js';
import { handleFetch, runScheduled } from '../src/worker.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ORIGIN = 'https://ehabamr062-ux.github.io';
const SERIAL = 'BAYAN-001';
let passed = 0;
function ok(name) { passed++; console.log('PASS', name); }

function concatBytes(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
}
async function hkdfExtract(salt, ikm) {
    const key = await crypto.subtle.importKey('raw', salt, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, ikm));
}
async function hkdfExpand(prk, info, length) {
    const key = await crypto.subtle.importKey('raw', prk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const blocks = [];
    let previous = new Uint8Array(0);
    let produced = 0;
    for (let counter = 1; produced < length; counter++) {
        previous = new Uint8Array(await crypto.subtle.sign(
            'HMAC', key, concatBytes(previous, info, new Uint8Array([counter]))));
        blocks.push(previous);
        produced += previous.length;
    }
    return concatBytes(...blocks).slice(0, length);
}

async function makeUaSubscription(endpoint) {
    const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    return {
        keyPair, publicRaw, auth,
        subscription: {
            endpoint,
            keys: { p256dh: base64UrlEncode(publicRaw), auth: base64UrlEncode(auth) }
        }
    };
}

async function decryptPush(ua, body) {
    const salt = body.slice(0, 16);
    const idLength = body[20];
    const asPublic = body.slice(21, 21 + idLength);
    const ciphertext = body.slice(21 + idLength);
    const asKey = await crypto.subtle.importKey(
        'raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'ECDH', public: asKey }, ua.keyPair.privateKey, 256));
    const prkKey = await hkdfExtract(ua.auth, ecdhSecret);
    const ikm = await hkdfExpand(prkKey, concatBytes(
        encoder.encode('WebPush: info'), new Uint8Array([0]), ua.publicRaw, asPublic), 32);
    const prk = await hkdfExtract(salt, ikm);
    const cek = await hkdfExpand(prk, concatBytes(
        encoder.encode('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
    const nonce = await hkdfExpand(prk, concatBytes(
        encoder.encode('Content-Encoding: nonce'), new Uint8Array([0])), 12);
    const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, ciphertext));
    assert.equal(plaintext[plaintext.length - 1], 0x02, 'last-record delimiter');
    return decoder.decode(plaintext.slice(0, -1));
}

async function makeVapid() {
    const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    return {
        privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
        publicKey: base64UrlEncode(publicRaw)
    };
}

// ---- Fake Firestore REST + push service ------------------------------

function encodeField(value) {
    if (value === null || value === undefined) return { nullValue: null };
    if (typeof value === 'boolean') return { booleanValue: value };
    if (typeof value === 'number') return { integerValue: String(Math.trunc(value)) };
    return { stringValue: String(value) };
}
function decodeField(field) {
    if ('stringValue' in field) return field.stringValue;
    if ('integerValue' in field) return Number(field.integerValue);
    if ('booleanValue' in field) return field.booleanValue;
    return null;
}
function encodeDoc(collection, id, fields) {
    const encoded = {};
    for (const [key, value] of Object.entries(fields)) encoded[key] = encodeField(value);
    return {
        name: 'projects/ehab-accounting/databases/(default)/documents/users/'
            + SERIAL + '/' + collection + '/' + id,
        fields: encoded
    };
}
function createdMs(fields) {
    const value = fields.createdAt;
    return typeof value === 'number' ? value : (Date.parse(value) || 0);
}

async function setup(envOverrides) {
    const store = new Map();
    const kv = {
        get: async key => (store.has(key) ? store.get(key) : null),
        put: async (key, value) => { store.set(key, value); },
        delete: async key => { store.delete(key); }
    };
    const vapid = await makeVapid();
    const env = {
        PUSH_KV: kv,
        VAPID_PRIVATE_JWK: JSON.stringify(vapid.privateJwk),
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_SUBJECT: 'https://ehabamr062-ux.github.io/Quran/',
        FIREBASE_PROJECT_ID: 'ehab-accounting',
        FIREBASE_API_KEY: 'test-public-api-key',
        WAREHOUSE_SERIALS: SERIAL,
        ...(envOverrides || {})
    };
    const firestore = {
        notifications: new Map(),
        devices: new Map(),
        items: new Map(),
        patches: [],
        queries: [],
        patchShouldFail: false
    };
    const pushes = [];
    const pushStatusByEndpoint = new Map();
    const fetchImpl = async (url, init) => {
        const target = String(url);
        if (target.includes('firestore.googleapis.com')) {
            const parsed = new URL(target);
            assert.equal(parsed.searchParams.get('key'), 'test-public-api-key', 'api key from env');
            if (init.method === 'PATCH') {
                const id = decodeURIComponent(parsed.pathname.split('/').pop());
                const body = JSON.parse(init.body);
                const fields = {};
                for (const [key, value] of Object.entries(body.fields)) fields[key] = decodeField(value);
                firestore.patches.push({
                    id,
                    mask: parsed.searchParams.getAll('updateMask.fieldPaths'),
                    fields
                });
                if (firestore.patchShouldFail) {
                    return { ok: false, status: 500, json: async () => ({}) };
                }
                const existing = firestore.notifications.get(id) || {};
                firestore.notifications.set(id, { ...existing, ...fields });
                return { ok: true, status: 200, json: async () => ({}) };
            }
            const query = JSON.parse(init.body).structuredQuery;
            const collection = query.from[0].collectionId;
            firestore.queries.push({ collection, query });
            let docs = [];
            if (collection === 'warehouse_notifications' && query.where) {
                docs = [...firestore.notifications.entries()]
                    .filter(([, fields]) => fields.pushStatus === 'pending_server')
                    .map(([id, fields]) => encodeDoc(collection, id, fields));
            } else if (collection === 'warehouse_notifications') {
                docs = [...firestore.notifications.entries()]
                    .sort((a, b) => createdMs(b[1]) - createdMs(a[1]))
                    .map(([id, fields]) => encodeDoc(collection, id, fields));
            } else if (collection === 'warehouse_devices') {
                docs = [...firestore.devices.entries()]
                    .map(([id, fields]) => encodeDoc(collection, id, fields));
            } else if (collection === 'warehouse_items') {
                docs = [...firestore.items.entries()]
                    .sort((a, b) => createdMs(b[1]) - createdMs(a[1]))
                    .map(([id, fields]) => encodeDoc(collection, id, fields));
            }
            return {
                ok: true, status: 200,
                json: async () => docs.map(document => ({ document }))
            };
        }
        pushes.push({ url: target, headers: init.headers, body: new Uint8Array(init.body) });
        const status = pushStatusByEndpoint.get(target) || 201;
        return { ok: status < 300, status, json: async () => ({}) };
    };
    const post = (path, body, nowMs) => handleFetch(new Request('https://worker.example.test' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify(body)
    }), env, { fetchImpl, nowMs: () => nowMs });
    const uas = new Map();
    async function registerDevice(deviceId, appType, nowMs) {
        const ua = await makeUaSubscription('https://push.example.test/send/' + deviceId);
        uas.set(deviceId, ua);
        const response = await post('/warehouse/register', {
            serial: SERIAL, deviceId, appType, subscription: ua.subscription
        }, nowMs);
        assert.equal(response.status, 200, 'register ' + deviceId);
        return ua;
    }
    return { store, kv, env, firestore, pushes, pushStatusByEndpoint, fetchImpl, post, uas, registerDevice };
}

function pendingNotification(nowMs, overrides) {
    return {
        title: 'منتج جديد في المخزن: قميص',
        body: 'اتضاف صنف جديد في المخزن: قميص',
        type: 'new_product',
        createdAt: new Date(nowMs - 60000).toISOString(),
        audience: 'approved_devices',
        excludeDeviceId: 'sender-device-0001',
        createdByDeviceId: 'sender-device-0001',
        pushStatus: 'pending_server',
        scheduledFor: null,
        dedupeKey: 'new_product:wh_item_1',
        ...(overrides || {})
    };
}

const NOW = Date.UTC(2026, 11, 23, 10, 0); // 12:00 Cairo

// 1) Register + send to approved devices except the sender.
{
    const s = await setup();
    await s.registerDevice('sender-device-0001', 'admin', NOW);
    await s.registerDevice('phone-device-00002', 'mobile', NOW);
    await s.registerDevice('tablet-device-0003', 'desktop', NOW);
    await s.registerDevice('pending-device-004', 'mobile', NOW);
    assert.ok(s.store.has('wh:dev:' + SERIAL + ':phone-device-00002'));
    assert.deepEqual(
        JSON.parse(s.store.get('wh:index:' + SERIAL)).sort(),
        ['pending-device-004', 'phone-device-00002', 'sender-device-0001', 'tablet-device-0003']);
    assert.equal(s.store.has('index:devices'), false, 'Al-Noor index untouched');
    ok('warehouse register: separate wh: keys, Al-Noor index untouched');

    const badSub = await s.post('/warehouse/register', {
        serial: SERIAL, deviceId: 'another-device-005', appType: 'mobile',
        subscription: { endpoint: 'http://push.example.test/x', keys: { p256dh: 'AA', auth: 'AA' } }
    }, NOW);
    assert.equal(badSub.status, 400);
    const badSerial = await s.post('/warehouse/register', {
        serial: 'OTHER-999', deviceId: 'another-device-005', appType: 'mobile',
        subscription: s.uas.get('phone-device-00002').subscription
    }, NOW);
    assert.equal(badSerial.status, 403);
    ok('warehouse register: bad subscription 400, unconfigured serial 403');

    s.firestore.devices.set('sender-device-0001', { status: 'approved', appType: 'admin', name: 'المالك' });
    s.firestore.devices.set('phone-device-00002', { status: 'approved', appType: 'mobile', name: 'موبايل' });
    s.firestore.devices.set('tablet-device-0003', { status: 'approved', appType: 'desktop', name: 'كمبيوتر' });
    s.firestore.devices.set('pending-device-004', { status: 'pending', appType: 'mobile', name: 'جديد' });
    s.firestore.notifications.set('wh_notif_1', pendingNotification(NOW));

    const summary = await runScheduled(s.env, NOW, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.configured, true);
    assert.equal(summary.warehouse.sent, 1);
    assert.equal(summary.warehouse.delivered, 2);
    assert.deepEqual(
        s.pushes.map(p => p.url).sort(),
        ['https://push.example.test/send/phone-device-00002',
            'https://push.example.test/send/tablet-device-0003'],
        'sender excluded, pending device excluded');
    assert.equal(s.firestore.notifications.get('wh_notif_1').pushStatus, 'sent');
    assert.equal(s.firestore.notifications.get('wh_notif_1').pushDeliveredCount, 2);
    assert.ok(s.firestore.patches[0].mask.includes('pushStatus'), 'PATCH uses updateMask');
    ok('cron: sends to approved devices except sender, PATCHes pushStatus=sent');

    const payload = JSON.parse(await decryptPush(s.uas.get('phone-device-00002'), s.pushes[0].body));
    assert.equal(payload.kind, 'warehouse');
    assert.equal(payload.type, 'new_product');
    assert.match(payload.title, /منتج جديد/);
    ok('warehouse push payload decrypts to title/body/kind');

    const again = await runScheduled(s.env, NOW + 60000, { fetchImpl: s.fetchImpl });
    assert.equal(again.warehouse.sent, 0);
    assert.equal(s.pushes.length, 2, 'no resend after sent');
    ok('cron: sent notification is not resent next minute');

    const unregistered = await s.post('/warehouse/unregister',
        { serial: SERIAL, deviceId: 'pending-device-004' }, NOW);
    assert.equal(unregistered.status, 200);
    assert.equal(s.store.has('wh:dev:' + SERIAL + ':pending-device-004'), false);
    assert.ok(!JSON.parse(s.store.get('wh:index:' + SERIAL)).includes('pending-device-004'));
    ok('warehouse unregister removes device and index entry');
}

// 2) Dedupe: PATCH fails after sending; next minutes retry the PATCH
// only, never the push.
{
    const s = await setup();
    await s.registerDevice('sender-device-0001', 'admin', NOW);
    await s.registerDevice('phone-device-00002', 'mobile', NOW);
    s.firestore.devices.set('sender-device-0001', { status: 'approved', appType: 'admin', name: 'المالك' });
    s.firestore.devices.set('phone-device-00002', { status: 'approved', appType: 'mobile', name: 'موبايل' });
    s.firestore.notifications.set('wh_notif_2', pendingNotification(NOW));
    s.firestore.patchShouldFail = true;

    let summary = await runScheduled(s.env, NOW, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.delivered, 1);
    assert.equal(s.pushes.length, 1);
    assert.equal(s.firestore.notifications.get('wh_notif_2').pushStatus, 'pending_server');

    summary = await runScheduled(s.env, NOW + 60000, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.deduped, 1);
    assert.equal(s.pushes.length, 1, 'dedupe blocks a second push');
    assert.equal(s.firestore.patches.length, 2, 'PATCH retried instead');

    s.firestore.patchShouldFail = false;
    summary = await runScheduled(s.env, NOW + 120000, { fetchImpl: s.fetchImpl });
    assert.equal(s.pushes.length, 1);
    assert.equal(s.firestore.notifications.get('wh_notif_2').pushStatus, 'sent');
    ok('dedupe: failed PATCH retries marking only, push sent exactly once');
}

// 3) Dead subscription (410) is removed; the other device still gets it.
{
    const s = await setup();
    await s.registerDevice('sender-device-0001', 'admin', NOW);
    await s.registerDevice('phone-device-00002', 'mobile', NOW);
    await s.registerDevice('tablet-device-0003', 'desktop', NOW);
    s.firestore.devices.set('sender-device-0001', { status: 'approved', appType: 'admin', name: 'المالك' });
    s.firestore.devices.set('phone-device-00002', { status: 'approved', appType: 'mobile', name: 'موبايل' });
    s.firestore.devices.set('tablet-device-0003', { status: 'approved', appType: 'desktop', name: 'كمبيوتر' });
    s.firestore.notifications.set('wh_notif_3', pendingNotification(NOW));
    s.pushStatusByEndpoint.set('https://push.example.test/send/phone-device-00002', 410);

    const summary = await runScheduled(s.env, NOW, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.delivered, 1);
    assert.equal(summary.warehouse.removed, 1);
    assert.equal(s.store.has('wh:dev:' + SERIAL + ':phone-device-00002'), false);
    assert.ok(!JSON.parse(s.store.get('wh:index:' + SERIAL)).includes('phone-device-00002'));
    assert.equal(s.firestore.notifications.get('wh_notif_3').pushStatus, 'sent');
    ok('cron: 410 subscription deleted from KV, other device delivered');
}

// 4) scheduledFor in the future is not sent until it is due.
// (createdAt as ms number here, scheduledFor as ms number.)
{
    const s = await setup();
    await s.registerDevice('sender-device-0001', 'admin', NOW);
    await s.registerDevice('phone-device-00002', 'mobile', NOW);
    s.firestore.devices.set('sender-device-0001', { status: 'approved', appType: 'admin', name: 'المالك' });
    s.firestore.devices.set('phone-device-00002', { status: 'approved', appType: 'mobile', name: 'موبايل' });
    s.firestore.notifications.set('wh_notif_4', pendingNotification(NOW, {
        createdAt: NOW - 60000,
        scheduledFor: NOW + 60 * 60000
    }));

    let summary = await runScheduled(s.env, NOW, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.scheduled, 1);
    assert.equal(s.pushes.length, 0);
    assert.equal(s.firestore.patches.length, 0);
    assert.equal(s.firestore.notifications.get('wh_notif_4').pushStatus, 'pending_server');
    ok('cron: future scheduledFor stays pending, nothing sent');

    summary = await runScheduled(s.env, NOW + 61 * 60000, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.sent, 1);
    assert.equal(s.pushes.length, 1);
    assert.equal(s.firestore.notifications.get('wh_notif_4').pushStatus, 'sent');
    ok('cron: scheduled notification sends once its time arrives');
}

// 5) Daily summary: off by default, then once a day at the Cairo time.
{
    const s = await setup();
    const day1NineCairo = Date.UTC(2026, 11, 23, 7, 0); // 09:00 Africa/Cairo
    await s.registerDevice('sender-device-0001', 'admin', day1NineCairo);
    await s.registerDevice('phone-device-00002', 'mobile', day1NineCairo);
    s.firestore.devices.set('sender-device-0001', { status: 'approved', appType: 'admin', name: 'المالك' });
    s.firestore.devices.set('phone-device-00002', { status: 'approved', appType: 'mobile', name: 'موبايل' });
    const iso = ms => new Date(ms).toISOString();
    s.firestore.notifications.set('n_recent_1', pendingNotification(day1NineCairo, {
        createdAt: iso(day1NineCairo - 3600000), pushStatus: 'sent', dedupeKey: 'a'
    }));
    s.firestore.notifications.set('n_recent_2', pendingNotification(day1NineCairo, {
        createdAt: iso(day1NineCairo - 2 * 3600000), pushStatus: 'sent', dedupeKey: 'b'
    }));
    s.firestore.notifications.set('n_old', pendingNotification(day1NineCairo, {
        createdAt: iso(day1NineCairo - 48 * 3600000), pushStatus: 'sent', dedupeKey: 'c'
    }));
    s.firestore.items.set('item_1', { createdAt: iso(day1NineCairo - 3600000), deleted: false });
    s.firestore.items.set('item_2', { createdAt: day1NineCairo - 2 * 3600000, deleted: false });
    s.firestore.items.set('item_3', { createdAt: iso(day1NineCairo - 3 * 3600000), deleted: false });
    s.firestore.items.set('item_deleted', { createdAt: iso(day1NineCairo - 3600000), deleted: true });
    s.firestore.items.set('item_old', { createdAt: iso(day1NineCairo - 72 * 3600000), deleted: false });

    let summary = await runScheduled(s.env, day1NineCairo, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.dailySent, 0);
    assert.equal(s.pushes.length, 0);
    ok('daily summary: off by default until Amr enables it');

    const badTime = await s.post('/warehouse/daily-setting',
        { serial: SERIAL, enabled: true, time: '25:00' }, day1NineCairo);
    assert.equal(badTime.status, 400);
    const setting = await s.post('/warehouse/daily-setting',
        { serial: SERIAL, enabled: true, time: '09:00' }, day1NineCairo);
    assert.equal(setting.status, 200);
    assert.equal((await setting.json()).setting.timezone, 'Africa/Cairo');
    ok('daily-setting: invalid time rejected, 09:00 Africa/Cairo saved');

    summary = await runScheduled(s.env, day1NineCairo - 60000, { fetchImpl: s.fetchImpl });
    assert.equal(s.pushes.length, 0, 'not before 09:00 Cairo');
    summary = await runScheduled(s.env, day1NineCairo, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.dailySent, 1);
    assert.equal(s.pushes.length, 2, 'both approved devices get the summary');
    const phonePush = s.pushes.find(p => p.url.endsWith('phone-device-00002'));
    const payload = JSON.parse(await decryptPush(s.uas.get('phone-device-00002'), phonePush.body));
    assert.equal(payload.kind, 'warehouse_daily');
    assert.match(payload.body, /2 إشعار/);
    assert.match(payload.body, /3 منتج جديد/);
    assert.ok(s.store.has('wh:daily-sent:' + SERIAL + ':2026-12-23'));
    ok('daily summary: sent at Cairo time with last-24h counts');

    summary = await runScheduled(s.env, day1NineCairo + 60000, { fetchImpl: s.fetchImpl });
    summary = await runScheduled(s.env, day1NineCairo + 6 * 3600000, { fetchImpl: s.fetchImpl });
    assert.equal(s.pushes.length, 2, 'once per day only');
    ok('daily summary: dedupe by Cairo date, no second send same day');

    summary = await runScheduled(s.env, day1NineCairo + 24 * 3600000, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.dailySent, 1);
    assert.equal(s.pushes.length, 4, 'sends again next day');
    ok('daily summary: sends again the next day');
}

// 6) Unconfigured warehouse vars: polling is a no-op, registration
// still works, Al-Noor summary shape is intact.
{
    const s = await setup({ FIREBASE_API_KEY: '', WAREHOUSE_SERIALS: '' });
    await s.registerDevice('phone-device-00002', 'mobile', NOW);
    const summary = await runScheduled(s.env, NOW, { fetchImpl: s.fetchImpl });
    assert.equal(summary.warehouse.configured, false);
    assert.equal(s.firestore.queries.length, 0, 'no Firestore polling while unconfigured');
    assert.equal(s.pushes.length, 0);
    const health = await handleFetch(
        new Request('https://worker.example.test/health'), s.env, { fetchImpl: s.fetchImpl });
    assert.equal((await health.json()).warehouseConfigured, false);
    ok('unconfigured vars: warehouse polling off, register + health still work');
}

console.log('\nALL ' + passed + ' WAREHOUSE CHECKS PASSED');

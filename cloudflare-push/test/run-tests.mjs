// Local simulations for the Al-Noor prayer push Worker. No network:
// prayer-time APIs and the push service are stubbed, KV is a Map.
// Run: node test/run-tests.mjs
import assert from 'node:assert/strict';
import { base64UrlEncode, base64UrlDecode, encryptPushPayload, vapidAuthorization } from '../src/webpush.js';
import { buildAlarms, generateSchedule, validateSettings, zonedWallTimeToMs } from '../src/prayer-schedule.js';
import { handleFetch, runScheduled } from '../src/worker.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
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

// A fake browser subscription: UA ECDH key pair + auth secret.
async function makeUaSubscription(endpoint) {
    const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    return {
        keyPair,
        publicRaw,
        auth,
        subscription: {
            endpoint,
            keys: { p256dh: base64UrlEncode(publicRaw), auth: base64UrlEncode(auth) }
        }
    };
}

// Browser-side RFC 8291 decryption, to prove the Worker payload opens.
async function decryptPush(ua, body) {
    const salt = body.slice(0, 16);
    const recordSize = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
    assert.equal(recordSize, 4096);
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
        keyPair,
        privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
        publicKey: base64UrlEncode(publicRaw),
        subject: 'https://ehabamr062-ux.github.io/Quran/'
    };
}

// 1) Encryption round-trip + VAPID JWT signature.
{
    const ua = await makeUaSubscription('https://push.example.test/send/abc');
    const payload = JSON.stringify({ title: 'تطبيق النور — أذان الظهر', kind: 'prayer' });
    const body = await encryptPushPayload(ua.subscription, payload);
    assert.equal(await decryptPush(ua, body), payload);
    ok('RFC 8291 aes128gcm encrypt/decrypt round-trip');

    const vapid = await makeVapid();
    const header = await vapidAuthorization(
        ua.subscription.endpoint, vapid.privateJwk, vapid.publicKey, vapid.subject, Date.UTC(2026, 11, 21));
    const jwt = header.match(/^vapid t=([^,]+), k=(.+)$/);
    assert.ok(jwt, 'vapid header shape');
    assert.equal(jwt[2], vapid.publicKey);
    const [h, claims, signature] = jwt[1].split('.');
    assert.equal(JSON.parse(decoder.decode(base64UrlDecode(h))).alg, 'ES256');
    const claimsJson = JSON.parse(decoder.decode(base64UrlDecode(claims)));
    assert.equal(claimsJson.aud, 'https://push.example.test');
    assert.ok(claimsJson.exp > Date.UTC(2026, 11, 21) / 1000);
    const verified = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' }, vapid.keyPair.publicKey,
        base64UrlDecode(signature), encoder.encode(h + '.' + claims));
    assert.equal(verified, true);
    ok('VAPID ES256 JWT verifies with the public key');
}

// 2) Cairo prayer-time conversion + alarm building (known fixed day).
{
    // 21 Dec 2026, Cairo is UTC+2: Fajr 05:12 local = 03:12 UTC.
    const fireAt = zonedWallTimeToMs({ year: 2026, month: 12, day: 21 }, '05:12', 'Africa/Cairo');
    assert.equal(fireAt, Date.UTC(2026, 11, 21, 3, 12));
    ok('Africa/Cairo wall time converts to the exact UTC instant');

    const settings = validateSettings({
        location: { lat: 30.0444, lng: 31.2357 },
        method: 5, school: 0, timezone: 'Africa/Cairo',
        preNotify: true, soundEnabled: true,
        alertSettings: { Isha: { enabled: false, preMinutes: 15 } }
    });
    const day = {
        dateKey: '2026-12-21',
        parts: { year: 2026, month: 12, day: 21 },
        timezone: 'Africa/Cairo',
        timings: { Fajr: '05:12', Dhuhr: '11:45', Asr: '14:30', Maghrib: '16:55', Isha: '18:20' }
    };
    const nowMs = Date.UTC(2026, 11, 20, 22, 0); // 00:00 Cairo
    const alarms = buildAlarms([day], settings, nowMs, []);
    assert.equal(alarms.length, 8, '4 enabled prayers x (pre + prayer)');
    assert.equal(alarms[0].id, 'pre_2026-12-21_Fajr_15');
    assert.equal(alarms[0].fireAt, Date.UTC(2026, 11, 21, 2, 57));
    assert.equal(alarms[1].id, '2026-12-21_Fajr');
    assert.ok(!alarms.some(a => a.prayerKey === 'Isha'), 'disabled prayer excluded');
    const noPre = buildAlarms([day], { ...settings, preNotify: false }, nowMs, []);
    assert.equal(noPre.length, 4);
    ok('buildAlarms: pre-notify, per-prayer disable, exact fire times');

    const stubFetch = async url => {
        if (String(url).includes('api.aladhan.com')) {
            return {
                ok: true,
                json: async () => ({ data: { timings: day.timings, meta: { timezone: 'Africa/Cairo' } } })
            };
        }
        return { ok: false, status: 500, json: async () => ({}) };
    };
    const schedule = await generateSchedule(settings, nowMs, [], stubFetch);
    assert.ok(schedule.alarms.length >= 8);
    assert.equal(schedule.nextFireAt, Date.UTC(2026, 11, 21, 2, 57));
    ok('generateSchedule with stubbed Aladhan (Egypt authority down) falls back cleanly');
}

// 3) Full cron simulation: register, pre + prayer send once, dedup, 410 cleanup.
{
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
        VAPID_SUBJECT: vapid.subject
    };
    const ua = await makeUaSubscription('https://push.example.test/send/device1');
    const timings = { Fajr: '05:12', Dhuhr: '11:45', Asr: '14:30', Maghrib: '16:55', Isha: '18:20' };
    const pushes = [];
    let pushStatus = 201;
    const fetchImpl = async (url, init) => {
        const target = String(url);
        if (target.includes('api.aladhan.com')) {
            return { ok: true, json: async () => ({ data: { timings, meta: { timezone: 'Africa/Cairo' } } }) };
        }
        if (target.includes('mihrab-api')) return { ok: false, status: 500, json: async () => ({}) };
        pushes.push({ url: target, headers: init.headers, body: new Uint8Array(init.body) });
        return { ok: pushStatus < 300, status: pushStatus, json: async () => ({}) };
    };
    const cairo = (hour, minute) => Date.UTC(2026, 11, 21, hour - 2, minute);
    const deviceId = 'test-device-0123456789abcdef';
    const registerBody = {
        deviceId,
        subscription: ua.subscription,
        settings: {
            location: { lat: 30.0444, lng: 31.2357 },
            method: 5, school: 0, timezone: 'Africa/Cairo',
            preNotify: true, soundEnabled: true, alertSettings: {}
        }
    };
    const post = (path, body, origin) => new Request('https://worker.example.test' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify(body)
    });

    const badOrigin = await handleFetch(
        post('/register', registerBody, 'https://evil.example.test'), env,
        { fetchImpl, nowMs: () => cairo(11, 0) });
    assert.equal(badOrigin.status, 403);
    ok('CORS: foreign origin rejected');

    const badSub = await handleFetch(post('/register', {
        ...registerBody, subscription: { endpoint: 'http://push.example.test/x', keys: ua.subscription.keys }
    }, 'https://ehabamr062-ux.github.io'), env, { fetchImpl, nowMs: () => cairo(11, 0) });
    assert.equal(badSub.status, 400);
    ok('register: non-https endpoint rejected');

    const registered = await handleFetch(
        post('/register', registerBody, 'https://ehabamr062-ux.github.io'), env,
        { fetchImpl, nowMs: () => cairo(11, 0) });
    assert.equal(registered.status, 200);
    const registeredJson = await registered.json();
    assert.equal(registeredJson.nextFireAt, cairo(11, 30), 'next is Dhuhr pre-notify');
    ok('register: stored in KV with next fire time');

    let summary = await runScheduled(env, cairo(11, 29), { fetchImpl });
    assert.equal(summary.sent, 0);
    summary = await runScheduled(env, cairo(11, 30), { fetchImpl });
    assert.equal(summary.sent, 1, 'pre-notify sent at 11:30');
    summary = await runScheduled(env, cairo(11, 45), { fetchImpl });
    assert.equal(summary.sent, 1, 'prayer sent at 11:45');
    assert.equal(pushes.length, 2);
    const prayerPayload = JSON.parse(await decryptPush(ua, pushes[1].body));
    assert.equal(prayerPayload.kind, 'prayer');
    assert.equal(prayerPayload.prayerKey, 'Dhuhr');
    assert.match(prayerPayload.url, /autoplay_adhan=true/);
    assert.equal(pushes[1].headers.Urgency, 'high');
    assert.match(pushes[1].headers.Authorization, /^vapid t=/);
    ok('cron: pre + prayer pushes decrypt to the right payload');

    summary = await runScheduled(env, cairo(11, 45), { fetchImpl });
    assert.equal(summary.sent, 0, 'same minute again sends nothing');
    summary = await runScheduled(env, cairo(11, 46), { fetchImpl });
    assert.equal(summary.sent, 0);
    assert.equal(pushes.length, 2);
    ok('cron: dedup sends each alarm exactly once');

    const test = await handleFetch(
        post('/test', { deviceId }, 'https://ehabamr062-ux.github.io'), env,
        { fetchImpl, nowMs: () => cairo(12, 0) });
    assert.equal(test.status, 200);
    assert.equal(JSON.parse(await decryptPush(ua, pushes[2].body)).kind, 'test');
    const testAgain = await handleFetch(
        post('/test', { deviceId }, 'https://ehabamr062-ux.github.io'), env,
        { fetchImpl, nowMs: () => cairo(12, 0) + 5000 });
    assert.equal(testAgain.status, 429);
    ok('/test sends once and rate-limits repeats');

    pushStatus = 410;
    summary = await runScheduled(env, cairo(14, 15), { fetchImpl });
    assert.equal(summary.removed, 1, 'gone subscription removed');
    assert.equal(store.has('dev:' + deviceId), false);
    assert.deepEqual(JSON.parse(store.get('index:devices')), []);
    ok('cron: 410 deletes the device and its index entry');
}

console.log('\nALL ' + passed + ' CHECKS PASSED');

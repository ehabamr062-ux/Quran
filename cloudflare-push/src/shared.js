// Helpers shared by the Al-Noor prayer routes (worker.js) and the
// Bayan warehouse routes (warehouse.js). One Worker, one KV namespace,
// one VAPID key pair; the two features keep separate KV key prefixes
// (dev:/index:devices for Al-Noor, wh:* for the warehouse) so neither
// can clobber the other.

import { base64UrlDecode } from './webpush.js';

export const ALLOWED_ORIGIN = 'https://ehabamr062-ux.github.io';
export const MAX_BODY_BYTES = 8192;

export function jsonResponse(status, data, origin) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (origin === ALLOWED_ORIGIN) {
        headers['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
        headers['Vary'] = 'Origin';
    }
    return new Response(JSON.stringify(data), { status, headers });
}

export async function readJsonBody(request) {
    const declared = Number(request.headers.get('Content-Length') || 0);
    if (declared > MAX_BODY_BYTES) throw new Error('body-too-large');
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) throw new Error('body-too-large');
    return JSON.parse(text || '{}');
}

// VAPID_PRIVATE_JWK is a Worker secret; VAPID_PUBLIC_KEY /
// VAPID_SUBJECT are plain vars. The same key pair serves Al-Noor and
// warehouse subscriptions, so both clients subscribe with the same
// public key.
export function vapidFromEnv(env) {
    const privateJwk = typeof env.VAPID_PRIVATE_JWK === 'string'
        ? JSON.parse(env.VAPID_PRIVATE_JWK)
        : env.VAPID_PRIVATE_JWK;
    if (!privateJwk || !env.VAPID_PUBLIC_KEY) throw new Error('vapid-not-configured');
    return {
        privateJwk,
        publicKey: env.VAPID_PUBLIC_KEY,
        subject: env.VAPID_SUBJECT || 'https://ehabamr062-ux.github.io/Quran/'
    };
}

// Validates a browser PushSubscription JSON ({ endpoint, keys }) and
// returns the minimal stored shape. Rejects non-https / local / IP
// endpoints so the Worker can never be aimed at internal addresses.
export function validateSubscription(input) {
    const sub = input || {};
    const endpoint = String(sub.endpoint || '');
    if (endpoint.length > 1024) throw new Error('invalid-endpoint');
    let url;
    try { url = new URL(endpoint); } catch (e) { throw new Error('invalid-endpoint'); }
    if (url.protocol !== 'https:'
        || url.hostname === 'localhost'
        || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)
        || url.hostname.endsWith('.local')) {
        throw new Error('invalid-endpoint');
    }
    const keys = sub.keys || {};
    const p256dh = String(keys.p256dh || '');
    const auth = String(keys.auth || '');
    let p256dhBytes;
    let authBytes;
    try {
        p256dhBytes = base64UrlDecode(p256dh);
        authBytes = base64UrlDecode(auth);
    } catch (e) {
        throw new Error('invalid-subscription-keys');
    }
    if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04 || authBytes.length < 16 || authBytes.length > 64) {
        throw new Error('invalid-subscription-keys');
    }
    return { endpoint, keys: { p256dh, auth } };
}

// Standard Web Push sending with no external libraries:
// - VAPID (RFC 8292): ES256 JWT signed with our own P-256 key pair.
// - Payload encryption (RFC 8291 + RFC 8188 aes128gcm) via WebCrypto.
// Runs in Cloudflare Workers and in Node >= 19 (global crypto.subtle).

const encoder = new TextEncoder();

export function base64UrlEncode(bytes) {
    let binary = '';
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(text) {
    const normalized = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function concatBytes(...parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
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
            'HMAC', key, concatBytes(previous, info, new Uint8Array([counter]))
        ));
        blocks.push(previous);
        produced += previous.length;
    }
    return concatBytes(...blocks).slice(0, length);
}

// Encrypts one push payload for a subscription ({ endpoint, keys }).
// Returns the aes128gcm body bytes to POST to the push endpoint.
export async function encryptPushPayload(subscription, payloadText) {
    const uaPublic = base64UrlDecode(subscription.keys.p256dh);
    const authSecret = base64UrlDecode(subscription.keys.auth);
    if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('invalid-p256dh');
    if (authSecret.length < 16) throw new Error('invalid-auth-secret');

    const ephemeral = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']
    );
    const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
    const uaKey = await crypto.subtle.importKey(
        'raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []
    );
    const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'ECDH', public: uaKey }, ephemeral.privateKey, 256
    ));

    // RFC 8291 section 3.3: combine the ECDH secret with the auth secret.
    const prkKey = await hkdfExtract(authSecret, ecdhSecret);
    const keyInfo = concatBytes(
        encoder.encode('WebPush: info'), new Uint8Array([0]), uaPublic, asPublic
    );
    const ikm = await hkdfExpand(prkKey, keyInfo, 32);

    // RFC 8188 aes128gcm content coding, single record.
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const prk = await hkdfExtract(salt, ikm);
    const cek = await hkdfExpand(
        prk, concatBytes(encoder.encode('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16
    );
    const nonce = await hkdfExpand(
        prk, concatBytes(encoder.encode('Content-Encoding: nonce'), new Uint8Array([0])), 12
    );
    const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
    // 0x02 is the last-record padding delimiter; no extra padding needed.
    const plaintext = concatBytes(encoder.encode(payloadText), new Uint8Array([0x02]));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, plaintext
    ));

    const recordSize = new Uint8Array(4);
    new DataView(recordSize.buffer).setUint32(0, 4096, false);
    return concatBytes(salt, recordSize, new Uint8Array([asPublic.length]), asPublic, ciphertext);
}

// Builds the VAPID Authorization header value for one push endpoint.
// privateJwk is the secret EC JWK ({ kty, crv, x, y, d }); publicKey is
// the base64url uncompressed point the browser subscribed with.
export async function vapidAuthorization(endpoint, privateJwk, publicKey, subject, nowMs) {
    const audience = new URL(endpoint).origin;
    const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = base64UrlEncode(encoder.encode(JSON.stringify({
        aud: audience,
        exp: Math.floor((nowMs || Date.now()) / 1000) + 12 * 60 * 60,
        sub: subject
    })));
    const signingInput = header + '.' + claims;
    const key = await crypto.subtle.importKey(
        'jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
    );
    const signature = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(signingInput)
    ));
    return 'vapid t=' + signingInput + '.' + base64UrlEncode(signature) + ', k=' + publicKey;
}

// Sends one encrypted push. Returns the push service HTTP status;
// 404/410 mean the subscription is gone and should be deleted.
export async function sendWebPush(subscription, payload, vapid, options, fetchImpl) {
    const opts = options || {};
    const doFetch = fetchImpl || ((input, init) => fetch(input, init));
    const body = await encryptPushPayload(subscription, JSON.stringify(payload));
    const authorization = await vapidAuthorization(
        subscription.endpoint, vapid.privateJwk, vapid.publicKey, vapid.subject, opts.nowMs
    );
    const response = await doFetch(subscription.endpoint, {
        method: 'POST',
        headers: {
            Authorization: authorization,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: String(opts.ttlSeconds || 3600),
            Urgency: opts.urgency || 'high',
            ...(opts.topic ? { Topic: opts.topic } : {})
        },
        body
    });
    return response.status;
}

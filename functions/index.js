'use strict';

const crypto = require('crypto');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const logger = require('firebase-functions/logger');
const { generateSchedule, validateSettings } = require('./prayer-schedule');

initializeApp();

const REGION = 'us-central1';
const COLLECTION = 'prayerPushDevices';
const APP_URL = 'https://ehabamr062-ux.github.io/Quran/';
const db = getFirestore();
const messaging = getMessaging();

function requireAuth(request) {
    if (!request.auth || !request.auth.uid) {
        throw new HttpsError('unauthenticated', 'Authentication is required.');
    }
    return request.auth.uid;
}

function settingsHash(settings, token) {
    return crypto.createHash('sha256')
        .update(JSON.stringify({ settings, token }))
        .digest('hex');
}

function deviceRef(uid) {
    return db.collection(COLLECTION).doc(uid);
}

async function saveGeneratedSchedule(ref, existing, settings, token, nowMs) {
    const sentAlarmIds = Array.isArray(existing.sentAlarmIds) ? existing.sentAlarmIds : [];
    const generated = await generateSchedule(settings, nowMs, sentAlarmIds);
    const update = {
        enabled: true,
        token,
        settings: generated.settings,
        settingsHash: settingsHash(generated.settings, token),
        alarms: generated.alarms,
        nextFireAt: generated.nextFireAt,
        scheduleUntil: generated.scheduleUntil,
        scheduleSources: generated.sources,
        sentAlarmIds: sentAlarmIds.slice(-100),
        lastRegisterAt: nowMs,
        updatedAt: FieldValue.serverTimestamp()
    };
    await ref.set(update, { merge: true });
    return update;
}

exports.registerPrayerPushDevice = onCall(
    { region: REGION, maxInstances: 20 },
    async request => {
        const uid = requireAuth(request);
        const token = String((request.data && request.data.token) || '').trim();
        if (token.length < 20 || token.length > 4096) {
            throw new HttpsError('invalid-argument', 'A valid FCM token is required.');
        }
        let settings;
        try {
            settings = validateSettings(request.data || {});
        } catch (error) {
            throw new HttpsError('invalid-argument', 'Invalid prayer notification settings.');
        }

        const ref = deviceRef(uid);
        const snapshot = await ref.get();
        const existing = snapshot.exists ? snapshot.data() : {};
        const nowMs = Date.now();
        const hash = settingsHash(settings, token);
        if (existing.enabled === true
            && existing.settingsHash === hash
            && Number(existing.scheduleUntil || 0) > nowMs + 48 * 60 * 60 * 1000
            && nowMs - Number(existing.lastRegisterAt || 0) < 6 * 60 * 60 * 1000) {
            return {
                registered: true,
                nextFireAt: existing.nextFireAt || null,
                scheduleUntil: existing.scheduleUntil || null,
                unchanged: true
            };
        }

        try {
            const saved = await saveGeneratedSchedule(ref, existing, settings, token, nowMs);
            return {
                registered: true,
                nextFireAt: saved.nextFireAt,
                scheduleUntil: saved.scheduleUntil,
                unchanged: false
            };
        } catch (error) {
            logger.error('Prayer push registration failed', { uid, error: String(error) });
            throw new HttpsError('unavailable', 'Prayer times could not be scheduled right now.');
        }
    }
);

exports.disablePrayerPushDevice = onCall(
    { region: REGION, maxInstances: 20 },
    async request => {
        const uid = requireAuth(request);
        await deviceRef(uid).set({
            enabled: false,
            token: FieldValue.delete(),
            alarms: [],
            nextFireAt: null,
            scheduleUntil: null,
            updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        return { disabled: true };
    }
);

function messageForAlarm(alarm) {
    const isPrayer = alarm.kind === 'prayer';
    const link = isPrayer
        ? APP_URL + '?autoplay_adhan=true&prayer=' + encodeURIComponent(alarm.prayerKey || '') + '#home'
        : APP_URL + '#home';
    return {
        data: {
            alarmId: String(alarm.id || ''),
            kind: String(alarm.kind || 'prayer'),
            prayerKey: String(alarm.prayerKey || ''),
            title: String(alarm.title || 'تطبيق النور'),
            body: String(alarm.body || ''),
            soundEnabled: alarm.soundEnabled === false ? 'false' : 'true',
            url: isPrayer
                ? './?autoplay_adhan=true&prayer=' + encodeURIComponent(alarm.prayerKey || '') + '#home'
                : './#home'
        },
        webpush: {
            headers: {
                Urgency: 'high',
                TTL: '600'
            },
            fcmOptions: { link }
        }
    };
}

async function sendToDevice(device, alarm) {
    return messaging.send({
        token: device.token,
        ...messageForAlarm(alarm)
    });
}

function isInvalidTokenError(error) {
    const code = String(error && error.code || '');
    return code.includes('registration-token-not-registered')
        || code.includes('invalid-registration-token')
        || code.includes('invalid-argument');
}

exports.sendTestPrayerPush = onCall(
    { region: REGION, maxInstances: 10 },
    async request => {
        const uid = requireAuth(request);
        const ref = deviceRef(uid);
        const snapshot = await ref.get();
        const device = snapshot.exists ? snapshot.data() : null;
        if (!device || device.enabled !== true || !device.token) {
            throw new HttpsError('failed-precondition', 'Prayer push is not enabled for this device.');
        }
        const nowMs = Date.now();
        if (nowMs - Number(device.lastTestAt || 0) < 60 * 1000) {
            throw new HttpsError('resource-exhausted', 'Wait a minute before sending another test.');
        }
        await ref.set({ lastTestAt: nowMs }, { merge: true });
        try {
            await sendToDevice(device, {
                id: 'test_' + nowMs,
                kind: 'test',
                prayerKey: '',
                title: 'تطبيق النور — تجربة فايربيس',
                body: 'إشعار فايربيس وصل ✅ كده إشعار الأذان يقدر يوصلك والتطبيق مقفول.',
                soundEnabled: !(device.settings && device.settings.soundEnabled === false)
            });
        } catch (error) {
            logger.error('Prayer push test failed', { uid, error: String(error) });
            throw new HttpsError('unavailable', 'The test notification could not be sent.');
        }
        return { sent: true };
    }
);

async function refreshDevice(doc, nowMs) {
    const device = doc.data();
    if (!device || device.enabled !== true || !device.token || !device.settings) return false;
    const saved = await saveGeneratedSchedule(
        doc.ref,
        device,
        validateSettings(device.settings),
        device.token,
        nowMs
    );
    return saved;
}

exports.refreshPrayerPushSchedules = onSchedule(
    {
        region: REGION,
        schedule: 'every 6 hours',
        timeZone: 'Etc/UTC',
        maxInstances: 1,
        timeoutSeconds: 540,
        memory: '512MiB'
    },
    async () => {
        const nowMs = Date.now();
        const snapshot = await db.collection(COLLECTION)
            .where('scheduleUntil', '<=', nowMs + 48 * 60 * 60 * 1000)
            .limit(200)
            .get();
        let refreshed = 0;
        for (const doc of snapshot.docs) {
            try {
                if (await refreshDevice(doc, nowMs)) refreshed++;
            } catch (error) {
                logger.error('Prayer schedule refresh failed', {
                    uid: doc.id,
                    error: String(error)
                });
            }
        }
        logger.info('Prayer push schedules refreshed', { refreshed, checked: snapshot.size });
    }
);

async function processDueDevice(doc, nowMs) {
    let device = doc.data();
    if (!device || device.enabled !== true || !device.token) return;
    if (Number(device.scheduleUntil || 0) <= nowMs + 48 * 60 * 60 * 1000) {
        try {
            device = { ...device, ...(await refreshDevice(doc, nowMs)) };
        } catch (error) {
            logger.error('Due prayer schedule refresh failed', {
                uid: doc.id,
                error: String(error)
            });
        }
    }

    const alarms = Array.isArray(device.alarms) ? device.alarms : [];
    const sentAlarmIds = new Set(Array.isArray(device.sentAlarmIds) ? device.sentAlarmIds : []);
    const remaining = [];
    let tokenInvalid = false;

    for (const alarm of alarms) {
        const fireAt = Number(alarm.fireAt || 0);
        if (sentAlarmIds.has(alarm.id)) continue;
        if (fireAt > nowMs) {
            remaining.push(alarm);
            continue;
        }
        if (fireAt < nowMs - 10 * 60 * 1000) {
            // Too old to be useful; do not wake the user for a stale adhan.
            sentAlarmIds.add(alarm.id);
            continue;
        }
        try {
            await sendToDevice(device, alarm);
            sentAlarmIds.add(alarm.id);
        } catch (error) {
            logger.error('Prayer push send failed', {
                uid: doc.id,
                alarmId: alarm.id,
                error: String(error)
            });
            if (isInvalidTokenError(error)) {
                tokenInvalid = true;
                break;
            }
            remaining.push(alarm);
        }
    }

    remaining.sort((a, b) => Number(a.fireAt) - Number(b.fireAt));
    await doc.ref.set({
        enabled: !tokenInvalid,
        ...(tokenInvalid ? { token: FieldValue.delete() } : {}),
        alarms: tokenInvalid ? [] : remaining,
        nextFireAt: tokenInvalid || !remaining.length ? null : Number(remaining[0].fireAt),
        sentAlarmIds: [...sentAlarmIds].slice(-100),
        updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
}

exports.sendDuePrayerPushes = onSchedule(
    {
        region: REGION,
        schedule: 'every 1 minutes',
        timeZone: 'Etc/UTC',
        maxInstances: 1,
        timeoutSeconds: 120,
        memory: '512MiB'
    },
    async () => {
        const nowMs = Date.now();
        const snapshot = await db.collection(COLLECTION)
            .where('nextFireAt', '<=', nowMs)
            .limit(500)
            .get();
        for (const doc of snapshot.docs) {
            try {
                await processDueDevice(doc, nowMs);
            } catch (error) {
                logger.error('Due prayer push processing failed', {
                    uid: doc.id,
                    error: String(error)
                });
            }
        }
        if (snapshot.size) {
            logger.info('Due prayer pushes processed', { devices: snapshot.size });
        }
    }
);

// Prayer notifications while the PWA is closed, free setup:
// standard Web Push (PushManager) + a Cloudflare Worker that sends the
// prayer notification every minute. No Firebase, no card. The existing
// service-worker.js registration receives the push; tapping the prayer
// notification opens the app with autoplay_adhan=true so the saved
// adhan voice plays there (a closed web app cannot play it by itself).
//
// The settings element ids and the window function names keep their old
// "firebase" names so index.html/app.js wiring stays untouched; only
// the visible texts describe what really happens now.
(function () {
    'use strict';

    const ENABLED_KEY = 'firebase_prayer_push_enabled';
    const DEVICE_ID_KEY = 'al_noor_push_device_id';
    let syncTimer = null;
    let syncPromise = null;

    function config() {
        return window.AL_NOOR_PUSH_CONFIG || {};
    }

    function isPlaceholder(value) {
        return !value || typeof value !== 'string' || value.indexOf('REPLACE_WITH_') === 0;
    }

    function configReady() {
        const cfg = config();
        return cfg.enabled === true
            && !isPlaceholder(cfg.workerUrl)
            && /^https:\/\//.test(cfg.workerUrl)
            && !isPlaceholder(cfg.vapidPublicKey);
    }

    function workerBase() {
        return String(config().workerUrl || '').replace(/\/+$/, '');
    }

    function isEnabledLocally() {
        try { return localStorage.getItem(ENABLED_KEY) === 'true'; } catch (e) { return false; }
    }

    function setEnabledLocally(enabled) {
        try { localStorage.setItem(ENABLED_KEY, enabled ? 'true' : 'false'); } catch (e) { }
    }

    function deviceId() {
        try {
            let id = localStorage.getItem(DEVICE_ID_KEY);
            if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
                const bytes = new Uint8Array(18);
                crypto.getRandomValues(bytes);
                id = btoa(String.fromCharCode.apply(null, bytes))
                    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
                localStorage.setItem(DEVICE_ID_KEY, id);
            }
            return id;
        } catch (e) {
            return 'device-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
        }
    }

    function toast(message, duration) {
        if (typeof window.showToast === 'function') window.showToast(message, duration || 3500);
    }

    function setStatus(message) {
        const status = document.getElementById('firebase-push-status');
        if (status) status.textContent = message;
        const toggle = document.getElementById('firebase-push-toggle');
        if (toggle) toggle.checked = isEnabledLocally() && configReady();
        const testButton = document.getElementById('btn-test-firebase-push');
        if (testButton) testButton.disabled = !configReady() || !isEnabledLocally();
    }

    function pushSupported() {
        return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
    }

    function updateUI() {
        if (!configReady()) {
            setStatus('إشعار الصلاة والتطبيق مقفول لسه بيجهز على السيرفر المجاني، وهيشتغل بعد نشره وتفعيله.');
            return;
        }
        if (!pushSupported()) {
            setStatus('المتصفح ده لا يدعم إشعارات الصلاة والتطبيق مقفول.');
            return;
        }
        if (Notification.permission === 'denied') {
            setStatus('الإشعارات محظورة من المتصفح. فعّلها من إعدادات الموقع عشان إشعار الصلاة يوصلك.');
            return;
        }
        if (!isEnabledLocally()) {
            setStatus('إشعار الصلاة والتطبيق مقفول متوقف. شغّله عشان يوصلك في وقت كل صلاة.');
            return;
        }
        if (Notification.permission !== 'granted') {
            setStatus('إشعار الصلاة جاهز، بس لازم تسمح بالإشعارات الأول.');
            return;
        }
        setStatus('إشعار الصلاة والتطبيق مقفول مفعّل، وبيتزامن مع مواقيتك وإعدادات كل صلاة.');
    }

    function urlBase64ToUint8Array(base64Url) {
        const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
        const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
        const raw = atob(base64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return bytes;
    }

    function sameKey(subscription, expectedBytes) {
        const current = subscription && subscription.options
            && subscription.options.applicationServerKey;
        if (!current) return false;
        const currentBytes = new Uint8Array(current);
        if (currentBytes.length !== expectedBytes.length) return false;
        for (let i = 0; i < currentBytes.length; i++) {
            if (currentBytes[i] !== expectedBytes[i]) return false;
        }
        return true;
    }

    async function ensureSubscription() {
        const registration = await navigator.serviceWorker.ready;
        const keyBytes = urlBase64ToUint8Array(config().vapidPublicKey);
        let subscription = await registration.pushManager.getSubscription();
        if (subscription && !sameKey(subscription, keyBytes)) {
            await subscription.unsubscribe().catch(() => { });
            subscription = null;
        }
        if (!subscription) {
            subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: keyBytes
            });
        }
        return subscription;
    }

    function prayerSettingsPayload() {
        let provided = {};
        try {
            if (typeof window.__alNoorPrayerPushSettings === 'function') {
                provided = window.__alNoorPrayerPushSettings() || {};
            }
        } catch (e) { provided = {}; }
        const location = provided.location || {};
        const lat = Number(location.lat);
        const lng = Number(location.lng);
        return {
            // Four decimals are precise enough for prayer times without
            // storing an exact doorstep location on the server.
            location: {
                lat: Number.isFinite(lat) ? Number(lat.toFixed(4)) : 30.0444,
                lng: Number.isFinite(lng) ? Number(lng.toFixed(4)) : 31.2357
            },
            method: Number(provided.method || localStorage.getItem('prayer_method') || 5),
            school: Number(provided.school || localStorage.getItem('prayer_school') || 0),
            hijriAdjustment: Number(provided.hijriAdjustment || localStorage.getItem('hijri_adj') || 0),
            timezone: provided.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Cairo',
            preNotify: provided.preNotify !== undefined
                ? !!provided.preNotify
                : localStorage.getItem('pre_notify') !== 'false',
            soundEnabled: provided.soundEnabled !== undefined
                ? !!provided.soundEnabled
                : localStorage.getItem('sound_enabled') !== 'false',
            alertSettings: provided.alertSettings || {}
        };
    }

    async function postToWorker(path, data) {
        const response = await fetch(workerBase() + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data || {})
        });
        let result = {};
        try { result = await response.json(); } catch (e) { }
        if (!response.ok || result.ok !== true) {
            throw new Error('worker-' + response.status + '-' + (result.error || 'failed'));
        }
        return result;
    }

    async function registerDevice() {
        const subscription = await ensureSubscription();
        return postToWorker('/register', {
            deviceId: deviceId(),
            subscription: subscription.toJSON(),
            settings: prayerSettingsPayload()
        });
    }

    async function syncNow() {
        if (!configReady() || !isEnabledLocally()) { updateUI(); return null; }
        if (!pushSupported() || Notification.permission !== 'granted') { updateUI(); return null; }
        if (syncPromise) return syncPromise;
        syncPromise = (async () => {
            const result = await registerDevice();
            const next = Number(result.nextFireAt || 0);
            setStatus(next > Date.now()
                ? 'إشعار الصلاة شغال. الإشعار الجاي: ' + new Date(next).toLocaleString('ar-EG', {
                    weekday: 'long', hour: 'numeric', minute: '2-digit'
                }) + '.'
                : 'إشعار الصلاة شغال ومتزامن مع مواقيتك.');
            return result;
        })().catch(error => {
            console.warn('[PrayerPush] sync failed:', error);
            setStatus('تعذر مزامنة إشعار الصلاة دلوقتي. اتأكد من النت وحاول تاني.');
            return null;
        }).finally(() => { syncPromise = null; });
        return syncPromise;
    }

    function syncSoon() {
        if (!configReady() || !isEnabledLocally()) return;
        clearTimeout(syncTimer);
        syncTimer = setTimeout(() => { syncNow(); }, 800);
    }

    async function enable() {
        if (!configReady()) {
            setEnabledLocally(false);
            updateUI();
            if (typeof window.showAppAlert === 'function') {
                await window.showAppAlert(
                    'إشعار الصلاة والتطبيق مقفول لسه بيجهز على السيرفر المجاني. أول ما يتنشر ويتفعل، المفتاح ده هيشتغل على طول.',
                    { title: 'إشعار الصلاة والتطبيق مقفول' }
                );
            } else {
                toast('لسه بيجهز على السيرفر المجاني', 4500);
            }
            return false;
        }
        if (!pushSupported()) {
            setEnabledLocally(false);
            updateUI();
            toast('المتصفح ده لا يدعم إشعارات الصلاة والتطبيق مقفول', 4000);
            return false;
        }
        const permission = Notification.permission === 'granted'
            ? 'granted'
            : await Notification.requestPermission();
        if (permission !== 'granted') {
            setEnabledLocally(false);
            updateUI();
            toast('لازم تسمح بالإشعارات عشان إشعار الصلاة يوصلك', 4000);
            return false;
        }
        setEnabledLocally(true);
        updateUI();
        const result = await syncNow();
        if (!result) {
            setEnabledLocally(false);
            updateUI();
            return false;
        }
        toast('إشعار الصلاة اتفعّل ✅');
        return true;
    }

    async function disable() {
        setEnabledLocally(false);
        clearTimeout(syncTimer);
        if (configReady()) {
            try { await postToWorker('/unregister', { deviceId: deviceId() }); } catch (e) { }
            try {
                const registration = await navigator.serviceWorker.ready;
                const subscription = await registration.pushManager.getSubscription();
                if (subscription) await subscription.unsubscribe();
            } catch (e) { }
        }
        updateUI();
        toast('إشعار الصلاة والتطبيق مقفول اتوقف');
        return true;
    }

    async function toggleFromSettings() {
        const toggle = document.getElementById('firebase-push-toggle');
        if (toggle && toggle.checked) await enable();
        else await disable();
        updateUI();
    }

    async function sendTest() {
        if (!isEnabledLocally()) {
            const enabled = await enable();
            if (!enabled) return;
        } else {
            const synced = await syncNow();
            if (!synced) return;
        }
        try {
            await postToWorker('/test', { deviceId: deviceId() });
            toast('اتبعت إشعار تجربة، اقفل التطبيق وشوفه وصل ولا لا', 4500);
        } catch (error) {
            console.warn('[PrayerPush] test failed:', error);
            toast('تعذر إرسال إشعار التجربة دلوقتي', 4000);
        }
    }

    function init() {
        updateUI();
        if (configReady() && isEnabledLocally()
            && pushSupported() && Notification.permission === 'granted') {
            syncSoon();
        }
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.addEventListener('message', event => {
                if (event.data && event.data.type === 'PUSH_SUBSCRIPTION_CHANGED') syncSoon();
            });
        }
    }

    const api = { init, updateUI, syncNow, syncSoon, enable, disable, configReady };
    window.AlNoorPush = api;
    // Backwards-compatible name used by app.js.
    window.AlNoorFirebasePush = api;
    window.toggleFirebasePrayerPush = toggleFromSettings;
    window.testFirebasePrayerPush = sendTest;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();

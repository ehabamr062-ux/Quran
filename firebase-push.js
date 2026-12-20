// Firebase Cloud Messaging client for prayer notifications while the PWA
// is closed. The existing service-worker.js registration is passed to FCM
// explicitly: registering a second worker for the same /Quran/ scope would
// replace the app worker that handles offline caching and local alarms.
(function () {
    'use strict';

    const ENABLED_KEY = 'firebase_prayer_push_enabled';
    const SDK_VERSION = '13.5.1';
    const SDK_BASE = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';
    let sdkPromise = null;
    let firebaseState = null;
    let syncTimer = null;
    let syncPromise = null;
    let foregroundListenerReady = false;

    function config() {
        return window.AL_NOOR_FIREBASE_CONFIG || {};
    }

    function isPlaceholder(value) {
        return !value || typeof value !== 'string' || value.indexOf('REPLACE_WITH_') === 0;
    }

    function configReady() {
        const cfg = config();
        const fb = cfg.firebaseConfig || {};
        return cfg.enabled === true
            && !isPlaceholder(fb.apiKey)
            && !isPlaceholder(fb.authDomain)
            && !isPlaceholder(fb.projectId)
            && !isPlaceholder(fb.messagingSenderId)
            && !isPlaceholder(fb.appId)
            && !isPlaceholder(cfg.vapidKey);
    }

    function isEnabledLocally() {
        try { return localStorage.getItem(ENABLED_KEY) === 'true'; } catch (e) { return false; }
    }

    function setEnabledLocally(enabled) {
        try { localStorage.setItem(ENABLED_KEY, enabled ? 'true' : 'false'); } catch (e) { }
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

    function updateUI() {
        if (!configReady()) {
            setStatus('ربط فايربيس جاهز في الكود، ولسه محتاج بيانات مشروع فايربيس ونشر دوال الإرسال عشان يشتغل فعلياً.');
            return;
        }
        if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
            setStatus('المتصفح ده لا يدعم إشعارات فايربيس والتطبيق مقفول.');
            return;
        }
        if (Notification.permission === 'denied') {
            setStatus('الإشعارات محظورة من المتصفح. فعّلها من إعدادات الموقع عشان أذان فايربيس يوصلك.');
            return;
        }
        if (!isEnabledLocally()) {
            setStatus('أذان فايربيس متوقف. شغّله عشان إشعار الصلاة يوصل والتطبيق مقفول.');
            return;
        }
        if (Notification.permission !== 'granted') {
            setStatus('أذان فايربيس جاهز، بس لازم تسمح بالإشعارات الأول.');
            return;
        }
        setStatus('أذان فايربيس مفعّل، وبيتزامن مع مواقيتك وإعدادات كل صلاة.');
    }

    async function loadSdk() {
        if (!sdkPromise) {
            sdkPromise = Promise.all([
                import(SDK_BASE + 'firebase-app.js'),
                import(SDK_BASE + 'firebase-auth.js'),
                import(SDK_BASE + 'firebase-functions.js'),
                import(SDK_BASE + 'firebase-messaging.js')
            ]).then(([appModule, authModule, functionsModule, messagingModule]) => ({
                appModule, authModule, functionsModule, messagingModule
            })).catch(error => {
                sdkPromise = null;
                throw error;
            });
        }
        return sdkPromise;
    }

    async function ensureFirebase() {
        if (firebaseState) return firebaseState;
        if (!configReady()) throw new Error('firebase-config-not-ready');
        const sdk = await loadSdk();
        const cfg = config();
        const existing = sdk.appModule.getApps().find(app => app.name === 'al-noor-prayer-push');
        const app = existing || sdk.appModule.initializeApp(cfg.firebaseConfig, 'al-noor-prayer-push');
        const supported = await sdk.messagingModule.isSupported().catch(() => false);
        if (!supported) throw new Error('firebase-messaging-unsupported');
        firebaseState = {
            sdk,
            app,
            auth: sdk.authModule.getAuth(app),
            functions: sdk.functionsModule.getFunctions(app, cfg.functionsRegion || 'us-central1'),
            messaging: sdk.messagingModule.getMessaging(app)
        };
        return firebaseState;
    }

    async function ensureAnonymousUser(state) {
        if (state.auth.currentUser) return state.auth.currentUser;
        const credential = await state.sdk.authModule.signInAnonymously(state.auth);
        return credential.user;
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

    async function callFunction(name, data) {
        const state = await ensureFirebase();
        await ensureAnonymousUser(state);
        const callable = state.sdk.functionsModule.httpsCallable(state.functions, name);
        const result = await callable(data || {});
        return result.data || {};
    }

    function setupForegroundListener(state) {
        if (foregroundListenerReady) return;
        foregroundListenerReady = true;
        state.sdk.messagingModule.onMessage(state.messaging, async payload => {
            const data = (payload && payload.data) || {};
            const alarmId = String(data.alarmId || '');
            if (alarmId) {
                const seenKey = 'firebase_push_seen_' + alarmId;
                try {
                    if (sessionStorage.getItem(seenKey)) return;
                    sessionStorage.setItem(seenKey, '1');
                } catch (e) { }
            }
            const title = String(data.title || 'تطبيق النور');
            const body = String(data.body || '');
            if (document.visibilityState === 'visible') {
                // The in-page adhan already handles a visible app. Only a
                // manual test needs visible feedback here.
                if (data.kind === 'test') toast(body || title, 4000);
                return;
            }
            try {
                const registration = await navigator.serviceWorker.ready;
                await registration.showNotification(title, {
                    body,
                    icon: 'icon.png',
                    badge: 'icon.png',
                    tag: alarmId || 'al-noor-firebase-push',
                    renotify: true,
                    requireInteraction: data.kind === 'prayer',
                    vibrate: data.soundEnabled === 'false' ? undefined : [400, 200, 400, 200, 800],
                    data: {
                        url: data.url || './#home',
                        prayerKey: data.prayerKey || '',
                        kind: data.kind || ''
                    }
                });
            } catch (e) { }
        });
    }

    async function registerDevice() {
        const state = await ensureFirebase();
        await ensureAnonymousUser(state);
        setupForegroundListener(state);
        const registration = await navigator.serviceWorker.ready;
        const token = await state.sdk.messagingModule.getToken(state.messaging, {
            vapidKey: config().vapidKey,
            serviceWorkerRegistration: registration
        });
        if (!token) throw new Error('firebase-token-empty');
        return callFunction('registerPrayerPushDevice', {
            token,
            ...prayerSettingsPayload()
        });
    }

    async function syncNow() {
        if (!configReady() || !isEnabledLocally()) { updateUI(); return null; }
        if (!('Notification' in window) || Notification.permission !== 'granted') { updateUI(); return null; }
        if (syncPromise) return syncPromise;
        syncPromise = (async () => {
            const result = await registerDevice();
            const next = Number(result.nextFireAt || 0);
            setStatus(next > Date.now()
                ? 'أذان فايربيس شغال. الإشعار الجاي: ' + new Date(next).toLocaleString('ar-EG', {
                    weekday: 'long', hour: 'numeric', minute: '2-digit'
                }) + '.'
                : 'أذان فايربيس شغال ومتزامن مع مواقيتك.');
            return result;
        })().catch(error => {
            console.warn('[FirebasePush] sync failed:', error);
            setStatus('تعذر مزامنة أذان فايربيس دلوقتي. اتأكد من النت وحاول تاني.');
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
                    'كود فايربيس جاهز محلياً، بس لسه لازم بيانات مشروع فايربيس ونشر دوال الإرسال قبل ما الإشعار يوصل والتطبيق مقفول.',
                    { title: 'أذان فايربيس' }
                );
            } else {
                toast('لسه لازم إعداد مشروع فايربيس ونشر دوال الإرسال', 4500);
            }
            return false;
        }
        if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
            setEnabledLocally(false);
            updateUI();
            toast('المتصفح ده لا يدعم إشعارات فايربيس والتطبيق مقفول', 4000);
            return false;
        }
        const permission = Notification.permission === 'granted'
            ? 'granted'
            : await Notification.requestPermission();
        if (permission !== 'granted') {
            setEnabledLocally(false);
            updateUI();
            toast('لازم تسمح بالإشعارات عشان أذان فايربيس يوصلك', 4000);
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
        toast('أذان فايربيس اتفعّل ✅');
        return true;
    }

    async function disable() {
        setEnabledLocally(false);
        clearTimeout(syncTimer);
        if (configReady()) {
            try { await callFunction('disablePrayerPushDevice', {}); } catch (e) { }
            try {
                const state = await ensureFirebase();
                await state.sdk.messagingModule.deleteToken(state.messaging);
            } catch (e) { }
        }
        updateUI();
        toast('أذان فايربيس اتوقف');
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
            await callFunction('sendTestPrayerPush', {});
            toast('اتبعت إشعار تجربة من فايربيس، شوفه وصل ولا لا', 4500);
        } catch (error) {
            console.warn('[FirebasePush] test failed:', error);
            toast('تعذر إرسال إشعار التجربة من فايربيس', 4000);
        }
    }

    function init() {
        updateUI();
        if (configReady() && isEnabledLocally()
            && 'Notification' in window && Notification.permission === 'granted') {
            syncSoon();
        }
    }

    window.AlNoorFirebasePush = {
        init,
        updateUI,
        syncNow,
        syncSoon,
        enable,
        disable,
        configReady
    };
    window.toggleFirebasePrayerPush = toggleFromSettings;
    window.testFirebasePrayerPush = sendTest;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();

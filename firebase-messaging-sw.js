// Firebase expects this filename to exist for web messaging setups that
// use its default service-worker registration. Al-Noor deliberately passes
// its existing service-worker.js registration to getToken() instead, so the
// offline app worker and the FCM push worker are the same registration.
// Do not register this file separately for the /Quran/ scope: a second
// registration would replace service-worker.js and break offline caching.
self.addEventListener('install', () => self.skipWaiting());

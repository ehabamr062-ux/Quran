// Public Firebase web configuration for Al-Noor prayer push notifications.
//
// Fill these values from Firebase Console > Project settings > Your apps
// > Web app, then add the Web Push certificate public key from
// Project settings > Cloud Messaging > Web configuration.
// These browser values are configuration, not server secrets. Never put a
// service-account key or any private key in this file.
window.AL_NOOR_FIREBASE_CONFIG = {
    enabled: false,
    firebaseConfig: {
        apiKey: 'REPLACE_WITH_FIREBASE_API_KEY',
        authDomain: 'REPLACE_WITH_PROJECT_ID.firebaseapp.com',
        projectId: 'REPLACE_WITH_PROJECT_ID',
        storageBucket: 'REPLACE_WITH_PROJECT_ID.firebasestorage.app',
        messagingSenderId: 'REPLACE_WITH_MESSAGING_SENDER_ID',
        appId: 'REPLACE_WITH_FIREBASE_APP_ID'
    },
    vapidKey: 'REPLACE_WITH_WEB_PUSH_CERTIFICATE_PUBLIC_KEY',
    functionsRegion: 'us-central1'
};

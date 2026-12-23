// Public configuration for prayer notifications while the app is closed.
//
// Free setup (no card): a Cloudflare Worker sends standard Web Push.
// To switch it on after deploying cloudflare-push/:
//   1. Put the Worker address in workerUrl below.
//   2. Change enabled to true.
//   3. Bump the service-worker cache and the ?v= numbers, then upload.
// vapidPublicKey is public by design (the browser subscribes with it);
// the matching private key lives only as a Worker secret, never here.
window.AL_NOOR_PUSH_CONFIG = {
    enabled: true,
    workerUrl: 'https://al-noor-prayer-push.ehabamr062.workers.dev',
    vapidPublicKey: 'BInKDJC1FTrYtOPDLMHkK9dVrOGht9u3X0bwqHcMHjBEoPYpgh0SMOG-JShBvETggUrIR5zx8mlarCpsDUOUPd8'
};

/** Retira solamente el worker antiguo de mensajería; no modifica datos de Firestore
 * ni otros service workers de la aplicación. El proceso se repite si el navegador
 * no permite completar alguna operación en esta visita. */
export async function retirarServiceWorkerPush(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    for (const registration of registrations) {
      const workers = [registration.active, registration.waiting, registration.installing];
      const isLegacyPush = workers.some((worker) => {
        if (!worker) return false;
        try { return new URL(worker.scriptURL).pathname === '/firebase-messaging-sw.js'; }
        catch { return false; }
      });
      if (!isLegacyPush) continue;
      try {
        const subscription = await registration.pushManager?.getSubscription();
        if (subscription) await subscription.unsubscribe();
      } finally {
        await registration.unregister();
      }
    }
  } catch (error) {
    console.warn('[Notificaciones] No se pudo retirar el antiguo worker push:', error);
  }
}

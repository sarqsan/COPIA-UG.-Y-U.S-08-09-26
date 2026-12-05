// Sustituye el worker antiguo en navegadores que aún lo tengan instalado.
// No registra manejadores push ni muestra notificaciones.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

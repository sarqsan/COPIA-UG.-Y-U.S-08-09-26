/**
 * Servidor de pruebas para el E2E: Express real con el almacén Zero-IAM real,
 * apuntando al Emulador Oficial de Firestore y verificando tokens RS256 de prueba
 * con una clave pública desechable (publicKeysOverride). Sirve el frontend construido
 * en dist/ con la misma configuración que producción (sin datos reales).
 *
 * Diferencias intencionadas respecto a producción (todas aisladas aquí):
 *  - FIRESTORE: emulador local 127.0.0.1:8080, base (default). Nunca Google.
 *  - Verificación de ID Tokens: clave pública efímera en lugar de los certificados
 *    públicos de Google (mismo algoritmo RS256, mismos chequeos de iss/aud/exp).
 *  - Sin credenciales de servicio: el modo Zero-IAM no las usa.
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import { createServerApp } from '../../server';
import { createZeroIamServerStore } from '../../server/zeroIamServerStore';
import { createFirebaseAdminServerStore } from '../../server/firebaseAdminStore';
import { E2E_PROJECT_ID, E2E_FIRESTORE_DATABASE, E2E_KEY_ID } from './accounts.mjs';

const PORT = Number(process.env.PORT || 3100);
const publicKeyPath = process.env.E2E_PUBLIC_KEY_PATH;
if (!publicKeyPath || !fs.existsSync(publicKeyPath)) {
  console.error('[e2e-server] Falta E2E_PUBLIC_KEY_PATH (clave pública de prueba). Abortando.');
  process.exit(2);
}
const publicKeyPem = fs.readFileSync(publicKeyPath, 'utf8');
const publicKeysOverride = { [E2E_KEY_ID]: publicKeyPem };

const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').trim();
if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(emulatorHost)) {
  console.error(`[e2e-server] FIRESTORE_EMULATOR_HOST no local: ${emulatorHost}. Abortando.`);
  process.exit(2);
}

const idTokenVerifyOptions = { publicKeysOverride };
// Ensayo alternativo: Firebase Admin SDK contra el emulador, sin Zero-IAM.
const useAdminSdk = process.env.E2E_ADMIN_SDK === 'true';
const store = useAdminSdk
  ? await createFirebaseAdminServerStore({
      appName: 'e2e-admin-sdk', projectId: E2E_PROJECT_ID,
      databaseId: E2E_FIRESTORE_DATABASE, useEmulator: true,
    })
  : createZeroIamServerStore({
      projectId: E2E_PROJECT_ID, databaseId: E2E_FIRESTORE_DATABASE,
      emulatorHost, idTokenVerifyOptions,
    });

const distDir = path.resolve(process.cwd(), 'dist');
if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error(`[e2e-server] dist/index.html no existe en ${distDir}. Ejecuta npm run build antes.`);
  process.exit(2);
}

createServerApp({
  store,
  firebaseClientAuth: useAdminSdk,
  zeroIamVerifyOptions: idTokenVerifyOptions,
  disableRateLimit: true,
  enableFrontendMiddleware: false,
  // El origen del propio servidor de pruebas (peticiones <script/link crossorigin>):
  allowedOrigins: [`http://127.0.0.1:${PORT}`],
})
  .then((created) => {
    const app = created.app;
    app.use(express.static(distDir, { maxAge: '1h', index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[e2e-server] Escuchando en http://0.0.0.0:${PORT} (emulador Firestore en ${emulatorHost})`);
      console.log(`[e2e-server] Estáticos servidos desde ${distDir}`);
    });
  })
  .catch((err) => {
    console.error('[e2e-server] No se pudo crear la app:', err?.message || err);
    process.exit(1);
  });

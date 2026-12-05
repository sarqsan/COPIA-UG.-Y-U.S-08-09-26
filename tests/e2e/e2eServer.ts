/** Servidor E2E aislado: Firebase Admin y datos exclusivos del emulador local.
 * Los tokens sintéticos se firman con una clave desechable y se verifican solo
 * en este servidor de pruebas; producción siempre usa Firebase Admin Auth.
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import { createServerApp } from '../../server';
import { verifyFirebaseIdTokenZeroIam } from '../../server/firebaseIdTokenVerifier';
import { createFirebaseAdminServerStore } from '../../server/firebaseAdminStore';
import { createZeroIamServerStore } from '../../server/zeroIamServerStore';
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

// En Zero-IAM se usa REST con el token del usuario y las reglas reales; las
// credenciales Admin solo se usan en el sembrado aislado del emulador.
const isZeroIam = process.env.E2E_ZERO_IAM === 'true';
const store = isZeroIam
  ? createZeroIamServerStore({ projectId: E2E_PROJECT_ID, databaseId: E2E_FIRESTORE_DATABASE,
      emulatorHost, idTokenVerifyOptions: { projectId: E2E_PROJECT_ID, publicKeysOverride } })
  : await createFirebaseAdminServerStore({
      appName: 'e2e-admin-sdk', projectId: E2E_PROJECT_ID,
      databaseId: E2E_FIRESTORE_DATABASE, useEmulator: true,
    });
// Las claves públicas sintéticas nunca se inyectan al servidor productivo.
if (!isZeroIam) store.verifyNativeFirebaseIdToken = (token) => verifyFirebaseIdTokenZeroIam(token, {
  projectId: E2E_PROJECT_ID, publicKeysOverride,
});

const distDir = path.resolve(process.cwd(), 'dist');
if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error(`[e2e-server] dist/index.html no existe en ${distDir}. Ejecuta npm run build antes.`);
  process.exit(2);
}

createServerApp({
  store,
  firebaseClientAuth: true,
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

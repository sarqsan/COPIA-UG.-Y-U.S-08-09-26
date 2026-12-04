import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { verifyFirebaseIdTokenWithAdmin } from '../server/firebaseAdminTokenVerifier';
import { FirebaseIdTokenVerificationError } from '../server/firebaseIdTokenVerifier';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { createServerApp } from '../server';
import { getZeroIamAuthContext } from '../server/firebaseRequestContext';
import { retirarServiceWorkerPush } from '../src/services/retirarPush';

async function main() {
  const now = Math.floor(Date.now() / 1000);
  const claims = { uid: 'fb-admin', aud: 'demo-test', iss: 'https://securetoken.google.com/demo-test', iat: now, exp: now + 3600, auth_time: now, email: 'admin@example.test', firebase: { sign_in_provider: 'password' } };
  const result = await verifyFirebaseIdTokenWithAdmin('signed-token', { verifyIdToken: async () => claims }, 'demo-test');
  assert.equal(result.uid, claims.uid);
  assert.equal(result.signInProvider, 'password');
  assert.equal(result.authTime, now);
  await assert.rejects(() => verifyFirebaseIdTokenWithAdmin('x', { verifyIdToken: async () => ({ ...claims, aud: 'another-project' }) }, 'demo-test'), FirebaseIdTokenVerificationError);
  await assert.rejects(() => verifyFirebaseIdTokenWithAdmin('x', { verifyIdToken: async () => { throw { code: 'auth/id-token-expired' }; } }, 'demo-test'), (e: any) => e.code === 'TOKEN_EXPIRED');
  await assert.rejects(() => verifyFirebaseIdTokenWithAdmin('x', { verifyIdToken: async () => { throw new Error('network'); } }, 'demo-test'), (e: any) => e.code === 'CERTS_UNAVAILABLE');

  const calls: string[] = [];
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: { getRegistrations: async () => [
    { active: { scriptURL: 'https://example.test/firebase-messaging-sw.js' }, pushManager: { getSubscription: async () => ({ unsubscribe: async () => calls.push('unsubscribe') }) }, unregister: async () => calls.push('unregister') },
    { active: { scriptURL: 'https://example.test/otro-worker.js' }, unregister: async () => calls.push('otro') },
  ] } } });
  try { await retirarServiceWorkerPush(); } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete (globalThis as any).navigator;
  }
  assert.deepEqual(calls, ['unsubscribe', 'unregister']);

  process.env.AUTH_SESSION_SECRET = 'test-admin-token-secret-0123456789abcdef';
  process.env.CSV_HMAC_SECRET = 'test-admin-token-csv-0123456789abcdef';
  const store = createInMemoryServerStore({ accounts: [{ uid: 'fb-admin', id: 'fb-admin', personaId: null, rol: 'ADMIN', activo: true, username: 'admin', email: 'admin@example.test', nombre: 'Admin', tipoServicio: 'GUARDIA', requiereCambioCredenciales: false } as any] });
  store.isFirebaseAdminReady = true;
  let accountReads = 0;
  const resolveAccount = store.resolveAuthenticatedAccountByFirebaseUid!;
  store.resolveAuthenticatedAccountByFirebaseUid = async (uid) => {
    accountReads++;
    assert.equal(getZeroIamAuthContext(), undefined, 'Admin no transmite el token al contexto del almacén legado');
    return resolveAccount(uid);
  };
  let verifiedCount = 0;
  store.verifyNativeFirebaseIdToken = async (token) => {
    verifiedCount++;
    if (token === 'unavailable') throw new FirebaseIdTokenVerificationError('CERTS_UNAVAILABLE', 'unavailable');
    if (token !== 'signed-token') throw new FirebaseIdTokenVerificationError('INVALID_SIGNATURE', 'invalid');
    return result;
  };
  const withoutVerifier = { ...store, verifyNativeFirebaseIdToken: undefined,
    verifyLegacyFirebaseToken: async () => result };
  await assert.rejects(
    () => createServerApp({ store: withoutVerifier, firebaseClientAuth: true, zeroIamVerifyOptions: { publicKeysOverride: {} }, enableFrontendMiddleware: false }),
    /verificación de ID tokens/,
    'Admin no debe retroceder al verificador histórico aunque se inyecten opciones de prueba',
  );
  const withoutResolver = { ...store, resolveAuthenticatedAccountByFirebaseUid: undefined };
  await assert.rejects(
    () => createServerApp({ store: withoutResolver, firebaseClientAuth: true, enableFrontendMiddleware: false }),
    /resolución de cuentas/,
    'Admin no puede arrancar sin resolver la cuenta autorizada',
  );
  const { app } = await createServerApp({ store, firebaseClientAuth: true, disableRateLimit: true, enableFrontendMiddleware: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firebaseIdToken: 'signed-token' }) });
    assert.equal(login.status, 200, await login.text());
    const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: 'Bearer signed-token' } });
    assert.equal(me.status, 200, await me.text());
    assert.equal(verifiedCount, 2, 'login y middleware deben usar Admin');
    assert.equal(accountReads, 2, 'login y middleware resuelven la cuenta sin el contexto legado');
    const bad = await fetch(`${base}/api/auth/me`, { headers: { Authorization: 'Bearer invalid' } });
    assert.equal(bad.status, 401);
    const outage = await fetch(`${base}/api/auth/me`, { headers: { Authorization: 'Bearer unavailable' } });
    assert.equal(outage.status, 503);
    for (const [method, path] of [['GET', 'vapid-public-key'], ['POST', 'subscribe'], ['POST', 'send'], ['POST', 'unsubscribe']]) {
      const response = await fetch(`${base}/api/push/${path}`, { method });
      assert.equal(response.status, 410);
      assert.equal((await response.json()).code, 'PUSH_REMOVED');
    }
  } finally { server.closeAllConnections?.(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  console.log('[PASS] Retirada de push y verificación Admin en login y middleware.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });

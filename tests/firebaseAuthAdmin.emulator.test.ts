import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { verifyFirebaseIdTokenWithAdmin } from '../server/firebaseAdminTokenVerifier';

const projectId = 'demo-ug-us-rules-test';
const host = process.env.FIREBASE_AUTH_EMULATOR_HOST || '';
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error('Prueba permitida únicamente con el emulador Auth local del proyecto demo aislado.');
}
const app = initializeApp({ projectId }, 'test-auth-emulator-admin');
const auth = getAuth(app);
try {
  await auth.createUser({ uid: 'synthetic-admin', email: 'synthetic-admin@example.invalid', password: 'Synthetic#2026!Password' });
  const response = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'synthetic-admin@example.invalid', password: 'Synthetic#2026!Password', returnSecureToken: true }),
  });
  assert.equal(response.status, 200);
  const { idToken } = await response.json();
  assert.ok(idToken);
  const decoded = await verifyFirebaseIdTokenWithAdmin(idToken, auth, projectId);
  assert.equal(decoded.uid, 'synthetic-admin');
  assert.equal(decoded.signInProvider, 'password');
  await assert.rejects(() => verifyFirebaseIdTokenWithAdmin(idToken, auth, 'demo-otro-proyecto'));
  await assert.rejects(() => verifyFirebaseIdTokenWithAdmin('token-falso', auth, projectId));
  await auth.updateUser('synthetic-admin', { disabled: true });
  await assert.rejects(() => verifyFirebaseIdTokenWithAdmin(idToken, auth, projectId));
  console.log('[PASS] Firebase Auth Emulator + Admin SDK: identidad sintética, proyecto, token inválido y cuenta deshabilitada.');
} finally {
  await deleteApp(app);
}

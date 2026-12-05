import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.FIREBASE_AUTH_MODE = 'admin-sdk';
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.FIRESTORE_EMULATOR_HOST;
const { createDefaultServerStore } = await import('../server/firebaseAdminStore');
await assert.rejects(createDefaultServerStore(), (error: any) => {
  assert.equal(error?.name, 'ProductionConfigError');
  assert.ok(error?.missingVariables?.includes('FIREBASE_SERVICE_ACCOUNT_JSON|GOOGLE_APPLICATION_CREDENTIALS'));
  return true;
});
console.log('[PASS] Modo Admin SDK sin configuración no recurre a Zero-IAM ni a memoria.');

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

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

// Incluso cuando se solicite explícitamente o haya una credencial presente,
// el almacén retirado no se selecciona ni se acepta silenciosamente.
for (const env of ['test', 'production'] as const) {
  process.env.NODE_ENV = env;
  process.env.FIREBASE_AUTH_MODE = 'zero-iam';
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{"synthetic":"never-use"}';
  process.env.AUTH_SESSION_SECRET = 'synthetic-auth-secret-for-unit-testing-only';
  process.env.CSV_HMAC_SECRET = 'synthetic-csv-secret-for-unit-testing-only';
  await assert.rejects(createDefaultServerStore(), (error: any) => error?.name === 'ProductionConfigError' && error?.missingVariables?.includes('FIREBASE_AUTH_MODE'));
}
console.log('[PASS] El modo retirado se rechaza incluso cuando se solicita explícitamente.');

// Ningún módulo desplegable puede importar el antiguo almacén, aunque la
// fixture histórica permanezca en tests para preservar pruebas previas.
assert.equal(fs.existsSync(path.join('server', 'zeroIamServerStore.ts')), false);
assert.equal(fs.existsSync(path.join('server', 'zeroIamAcuerdoCambio.ts')), false);
for (const file of ['server.ts', ...fs.readdirSync('server').filter(x => x.endsWith('.ts')).map(x => `server/${x}`), 'api/index.ts']) {
  const source = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(source, /(?:createZeroIamServerStore|legacyZeroIamStore|zeroIamServerStore)/, `${file} no debe cargar el almacén retirado`);
}
console.log('[PASS] El servidor desplegable no incluye ni importa el almacén retirado.');

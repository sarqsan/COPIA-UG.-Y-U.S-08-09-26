/**
 * Regresión del diagnóstico de acceso a datos (incidencia 39 usuarios).
 *
 * Verifica:
 * 1) Un PERMISSION_DENIED de Firestore se clasifica como 403 estable, no 500.
 * 2) El mensaje público no filtra rutas, proyectos ni datos personales.
 * 3) Cuota agotada se mantiene como 503 y errores desconocidos como 500.
 * 4) El cliente reconoce FIRESTORE_PERMISSION_DENIED como permission-denied.
 * 5) El modal de permutas bloquea el envío ante datos no fiables aunque haya
 *    una caché parcial: no puede presentarse como disponibilidad completa.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { FirestoreRestError } from '../server/firestoreRestClient';
import {
  FIRESTORE_PERMISSION_DENIED_CODE,
  isFirestorePermissionDeniedError,
  mapFirestoreReadError,
} from '../server/firestoreAccessError';
import {
  clearAdminMaintenanceIssue,
  getAdminMaintenanceIssues,
  reportAdminMaintenanceIssue,
  subscribeAdminMaintenanceDiagnostics,
} from '../src/services/adminMaintenanceDiagnostics';

const REPO_ROOT = process.cwd();
let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err?.message || err}`);
  }
}

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

async function main() {
  console.log('\n=== DIAGNÓSTICO DE ACCESO FIRESTORE ===\n');

  await test('A-01 PERMISSION_DENIED REST se mapea a 403 estable y seguro', () => {
    const err = new FirestoreRestError(
      403,
      'PERMISSION_DENIED',
      'Missing or insufficient permissions.'
    );
    assert.equal(isFirestorePermissionDeniedError(err), true);
    const mapped = mapFirestoreReadError(err);
    assert.equal(mapped.httpStatus, 403);
    assert.equal(mapped.code, FIRESTORE_PERMISSION_DENIED_CODE);
    assert.match(mapped.error, /no se han perdido/i);
    assert.doesNotMatch(mapped.error, /projects\//i);
    assert.doesNotMatch(mapped.error, /firestore\.googleapis/i);
    assert.doesNotMatch(mapped.error, /UG Persona/i);
  });

  await test('A-02 Admin SDK/gRPC y mensajes equivalentes se reconocen como permisos', () => {
    assert.equal(isFirestorePermissionDeniedError({ code: 7, message: 'PERMISSION_DENIED' }), true);
    assert.equal(
      isFirestorePermissionDeniedError(new Error('Missing or insufficient permissions.')),
      true
    );
    assert.equal(isFirestorePermissionDeniedError(new Error('network timeout')), false);
  });

  await test('A-03 cuota y errores desconocidos conservan su clasificación', () => {
    const quota = new FirestoreRestError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded.');
    assert.equal(mapFirestoreReadError(quota).httpStatus, 503);
    assert.equal(mapFirestoreReadError(new Error('fallo raro')).httpStatus, 500);
  });

  await test('A-04 el cliente clasifica FIRESTORE_PERMISSION_DENIED como permission-denied', () => {
    const diagnostics = readRepoFile('src/services/dataAccessDiagnostics.ts');
    assert.ok(diagnostics.includes('firestore_permission_denied'));
    assert.ok(diagnostics.includes('permission_denied'));
    const authClient = readRepoFile('src/services/authClientService.ts');
    assert.ok(authClient.includes('httpStatus: res.status'));
    assert.ok(authClient.includes("code: typeof data?.code === 'string' ? data.code : undefined"));
  });

  await test('A-05 el portal de usuario muestra el diagnóstico de acceso', () => {
    const portal = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.ok(portal.includes('DataAccessIssueBanner'));
    assert.ok(portal.includes('denegación de reglas'));
  });

  await test('A-06 permutas bloquea datos/caché no fiables aunque no estén vacíos', () => {
    const modal = readRepoFile('src/components/cambios/SolicitarCambioModal.tsx');
    assert.ok(modal.includes('if (datosNoFiables)'));
    assert.ok(modal.includes('datosNoFiables ||'));
    assert.ok(!modal.includes('datosNoFiables && (personas.length === 0 || servicios.length === 0)'));
    assert.ok(modal.includes('No se puede enviar la solicitud hasta que se carguen correctamente'));
  });

  await test('A-07 fallo de sincronización ADMIN queda registrado y se puede limpiar', () => {
    const seen: number[] = [];
    const unsub = subscribeAdminMaintenanceDiagnostics(() => {
      seen.push(getAdminMaintenanceIssues().length);
    });
    try {
      clearAdminMaintenanceIssue('indices-zero-iam');
      reportAdminMaintenanceIssue(
        'indices-zero-iam',
        'No se pudieron sincronizar las proyecciones operativas.',
        FIRESTORE_PERMISSION_DENIED_CODE
      );
      const issues = getAdminMaintenanceIssues();
      assert.equal(issues.length, 1);
      assert.equal(issues[0].code, FIRESTORE_PERMISSION_DENIED_CODE);
      assert.equal(issues[0].operation, 'indices-zero-iam');
      clearAdminMaintenanceIssue('indices-zero-iam');
      assert.equal(getAdminMaintenanceIssues().length, 0);
      assert.ok(seen.length >= 2);
    } finally {
      unsub();
      clearAdminMaintenanceIssue('indices-zero-iam');
    }
    const layout = readRepoFile('src/components/layout/AdminLayout.tsx');
    assert.ok(layout.includes('Reintentar sincronización'));
    assert.ok(layout.includes('Mantenimiento de datos incompleto'));
    assert.ok(layout.includes('!MAINTENANCE_MODE && !loading && maintenanceIssues.length > 0'));
    assert.ok(layout.includes("!MAINTENANCE_MODE && currentCuenta?.rol === 'ADMIN'"));
    assert.ok(readRepoFile('src/services/authClientService.ts').includes("code: 'MAINTENANCE_SYNC_DISABLED'"));
    assert.ok(!layout.includes('sincronizarIndicesZeroIamAdmin().catch(() => {\n          clearAdminSessionFlag(syncKey);\n        });'));
  });

  await test('A-08 el endpoint del directorio propaga código 403 en lugar de 500 genérico', () => {
    const server = readRepoFile('server.ts');
    assert.ok(server.includes('mapFirestoreReadError('));
    assert.ok(server.includes('code: failure.code'));
    assert.ok(server.includes('res.status(failure.httpStatus)'));
  });

  await test('A-09 el script de reglas compila, publica y verifica la base nombrada', () => {
    const script = readRepoFile('scripts/deployFirestoreRules.mjs');
    assert.ok(script.includes('firebaserules.googleapis.com'));
    assert.ok(script.includes('ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13'));
    assert.ok(script.includes('cloud.firestore/'));
    assert.ok(script.includes(':test'));
    assert.ok(script.includes('publishedSha256 !== localSha256'));
    assert.ok(script.includes('FIREBASE_SERVICE_ACCOUNT_JSON'));
    assert.ok(!script.includes('console.log(content)'));
  });

  await test('A-10 CI sincroniza reglas sólo con credencial explícita y entorno protegido', () => {
    const workflow = readRepoFile('.github/workflows/firestore-rules-deploy.yml');
    assert.ok(workflow.includes('deploy-firestore-rules'));
    assert.ok(workflow.includes('firebase_rules_deploy'));
    assert.ok(workflow.includes('FIREBASE_SERVICE_ACCOUNT_JSON'));
    assert.ok(workflow.includes('Sin credencial no se publica'));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
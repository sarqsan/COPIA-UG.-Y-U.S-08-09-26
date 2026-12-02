/**
 * REGRESSIÓN OPCIÓN B — REVERSIÓN DEL AVISO v4 (2026-12-02)
 *
 * Reproduce EXPRESAMENTE el escenario que dejó la aplicación vacía en producción:
 * las reglas con el gate de constancia v4 (tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules,
 * copia exacta de firestore.rules en main) deniegan lecturas operativas a un usuario AUTENTICADO
 * SIN constancia v4 — incluso si su cuenta está activa —. Después verifica que la corrección
 * (firestore.rules actual) restaura las lecturas legítimas conservando TODOS los controles.
 *
 * FASE A (reglas desplegadas en main): deniega. FASE B (corrección en rama): permite lo legítimo.
 *
 * Ejecutar: firebase emulators:exec --config firebase.emulator.json --project demo-ug-us-rules-test --only firestore "node tests/opcionBAvisoV4.emulator.test.mjs"
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '..');
const PRE_FIX_RULES = path.join(REPO_ROOT, 'tests', 'fixtures', 'firestore.rules.2026-12-01-v4-gated.rules');
const CURRENT_RULES = path.join(REPO_ROOT, 'firestore.rules');
const PROJECT_ID = (process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test').trim();

async function main() {
  let testing;
  try {
    testing = await import('@firebase/rules-unit-testing');
  } catch {
    console.error('ERROR: falta @firebase/rules-unit-testing. Ejecuta tras npm install.');
    process.exit(2);
  }
  const { initializeTestEnvironment, assertFails, assertSucceeds } = testing;
  const host = process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] || '127.0.0.1';
  const port = Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] || 8080);

  const seed = async (ctx) => {
    const db = ctx.firestore();
    await db.doc('cuentas/ug-legacy').set({ uid: 'ug-legacy', personaId: 'pers-legacy', rol: 'USUARIO', tipoServicio: 'GUARDIA', activo: true });
    await db.doc('cuentas/us-legacy').set({ uid: 'us-legacy', personaId: 'pers-us-legacy', rol: 'USUARIO', tipoServicio: 'US', activo: true });
    await db.doc('cuentas/admin-legacy').set({ uid: 'admin-legacy', rol: 'ADMIN', tipoServicio: 'GUARDIA', activo: true });
    // Cuenta suspendida SIN constancia v4 (la suspensión debe bastar para bloquear)
    await db.doc('cuentas/ug-susp-sin-aviso').set({ uid: 'ug-susp-sin-aviso', personaId: 'pers-susp-legacy', rol: 'USUARIO', tipoServicio: 'GUARDIA', activo: true, accesoSuspendido: true });
    await db.doc('personas/pers-legacy').set({ id: 'pers-legacy', alias: 'AnonUG', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true });
    await db.doc('personas/pers-us-legacy').set({ id: 'pers-us-legacy', alias: 'AnonUS', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true });
    await db.doc('cuadrantes/cuad-ug').set({ id: 'cuad-ug', tipoServicio: 'GUARDIA', grupo: 'U.G.' });
    await db.doc('cuadrantes/cuad-us').set({ id: 'cuad-us', tipoServicio: 'US', grupo: 'US_SEGURIDAD' });
    await db.doc('solicitudes_cambio/sol-ug').set({
      id: 'sol-ug', tipoServicio: 'GUARDIA', solicitanteGrupo: 'U.G.',
      solicitantePersonaId: 'pers-legacy', destinatarioPersonaId: 'pers-dest',
      estado: 'PENDIENTE_COMPAÑERO',
    });
    // SIN NADA en /aceptaciones_proteccion_datos (nadie registró v4 tras la reversión)
  };

  const clearAll = async () => {
    await fetch(`http://${host}:${port}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
  };

  let checks = 0;
  const ok = (name) => { checks += 1; console.log(`  [PASS] ${name}`); };
  const assertOk = async (promise, name) => { await assertSucceeds(promise); ok(name); };
  const assertDenied = async (promise, name) => { await assertFails(promise); ok(name); };

  // ============ FASE A — reglas con gate v4 (copia exacta de main, pre-corrección) ============
  console.log('\nFASE A (reglas de main, gate v4): reproducción del bloqueo de producción...');
  const preFixEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: fs.readFileSync(PRE_FIX_RULES, 'utf8'), host, port },
  });
  await clearAll();
  await preFixEnv.withSecurityRulesDisabled(seed);
  const preUg = preFixEnv.authenticatedContext('ug-legacy', { rol: 'USUARIO' }).firestore();
  const preAdmin = preFixEnv.authenticatedContext('admin-legacy', { rol: 'ADMIN' }).firestore();
  await assertDenied(preUg.doc('cuadrantes/cuad-ug').get(), 'A1 UG sin constancia v4 NO lee cuadrante U.G. (síntoma "app vacía")');
  await assertDenied(preUg.doc('personas/pers-legacy').get(), 'A2 UG sin constancia v4 NO lee su propia ficha de personas');
  await assertDenied(preAdmin.collection('cuentas').get(), 'A3 ADMIN sin constancia v4 NO lista cuentas (síntoma "solo mi cuenta")');
  await assertDenied(preAdmin.doc('cuadrantes/cuad-ug').get(), 'A4 ADMIN sin constancia v4 NO lee cuadrantes');
  await assertSucceeds(preUg.doc('cuentas/ug-legacy').get(), 'A5 propia cuenta legible incluso sin constancia (única vía que quedaba)');
  await preFixEnv.cleanup();

  // ============ FASE B — reglas corregidas (rama de trabajo) ============
  console.log('\nFASE B (corrección Opción B): acceso legítimo restaurado, controles intactos...');
  await clearAll();
  const fixEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: fs.readFileSync(CURRENT_RULES, 'utf8'), host, port },
  });
  await fixEnv.withSecurityRulesDisabled(seed);
  const ug = fixEnv.authenticatedContext('ug-legacy', { rol: 'USUARIO' }).firestore();
  const us = fixEnv.authenticatedContext('us-legacy', { rol: 'USUARIO' }).firestore();
  const admin = fixEnv.authenticatedContext('admin-legacy', { rol: 'ADMIN' }).firestore();
  const susp = fixEnv.authenticatedContext('ug-susp-sin-aviso', { rol: 'USUARIO', activo: true }).firestore();
  const anon = fixEnv.unauthenticatedContext().firestore();

  // Acceso operativo restaurado (cuenta activa, sin constancia v4)
  await assertOk(ug.doc('cuadrantes/cuad-ug').get(), 'B1 UG sin constancia v4 lee cuadrante U.G.');
  await assertOk(ug.doc('personas/pers-legacy').get(), 'B2 UG sin constancia v4 lee su propia ficha');
  await assertOk(ug.collection('solicitudes_cambio').where('tipoServicio', '==', 'GUARDIA').get(), 'B3 UG consulta solicitudes U.G.');
  await assertOk(admin.collection('cuentas').get(), 'B4 ADMIN lista cuentas (gestión de usuarios restaurada)');
  await assertOk(admin.doc('cuadrantes/cuad-ug').get(), 'B5 ADMIN lee cuadrantes');
  await assertOk(admin.doc('cuadrantes/cuad-us').get(), 'B6 ADMIN lee cuadrantes U.S. (rol administrativo)');

  // Aislamiento U.G. / U.S. intacto
  await assertDenied(ug.doc('cuadrantes/cuad-us').get(), 'B7 UG NO lee cuadrante U.S.');
  await assertDenied(us.doc('cuadrantes/cuad-ug').get(), 'B8 U.S. NO lee cuadrante U.G.');
  await assertDenied(ug.collection('solicitudes_cambio').where('tipoServicio', '==', 'US').get(), 'B9 UG NO lista solicitudes U.S.');

  // Suspensión individual intacta aunque no haya constancia v4
  await assertDenied(susp.doc('cuadrantes/cuad-ug').get(), 'B10 Cuenta SUSPENDIDA sin v4 NO lee cuadrantes');
  await assertDenied(susp.doc('personas/pers-susp-legacy').get(), 'B11 Cuenta SUSPENDIDA sin v4 NO lee personas');
  await assertOk(susp.doc('cuentas/ug-susp-sin-aviso').get(), 'B12 Suspendida puede leer su propia cuenta (para informar del estado)');

  // Controles de acceso ajenos, anonimato y rutas desconocidas
  await assertDenied(ug.doc('cuentas/us-legacy').get(), 'B13 UG NO lee cuentas ajenas');
  await assertDenied(ug.collection('cuentas').get(), 'B14 UG NO lista cuentas');
  await assertDenied(anon.doc('cuadrantes/cuad-ug').get(), 'B15 Anónimo NO lee cuadrantes');
  await assertDenied(anon.collection('cuentas').get(), 'B16 Anónimo NO lista cuentas');
  await assertDenied(ug.doc('coleccion_inexistente/doc-x').get(), 'B17 Ruta desconocida -> default-deny');

  await fixEnv.cleanup();
  console.log(`\n[PASS] Opción B: ${checks} comprobaciones superadas (FASE A reproducía el fallo; FASE B lo corrige sin abrir controles).`);
}

main().catch((err) => {
  console.error('[FAIL] Opción B regresión:', err);
  process.exit(1);
});

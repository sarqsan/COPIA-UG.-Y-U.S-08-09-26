/**
 * SUITE DE EMULADOR — FIRESTORE RULES EN MODO MANTENIMIENTO (MODALIDAD 2)
 *
 * Ejecutar con emulador oficial:
 *   firebase emulators:exec --config firebase.emulator.json --project demo-ug-us-rules-test \
 *     --only firestore "node tests/firestore.maintenance.emulator.test.mjs"
 *
 * Verifica sobre el motor real de reglas:
 * - ADMIN conserva sus permisos normales, incluidas escrituras operativas.
 * - Usuarios y anónimos no acceden a datos operativos; excepciones mínimas de sesión.
 * - El acceso anónimo sigue bloqueado.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '..');
const MAINTENANCE_RULES_PATH = path.join(REPO_ROOT, 'firestore.maintenance.rules');

async function main() {
  let testing;
  try {
    testing = await import('@firebase/rules-unit-testing');
  } catch {
    console.error(
      'ERROR: Instala @firebase/rules-unit-testing y ejecuta con firebase emulators:exec --only firestore.'
    );
    process.exit(2);
  }

  const {
    initializeTestEnvironment,
    assertFails: rawAssertFails,
    assertSucceeds: rawAssertSucceeds,
  } = testing;

  let checkIndex = 0;
  let currentSection = 'init';
  const section = (name) => {
    currentSection = name;
  };
  const assertSucceeds = async (promise) => {
    const idx = ++checkIndex;
    try {
      return await rawAssertSucceeds(promise);
    } catch (err) {
      const detail = String(err?.message || err).replace(/\s+/g, ' ').slice(0, 320);
      throw new Error(`[CHECK #${idx} assertSucceeds FAILED in "${currentSection}"] ${detail}`);
    }
  };
  const assertFails = async (promise) => {
    const idx = ++checkIndex;
    try {
      return await rawAssertFails(promise);
    } catch (err) {
      const detail = String(err?.message || err).replace(/\s+/g, ' ').slice(0, 320);
      throw new Error(`[CHECK #${idx} assertFails FAILED in "${currentSection}"] ${detail}`);
    }
  };

  const testEnv = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test',
    firestore: {
      rules: fs.readFileSync(MAINTENANCE_RULES_PATH, 'utf8'),
      host: process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] || '127.0.0.1',
      port: Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] || 8080),
    },
  });

  try {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('cuentas/maint-admin').set({
        uid: 'maint-admin',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('auth_links/maint-linked-admin').set({
        firebaseUid: 'maint-linked-admin', cuentaUid: 'maint-admin',
      });
      await db.doc('cuentas/maint-disabled-admin').set({
        uid: 'maint-disabled-admin', rol: 'ADMIN', tipoServicio: 'GUARDIA', activo: false,
      });
      await db.doc('cuentas/maint-ug').set({
        uid: 'maint-ug',
        personaId: 'maint-pers-ug',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('personas/maint-pers-ug').set({
        id: 'maint-pers-ug',
        alias: 'MantenimientoUG',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('cuadrantes/maint-cuad-ug').set({
        id: 'maint-cuad-ug',
        tipoServicio: 'GUARDIA',
        grupo: 'U.G.',
      });
      await db.doc('patrullas/maint-pat-ug').set({
        id: 'maint-pat-ug',
        personaId: 'maint-pers-ug',
        tipoServicio: 'GUARDIA',
      });
      await db.doc('configuracion_sistema/mantenimiento').set({
        enabled: true,
        motivo: 'Prueba sintética de sólo lectura',
      });
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    const adminDb = testEnv
      .authenticatedContext('maint-admin', { rol: 'ADMIN', activo: true })
      .firestore();
    const userDb = testEnv
      .authenticatedContext('maint-ug', { rol: 'USUARIO', activo: true })
      .firestore();
    const linkedAdminDb = testEnv.authenticatedContext('maint-linked-admin').firestore();
    const disabledAdminDb = testEnv.authenticatedContext('maint-disabled-admin', { rol: 'ADMIN' }).firestore();

    section('1. lecturas conservadas');
    await assertSucceeds(adminDb.doc('cuadrantes/maint-cuad-ug').get());
    await assertSucceeds(adminDb.doc('patrullas/maint-pat-ug').get());
    await assertSucceeds(adminDb.doc('cuentas/maint-ug').get());
    await assertSucceeds(adminDb.doc('personas/maint-pers-ug').get());
    await assertSucceeds(adminDb.doc('configuracion_sistema/mantenimiento').get());
    await assertFails(userDb.doc('cuadrantes/maint-cuad-ug').get());
    await assertFails(userDb.doc('patrullas/maint-pat-ug').get());
    await assertSucceeds(userDb.doc('cuentas/maint-ug').get());
    await assertFails(userDb.doc('personas/maint-pers-ug').get());

    section('2. anónimo sigue bloqueado');
    await assertFails(anonDb.doc('cuadrantes/maint-cuad-ug').get());
    await assertFails(anonDb.doc('cuentas/maint-ug').get());

    section('3. ADMIN opera respetando las reglas normales');
    await assertSucceeds(adminDb.doc('cuadrantes/maint-cuad-ug').update({ grupo: 'U.G.' }));
    await assertSucceeds(adminDb.doc('cuadrantes/maint-cuad-ug/servicios/maint-serv').set({ id: 'maint-serv' }));
    await assertSucceeds(adminDb.doc('patrullas/maint-pat-ug').update({ personaId: 'maint-pers-ug' }));
    await assertSucceeds(linkedAdminDb.doc('cuadrantes/maint-cuad-ug').get());
    await assertSucceeds(linkedAdminDb.doc('patrullas/maint-pat-ug').update({ personaId: 'maint-pers-ug' }));
    await assertFails(disabledAdminDb.doc('cuadrantes/maint-cuad-ug').get());
    await assertFails(disabledAdminDb.doc('patrullas/maint-pat-ug').update({ personaId: 'otro' }));
    await assertSucceeds(adminDb.doc('cuentas/maint-ug').update({ activo: true }));
    await assertSucceeds(adminDb.doc('personas/maint-pers-ug').update({ activo: true }));
    await assertSucceeds(adminDb.doc('configuracion_sistema/mantenimiento').set({ enabled: true }));
    await assertSucceeds(adminDb.doc('respaldos_sistema/maint-bkp').set({
      id: 'maint-bkp', tipoServicio: 'GUARDIA', tipo: 'MANUAL',
    }));
    // Las restricciones de integridad originales siguen vigentes para ADMIN.
    await assertFails(adminDb.doc('cuadrantes/maint-cuad-ug').delete());
    await assertFails(adminDb.doc('patrullas/maint-pat-ug').delete());
    await assertFails(adminDb.doc('cuentas/maint-ug').delete());

    section('4. sesión y autenticación técnica permitidas');
    await assertSucceeds(
      userDb.doc('cuentas/maint-ug').update({ ultimoAcceso: '2026-12-03T00:00:00.000Z' })
    );
    await assertSucceeds(
      userDb.doc('cuentas/maint-ug').update({ tokenValidAfter: 1893456000, requiereCambioCredenciales: false })
    );
    await assertFails(
      userDb.doc('cuentas/maint-ug/fcmTokens/tok-maint').set({
        uid: 'maint-ug',
        token: 'token-sintetico-mantenimiento',
      })
    );
    await assertFails(
      userDb.doc('cuentas/maint-ug/fcmTokens/tok-maint').delete()
    );
    await assertSucceeds(userDb.doc('aceptaciones_proteccion_datos/maint-ug').get());
    await assertFails(userDb.doc('aceptaciones_proteccion_datos/maint-admin').get());
    await assertSucceeds(userDb.doc('cuentas/maint-ug/sesiones_revocadas/hash-maint').get());
    await assertSucceeds(
      userDb.doc('cuentas/maint-ug/sesiones_revocadas/hash-maint').set({
        tokenHash: 'hash-maint',
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    );
    await assertFails(
      userDb.doc('cuentas/maint-ug/rate_limits/login').set({
        bucketKey: 'login',
        bucket: 'login',
        count: 1,
        resetAtMs: Date.now() + 120000,
      })
    );
    await assertSucceeds(
      adminDb.doc('auditLogs/maint-log').set({
        adminUid: 'maint-admin',
        adminNombre: 'ADMIN',
        accion: 'PRUEBA_MANTENIMIENTO',
        detalles: 'Verificación técnica sintética de sólo lectura operativa',
        timestamp: '2026-12-03T00:00:00.000Z',
      })
    );

    section('5. escrituras operativas y elevación de privilegios denegadas');
    await assertFails(
      userDb.doc('cuentas/maint-ug').update({ rol: 'ADMIN' })
    );
    await assertFails(
      userDb.doc('cuentas/maint-ug').update({ activo: false })
    );
    await assertFails(
      userDb.doc('cuentas/maint-ug').update({ personaId: 'otra-persona' })
    );
    await assertFails(
      userDb.doc('aceptaciones_proteccion_datos/maint-ug').set({
        uid: 'maint-ug',
        version: '2026-12-02-v5',
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-12-03T00:00:00.000Z',
      })
    );
    await assertFails(
      userDb.doc('cuadrantes/maint-cuad-ug/servicios/maint-serv').set({
        id: 'maint-serv',
        tipoServicio: 'GUARDIA',
      })
    );
    await assertFails(
      userDb.doc('notificaciones/maint-notif').set({
        id: 'maint-notif',
        tipoServicio: 'GUARDIA',
        titulo: 'Prueba',
        mensaje: 'No debe escribirse',
      })
    );
    await assertFails(
      userDb.doc('propuestas_alias/maint-prop').set({
        uid: 'maint-ug',
        estado: 'PENDIENTE_REVISION',
        aliasPropuesto: 'NoPermitido',
        fechaSolicitud: '2026-12-03T00:00:00.000Z',
      })
    );

    console.log(
      `[PASS] Reglas de mantenimiento verificadas: ADMIN operativo, usuarios y anónimos bloqueados (${checkIndex} aserciones).`
    );
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error('[FAIL] Error en suite de reglas de mantenimiento:', err);
  process.exit(1);
});

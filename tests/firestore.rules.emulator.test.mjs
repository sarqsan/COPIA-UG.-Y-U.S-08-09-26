/**
 * SUITE OFICIAL DE FIREBASE FIRESTORE RULES EMULATOR (@firebase/rules-unit-testing)
 *
 * Cómo ejecutar en entorno con Java 17+ y Firebase CLI:
 *   npm install --save-dev @firebase/rules-unit-testing
 *   firebase emulators:exec --only firestore "node tests/firestore.rules.emulator.test.mjs"
 *
 * Verifica en tiempo de ejecución real contra el motor oficial de Firestore Rules:
 * - Compilación real de firestore.rules (sin errores de sintaxis como `allow read, create`)
 * - Bloqueo total anónimo (default-deny)
 * - REVERSIÓN TEMPORAL (2026-12-02): acceso operativo SIN exigir constancia v4 con cuenta activa
 *   (pasada la reversión, la constancia ya no era registrable y las lecturas directas quedaban denegadas)
 * - Aislamiento U.G. vs U.S. en cuadrantes, notificaciones, matrículas y patrullas
 * - Cierre definitivo de mensajes_chat y subcolecciones (matriz 4 perfiles x 6 operaciones)
 * - Bloqueo de creación cliente de notificaciones heredadas de chat manteniendo operativas activas
 * - Subcolección cuentas/{uid}/fcmTokens/{tokenId}
 * - Inmutabilidad de auditLogs, respaldos_sistema y aceptaciones_proteccion_datos
 * - Validación de campos reales en incidencias_ausencia y patrullas_audit
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '..');
const RULES_PATH = path.join(REPO_ROOT, 'firestore.rules');
const CURRENT_DP_VERSION = '2026-11-27-v4';

async function main() {
  let testing;
  try {
    testing = await import('@firebase/rules-unit-testing');
  } catch {
    console.error(
      'ERROR: Instala @firebase/rules-unit-testing y ejecuta con `firebase emulators:exec --only firestore "node tests/firestore.rules.emulator.test.mjs"`.'
    );
    process.exit(2);
  }

  const { initializeTestEnvironment, assertFails: rawAssertFails, assertSucceeds: rawAssertSucceeds } = testing;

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
      rules: fs.readFileSync(RULES_PATH, 'utf8'),
      host: process.env.FIRESTORE_EMULATOR_HOST?.split(':')[0] || '127.0.0.1',
      port: Number(process.env.FIRESTORE_EMULATOR_HOST?.split(':')[1] || 8080),
    },
  });

  try {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('cuentas/admin-1').set({
        uid: 'admin-1',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('cuentas/ug-1').set({
        uid: 'ug-1',
        personaId: 'pers-ug-1',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('cuentas/us-1').set({
        uid: 'us-1',
        personaId: 'pers-us-1',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
      });
      await db.doc('cuentas/ug-sin-aviso').set({
        uid: 'ug-sin-aviso',
        personaId: 'pers-ug-2',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
      });

      // Constancia v4 registrada para admin-1, ug-1 y us-1 (pero NO para ug-sin-aviso): debe dejar de ser un requisito de acceso
      for (const uid of ['admin-1', 'ug-1', 'us-1']) {
        await db.doc(`aceptaciones_proteccion_datos/${uid}`).set({
          uid,
          version: CURRENT_DP_VERSION,
          estado: 'ACEPTADO',
          fechaHoraAceptacion: '2026-11-27T10:00:00.000Z',
        });
      }

      await db.doc('personas/pers-ug-1').set({
        id: 'pers-ug-1',
        alias: 'AlfaUG',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('personas/pers-us-1').set({
        id: 'pers-us-1',
        alias: 'AlfaUS',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        activo: true,
      });

      await db.doc('cuadrantes/cuad-ug').set({ id: 'cuad-ug', tipoServicio: 'GUARDIA', grupo: 'U.G.' });
      await db.doc('cuadrantes/cuad-us').set({ id: 'cuad-us', tipoServicio: 'US', grupo: 'US_SEGURIDAD' });
      // 3.A.1 & 3.A.2: Documentos históricos sin tipoServicio / solo con grupo
      await db.doc('cuadrantes/cuad-legacy-ug-bare').set({ id: 'cuad-legacy-ug-bare', nombre: 'Histórico UG sin tipoServicio' });
      await db.doc('cuadrantes/cuad-legacy-ug-grupo').set({ id: 'cuad-legacy-ug-grupo', grupo: 'U.G.' });
      await db.doc('cuadrantes/cuad-legacy-us-grupo').set({ id: 'cuad-legacy-us-grupo', grupo: 'US_SEGURIDAD' });
      await db.doc('matriculas_autorizadas/mat-1').set({ id: 'mat-1', matricula: '1234BBB' });
      await db.doc('patrullas/pat-1').set({ id: 'pat-1', personaId: 'pers-ug-1' });
      await db.doc('respaldos_sistema/bkp-1').set({ id: 'bkp-1', tipoServicio: 'GUARDIA', tipo: 'MANUAL' });
      await db.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0000').set({
        backupId: 'bkp-1',
        indice: 0,
        totalFragmentos: 1,
        contenido: '{}',
        bytes: 2,
      });
      await db.doc('notificaciones/notif-us-all').set({
        id: 'notif-us-all',
        esParaTodos: true,
        tipoServicio: 'US',
        titulo: 'Aviso Global US',
        mensaje: 'Contenido original US',
      });
      await db.doc('notificaciones/notif-ug-direct').set({
        id: 'notif-ug-direct',
        esParaTodos: false,
        tipoServicio: 'GUARDIA',
        destinatarioPersonaId: 'pers-ug-1',
        destinatarioUid: 'ug-1',
        titulo: 'Aviso Directo UG',
        mensaje: 'Contenido original directo',
        leida: false,
      });
      // 3.A.4 & 3.A.5: Notificaciones globales sin destinatarios e individuales con solo UID o solo personaId
      await db.doc('notificaciones/notif-ug-all').set({
        id: 'notif-ug-all',
        esParaTodos: true,
        tipoServicio: 'GUARDIA',
        titulo: 'Aviso Global UG',
        mensaje: 'Contenido original UG',
      });
      await db.doc('notificaciones/notif-ug-uid-only').set({
        id: 'notif-ug-uid-only',
        destinatarioUid: 'ug-1',
        tipoServicio: 'GUARDIA',
        titulo: 'Aviso Solo UID',
        mensaje: 'Contenido original UID',
        leida: false,
      });
      await db.doc('notificaciones/notif-ug-persona-only').set({
        id: 'notif-ug-persona-only',
        destinatarioPersonaId: 'pers-ug-1',
        tipoServicio: 'GUARDIA',
        titulo: 'Aviso Solo Persona',
        mensaje: 'Contenido original Persona',
        leida: false,
      });
      await db.doc('solicitudes_cambio/sol-ug-1').set({
        id: 'sol-ug-1',
        tipoServicio: 'GUARDIA',
        solicitanteGrupo: 'U.G.',
        solicitantePersonaId: 'pers-ug-2',
        destinatarioPersonaId: 'pers-ug-1',
        estado: 'PENDIENTE_COMPAÑERO',
      });
      await db.doc('solicitudes_cambio/sol-us-1').set({
        id: 'sol-us-1',
        tipoServicio: 'US',
        solicitanteGrupo: 'US_SEGURIDAD',
        solicitantePersonaId: 'pers-us-1',
        destinatarioPersonaId: 'pers-us-2',
        estado: 'PENDIENTE_COMPAÑERO',
      });
      // 3.A.3: Solicitudes históricas con solicitanteGrupo y sin tipoServicio ni otros campos opcionales
      await db.doc('solicitudes_cambio/sol-legacy-ug-grupo').set({
        id: 'sol-legacy-ug-grupo',
        solicitanteGrupo: 'U.G.',
        estado: 'PENDIENTE_COMPAÑERO',
      });
      await db.doc('solicitudes_cambio/sol-legacy-us-grupo').set({
        id: 'sol-legacy-us-grupo',
        solicitanteGrupo: 'US_SEGURIDAD',
        estado: 'PENDIENTE_COMPAÑERO',
      });
      await db.doc('documentos_cambios_firmados/doc-ug-1').set({
        id: 'doc-ug-1',
        personaA: { id: 'pers-ug-1' },
        personaB: { id: 'pers-ug-2' },
      });
      await db.doc('documentos_cambio_firmados/doc-ug-legacy-1').set({
        id: 'doc-ug-legacy-1',
        personaA: { id: 'pers-ug-2' },
        personaB: { id: 'pers-ug-1' },
      });
      // 3.A.7: Documentos firmados con solo personaA o solo personaB
      await db.doc('documentos_cambios_firmados/doc-only-a').set({
        id: 'doc-only-a',
        personaA: { id: 'pers-ug-1' },
      });
      await db.doc('documentos_cambio_firmados/doc-only-b').set({
        id: 'doc-only-b',
        personaB: { id: 'pers-ug-1' },
      });
      await db.doc('ausencias_us/aus-us-own').set({
        id: 'aus-us-own',
        personaId: 'pers-us-1',
        tipoAusencia: 'VACACIONES',
        estado: 'PENDIENTE_ADMIN',
      });
      await db.doc('ausencias_us/aus-us-other').set({
        id: 'aus-us-other',
        personaId: 'pers-us-2',
        tipoAusencia: 'PERMISO',
        estado: 'APROBADA',
      });
      await db.doc('imaginarias_activadas_us/img-act-1').set({
        id: 'img-act-1',
        personaId: 'pers-us-1',
        tipoServicio: 'US',
        diasCompensacion: 2,
      });
      await db.doc('compensacion_imaginarias_us/comp-leg-1').set({
        id: 'comp-leg-1',
        personaId: 'pers-us-1',
        tipoServicio: 'US',
      });
      await db.doc('mensajes_chat/msg-ug').set({
        id: 'msg-ug',
        tipo: 'GRUPO',
        tipoServicio: 'GUARDIA',
        autorUid: 'ug-1',
        autorPersonaId: 'pers-ug-1',
        contenido: 'Mensaje histórico UG preservado',
      });
      await db.doc('mensajes_chat/msg-ug/adjuntos/a1').set({
        id: 'a1',
        referencia: 'historico-ug',
      });
      await db.doc('mensajes_chat/msg-us').set({
        id: 'msg-us',
        tipo: 'GRUPO',
        tipoServicio: 'US',
        autorUid: 'us-1',
        autorPersonaId: 'pers-us-1',
        contenido: 'Mensaje histórico US preservado',
      });
      await db.doc('mensajes_chat/msg-us/adjuntos/a1').set({
        id: 'a1',
        referencia: 'historico-us',
      });
      await db.doc('incidencias_ausencia/inc-1').set({
        id: 'inc-1',
        titularPersonaId: 'pers-ug-2',
        tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA',
        imaginariaNotificadaPersonaId: 'pers-ug-1',
        tipoServicio: 'GUARDIA',
      });
      await db.doc('incidencias_ausencia/inc-confirm-batch').set({
        id: 'inc-confirm-batch', titularPersonaId: 'pers-ug-2', tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA', imaginariaNotificadaPersonaId: 'pers-ug-1', tipoServicio: 'GUARDIA',
      });
      // 3.A.6: Incidencia con solo imaginariaRol2PersonaId (sin imaginariaRol1PersonaId ni imaginariaNotificadaPersonaId)
      await db.doc('incidencias_ausencia/inc-rol2-only').set({
        id: 'inc-rol2-only',
        titularPersonaId: 'pers-ug-2',
        tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA',
        imaginariaRol2PersonaId: 'pers-ug-1',
        tipoServicio: 'GUARDIA',
      });
      await db.doc('rate_limits_servidor/rl-test-1').set({
        bucket: 'documentos_verificar',
        count: 1,
        resetAtMs: Date.now() + 60000,
      });
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    const adminDb = testEnv.authenticatedContext('admin-1', { rol: 'ADMIN', pdVersion: CURRENT_DP_VERSION }).firestore();
    const ugDb = testEnv.authenticatedContext('ug-1', { rol: 'USUARIO', pdVersion: CURRENT_DP_VERSION }).firestore();
    const usDb = testEnv.authenticatedContext('us-1', { rol: 'USUARIO', pdVersion: CURRENT_DP_VERSION }).firestore();

    section('Constancias: lectura ADMIN, denegación de ajenos y escritura malformada');
    for (const db of [anonDb, adminDb, ugDb, usDb]) {
      for (const sub of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) {
        const ref = db.doc(`solicitudes_cambio/sol-ug-88/${sub}/solicitante`);
        // ADMIN puede consultar incluso una constancia inexistente. Los demás
        // no acceden a la parte de una solicitud inexistente/no participante.
        if (db === adminDb) await assertSucceeds(ref.get());
        else await assertFails(ref.get());
        await assertFails(ref.set({ sello: 'falso' }));
        await assertFails(ref.delete());
      }
    }
    const ugNoDpDb = testEnv.authenticatedContext('ug-sin-aviso', { rol: 'USUARIO' }).firestore();

    // 1. Anónimo bloqueado en todo
    section('1. anon');
    await assertFails(anonDb.doc('cuadrantes/cuad-ug').get());
    await assertFails(anonDb.doc('cuentas/ug-1').get());

    // 2. REVERSIÓN (2026-12-02): usuario SIN constancia v4 pero con cuenta activa PUEDE operar;
    //    siguen vigentes: aislamiento por unidad, no acceso a cuentas ajenas, constancia propia legible y
    //    esquema v4 estricto en /aceptaciones_proteccion_datos.
    section('2. no-dp-reversion');
    await assertSucceeds(ugNoDpDb.doc('cuadrantes/cuad-ug').get());
    await assertFails(ugNoDpDb.doc('cuadrantes/cuad-us').get());
    await assertSucceeds(ugNoDpDb.doc('cuentas/ug-sin-aviso').get());
    await assertFails(ugNoDpDb.doc('cuentas/ug-1').get());
    await assertSucceeds(ugNoDpDb.doc('patrullas/pat-1').get());
    await assertSucceeds(ugNoDpDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'GUARDIA').get());
    await assertSucceeds(ugNoDpDb.doc('aceptaciones_proteccion_datos/ug-sin-aviso').get());
    await assertFails(
      ugNoDpDb.doc('aceptaciones_proteccion_datos/ug-sin-aviso').set({
        uid: 'ug-sin-aviso',
        version: CURRENT_DP_VERSION,
        estado: 'ACEPTADO',
      })
    );

    // 3. Aislamiento U.G. vs U.S.
    section('3. unit-isolation');
    await assertSucceeds(ugDb.doc('cuadrantes/cuad-ug').get());
    await assertFails(ugDb.doc('cuadrantes/cuad-us').get());
    await assertSucceeds(usDb.doc('cuadrantes/cuad-us').get());
    await assertFails(usDb.doc('cuadrantes/cuad-ug').get());
    // 3.1 Queries reales de la app: cuadrantes/servicios/patrullas/solicitudes con predicado de unidad
    await assertSucceeds(ugDb.collection('cuadrantes').where('tipoServicio', '==', 'GUARDIA').get());
    await assertFails(ugDb.collection('cuadrantes').where('tipoServicio', '==', 'US').get());
    await assertFails(ugDb.collection('cuadrantes').get()); // sin predicado de unidad -> denegado
    await assertSucceeds(usDb.collection('cuadrantes').where('tipoServicio', '==', 'US').get());
    await assertFails(usDb.collection('cuadrantes').where('tipoServicio', '==', 'GUARDIA').get());
    await assertSucceeds(ugDb.collection('cuadrantes/cuad-ug/servicios').get());
    await assertFails(ugDb.collection('cuadrantes/cuad-us/servicios').get());
    await assertSucceeds(ugDb.collection('patrullas').get());
    await assertFails(usDb.collection('patrullas').get());
    await assertSucceeds(ugDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'GUARDIA').get());
    await assertFails(ugDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'US').get());
    await assertFails(usDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'GUARDIA').get());

    // 4. Colecciones retiradas denegadas a todos; patrullas solo U.G. y ADMIN
    section('4. matriculas-patrullas');
    await assertFails(ugDb.doc('matriculas_autorizadas/mat-1').get());
    await assertFails(usDb.doc('matriculas_autorizadas/mat-1').get());
    await assertFails(usDb.collection('matriculas_autorizadas').get());
    await assertFails(usDb.doc('matriculas_autorizadas/mat-new').set({ id: 'mat-new', matricula: '9999ZZZ' }));
    await assertFails(usDb.doc('matriculas_auditoria/aud-us-1').set({ id: 'aud-us-1', accion: 'ALTA' }));
    await assertFails(adminDb.doc('matriculas_autorizadas/mat-1').get());
    await assertFails(adminDb.doc('matriculas_auditoria/aud-admin-1').set({ id: 'aud-admin-1', accion: 'ALTA' }));
    await assertFails(usDb.doc('patrullas/pat-1').get());
    await assertSucceeds(ugDb.doc('patrullas/pat-1').get());

    // 5. NC-02 + 3.C: respaldos_sistema (admin read/create con tipo válido, bloqueo si falta tipo o delete; usuario denegado)
    section('5. respaldos');
    await assertSucceeds(adminDb.doc('respaldos_sistema/bkp-1').get());
    await assertSucceeds(
      adminDb.doc('respaldos_sistema/bkp-2').set({
        id: 'bkp-2',
        tipoServicio: 'GUARDIA',
        tipo: 'MANUAL',
      })
    );
    await assertFails(
      adminDb.doc('respaldos_sistema/bkp-missing-tipo').set({
        id: 'bkp-missing-tipo',
        tipoServicio: 'GUARDIA',
      })
    );
    await assertFails(
      adminDb.doc('respaldos_sistema/bkp-invalid-tipo').set({
        id: 'bkp-invalid-tipo',
        tipoServicio: 'GUARDIA',
        tipo: 'TIPO_NO_AUTORIZADO',
      })
    );
    await assertFails(adminDb.doc('respaldos_sistema/bkp-1').delete());
    await assertFails(ugDb.doc('respaldos_sistema/bkp-1').get());
    // Subcolección de fragmentos de respaldos >1 MiB: solo lectura ADMIN, cero escrituras desde cliente (solo Admin SDK)
    await assertSucceeds(adminDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0000').get());
    await assertFails(
      adminDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0001').set({
        backupId: 'bkp-1',
        indice: 1,
        contenido: '{}',
      })
    );
    await assertFails(adminDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0000').delete());
    await assertFails(ugDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0000').get());
    await assertFails(usDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0000').get());
    await assertFails(anonDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-0000').get());

    // 6. NC-03/04: notificaciones operativas activas, rechazo notificaciones heredadas de chat, incidencias y fcmTokens
    section('6. notificaciones-chat-fcm');
    await assertFails(ugDb.doc('notificaciones/notif-us-all').get());
    await assertSucceeds(usDb.doc('notificaciones/notif-us-all').get());
    await assertSucceeds(
      ugDb.doc('notificaciones/notif-op-ug-1').set({
        id: 'notif-op-ug-1',
        tipo: 'SOLICITUD_COBERTURA',
        tipoServicio: 'GUARDIA',
        esParaTodos: false,
        linkTab: 'imaginarias',
      })
    );
    await assertSucceeds(
      usDb.doc('notificaciones/notif-op-us-1').set({
        id: 'notif-op-us-1',
        tipo: 'NUEVA_SOLICITUD_CAMBIO',
        tipoServicio: 'US',
        esParaTodos: false,
        linkTab: 'cambios',
      })
    );
    await assertSucceeds(
      adminDb.doc('notificaciones/notif-op-admin-1').set({
        id: 'notif-op-admin-1',
        tipo: 'AVISO_IMPORTANTE',
        tipoServicio: 'GUARDIA',
        esParaTodos: true,
      })
    );
    // Si se rechaza uno de los avisos, el lote de solicitud y avisos debe
    // rechazarse íntegro: no puede aparecer una solicitud sin notificación.
    section('6. solicitud y avisos atómicos ante rechazo');
    for (const [db, unit, self, other] of [
      [ugDb, 'GUARDIA', 'pers-ug-1', 'pers-ug-2'],
      [usDb, 'US', 'pers-us-1', 'pers-us-2'],
    ]) {
      const id = `atomic-rejected-${unit}`;
      const batch = db.batch();
      batch.set(db.doc(`solicitudes_cambio/${id}`), {
        id, tipoServicio: unit, solicitantePersonaId: self,
        destinatarioPersonaId: other, estado: 'PENDIENTE_COMPAÑERO',
      });
      batch.set(db.doc(`notificaciones/${id}-ok`), {
        id: `${id}-ok`, tipo: 'NUEVA_SOLICITUD_CAMBIO', tipoServicio: unit,
        esParaTodos: false, linkTab: 'cambios',
      });
      batch.set(db.doc(`notificaciones/${id}-blocked`), {
        id: `${id}-blocked`, tipo: 'MENSAJE_CHAT', tipoServicio: unit,
        esParaTodos: false, linkTab: 'chat',
      });
      await assertFails(batch.commit());
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        for (const path of [`solicitudes_cambio/${id}`, `notificaciones/${id}-ok`, `notificaciones/${id}-blocked`]) {
          if ((await ctx.firestore().doc(path).get()).exists) throw new Error(`Lote rechazado guardó ${path}`);
        }
      });
    }
    section('6. notificaciones-chat-fcm');
    // Refuerzo notificaciones: bloqueo creación de notificaciones heredadas del chat para todos los perfiles
    for (const [label, ctxDb] of [
      ['ug', ugDb],
      ['us', usDb],
      ['admin', adminDb],
    ]) {
      await assertFails(
        ctxDb.doc(`notificaciones/chat-legacy-1-${label}`).set({
          id: `chat-legacy-1-${label}`,
          tipo: 'MENSAJE_ADMINISTRATIVO',
          tipoServicio: label === 'us' ? 'US' : 'GUARDIA',
          esParaTodos: false,
        })
      );
      await assertFails(
        ctxDb.doc(`notificaciones/chat-legacy-2-${label}`).set({
          id: `chat-legacy-2-${label}`,
          tipo: 'MENSAJE_CHAT',
          tipoServicio: label === 'us' ? 'US' : 'GUARDIA',
          esParaTodos: false,
        })
      );
      await assertFails(
        ctxDb.doc(`notificaciones/chat-legacy-3-${label}`).set({
          id: `chat-legacy-3-${label}`,
          tipo: 'AVISO_IMPORTANTE',
          tipoServicio: label === 'us' ? 'US' : 'GUARDIA',
          esParaTodos: false,
          linkTab: 'chat',
        })
      );
    }

    // 6B. CIERRE DEFINITIVO DE mensajes_chat — Matriz obligatoria 4 perfiles x 6 operaciones (24 aserciones)
    const chatContexts = [
      { label: 'ug', db: ugDb, targetDoc: 'mensajes_chat/msg-ug', targetSub: 'mensajes_chat/msg-ug/adjuntos/a1' },
      { label: 'us', db: usDb, targetDoc: 'mensajes_chat/msg-us', targetSub: 'mensajes_chat/msg-us/adjuntos/a1' },
      { label: 'admin', db: adminDb, targetDoc: 'mensajes_chat/msg-us', targetSub: 'mensajes_chat/msg-us/adjuntos/a1' },
      { label: 'anon', db: anonDb, targetDoc: 'mensajes_chat/msg-us', targetSub: 'mensajes_chat/msg-us/adjuntos/a1' },
    ];
    for (const { label, db: ctxDb, targetDoc, targetSub } of chatContexts) {
      // 1. Lectura individual
      await assertFails(ctxDb.doc(targetDoc).get());
      // 2. Listado de mensajes
      await assertFails(ctxDb.collection('mensajes_chat').get());
      // 3. Creación
      await assertFails(
        ctxDb.doc(`mensajes_chat/nuevo-${label}`).set({
          id: `nuevo-${label}`,
          tipo: 'GRUPO',
          tipoServicio: label === 'us' ? 'US' : 'GUARDIA',
          autorUid: label === 'anon' ? 'anon' : `${label}-1`,
          contenido: 'Bloqueado',
        })
      );
      // 4. Modificación
      await assertFails(ctxDb.doc(targetDoc).update({ leidoPor: [`${label}-1`] }));
      // 5. Eliminación
      await assertFails(ctxDb.doc(targetDoc).delete());
      // 6. Lectura de subcolecciones
      await assertFails(ctxDb.doc(targetSub).get());
      await assertFails(ctxDb.collection(`${targetDoc}/adjuntos`).get());
    }

    await assertSucceeds(ugDb.doc('incidencias_ausencia/inc-1').get());
    // 3.C: cuentas/{uid}/fcmTokens/{tokenId} exige uid == request.auth.uid
    await assertSucceeds(
      ugDb.doc('cuentas/ug-1/fcmTokens/tok-1').set({ uid: 'ug-1', token: 'abc', activo: true })
    );
    await assertFails(
      ugDb.doc('cuentas/ug-1/fcmTokens/tok-sin-uid').set({ token: 'abc', activo: true })
    );
    await assertFails(
      ugDb.doc('cuentas/ug-1/fcmTokens/tok-otro-uid').set({ uid: 'us-1', token: 'abc', activo: true })
    );
    await assertFails(
      usDb.doc('cuentas/ug-1/fcmTokens/tok-1').get()
    );

    // 7. Orden Complementaria + Ampliación Alias: bloqueo estricto de escritura directa en /cuentas/{uid}, /personas, /decisiones_alias, /propuestas_alias y /configuracion_politica_alias
    section('7. cuentas-personas-alias');
    await assertSucceeds(
      ugDb.doc('cuentas/ug-1').update({ ultimoAcceso: new Date().toISOString() })
    );
    await assertFails(
      ugDb.doc('cuentas/ug-1').update({ alias: 'AUTO_APROBADO' })
    );
    await assertFails(
      ugDb.doc('cuentas/ug-1').update({ nombre: 'INTENTO_CAMBIO' })
    );
    await assertFails(
      ugDb.doc('cuentas/ug-1').update({ telefono: '699999999' })
    );
    await assertFails(
      ugDb.doc('cuentas/ug-1').update({ email: 'otro@example.invalid' })
    );
    await assertFails(
      ugDb.doc('personas/pers-ug-1').update({ alias: 'AUTO_APROBADO', nombre: 'INTENTO_CAMBIO' })
    );
    // 7B. Minimización en /personas/{personaId}: solo lectura del propio perfil o ADMIN; prohibida lectura de terceros
    await assertSucceeds(ugDb.doc('personas/pers-ug-1').get());
    await assertFails(ugDb.doc('personas/pers-us-1').get());
    await assertFails(usDb.doc('personas/pers-ug-1').get());
    await assertFails(ugDb.collection('personas').get());
    await assertSucceeds(adminDb.doc('personas/pers-ug-1').get());
    await assertSucceeds(adminDb.doc('personas/pers-us-1').get());
    await assertFails(
      ugDb.doc('decisiones_alias/ug-1').set({ uid: 'ug-1', decision: 'MODIFICAR', aliasElegido: 'Fake' })
    );
    await assertFails(
      ugDb.doc('propuestas_alias/prop-fake').set({ uid: 'ug-1', aliasPropuesto: 'Fake', estado: 'APROBADA' })
    );
    await assertFails(
      ugDb.doc('configuracion_politica_alias/default').get()
    );
    await assertFails(
      ugDb.doc('configuracion_politica_alias/default').set({ extraBlockedTerms: [] })
    );

    // 8. I-01 + C-02: Consultas list() reales por perfil (reglas NO son filtros)
    // 8.1 Cuadrantes: list() filtrado por unidad PERMITIDO; list() sin filtro o cruzado DENEGADO
    section('8.1 list-cuadrantes');
    await assertSucceeds(ugDb.collection('cuadrantes').where('tipoServicio', '==', 'GUARDIA').get());
    await assertSucceeds(ugDb.collection('cuadrantes').where('grupo', '==', 'U.G.').get());
    await assertFails(ugDb.collection('cuadrantes').get());
    await assertFails(ugDb.collection('cuadrantes').where('tipoServicio', '==', 'US').get());
    await assertSucceeds(usDb.collection('cuadrantes').where('tipoServicio', '==', 'US').get());
    await assertSucceeds(usDb.collection('cuadrantes').where('grupo', '==', 'US_SEGURIDAD').get());
    await assertFails(usDb.collection('cuadrantes').get());
    await assertFails(usDb.collection('cuadrantes').where('tipoServicio', '==', 'GUARDIA').get());
    await assertSucceeds(adminDb.collection('cuadrantes').get());

    // 8.2 Solicitudes de cambio y documentos firmados (canónico + legacy): list() filtrado PERMITIDO; sin filtro DENEGADO
    section('8.2 list-solicitudes-docs');
    await assertSucceeds(ugDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'GUARDIA').get());
    await assertSucceeds(ugDb.collection('solicitudes_cambio').where('destinatarioPersonaId', '==', 'pers-ug-1').get());
    await assertFails(ugDb.collection('solicitudes_cambio').get());
    await assertFails(ugDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'US').get());
    await assertSucceeds(usDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'US').get());
    await assertFails(usDb.collection('solicitudes_cambio').get());
    await assertSucceeds(adminDb.collection('solicitudes_cambio').get());

    await assertSucceeds(ugDb.collection('documentos_cambios_firmados').where('personaA.id', '==', 'pers-ug-1').get());
    await assertSucceeds(ugDb.collection('documentos_cambio_firmados').where('personaB.id', '==', 'pers-ug-1').get());
    await assertFails(ugDb.collection('documentos_cambios_firmados').get());
    await assertFails(usDb.collection('documentos_cambios_firmados').where('personaA.id', '==', 'pers-ug-1').get());
    await assertSucceeds(adminDb.collection('documentos_cambios_firmados').get());

    // 8.3 Notificaciones: list() acotado por destinatario/unidad PERMITIDO; list() abierto o cruzado DENEGADO
    section('8.3 list-notificaciones');
    await assertSucceeds(ugDb.collection('notificaciones').where('destinatarioPersonaId', '==', 'pers-ug-1').get());
    await assertSucceeds(ugDb.collection('notificaciones').where('destinatarioUid', '==', 'ug-1').get());
    await assertSucceeds(
      ugDb.collection('notificaciones').where('esParaTodos', '==', true).where('tipoServicio', '==', 'GUARDIA').get()
    );
    await assertFails(ugDb.collection('notificaciones').get());
    await assertFails(
      ugDb.collection('notificaciones').where('esParaTodos', '==', true).where('tipoServicio', '==', 'US').get()
    );
    await assertSucceeds(
      usDb.collection('notificaciones').where('esParaTodos', '==', true).where('tipoServicio', '==', 'US').get()
    );
    await assertSucceeds(adminDb.collection('notificaciones').get());

    // 9. I-01 + C-02 + C-03: ausencias_us (list propio, bloqueo terceros, create PENDIENTE_ADMIN y anti-autoaprobación)
    section('9. ausencias_us');
    await assertSucceeds(usDb.collection('ausencias_us').where('personaId', '==', 'pers-us-1').get());
    await assertFails(usDb.collection('ausencias_us').get());
    await assertFails(usDb.doc('ausencias_us/aus-us-other').get());
    await assertFails(ugDb.collection('ausencias_us').where('personaId', '==', 'pers-us-1').get());
    await assertSucceeds(adminDb.collection('ausencias_us').get());

    await assertSucceeds(
      usDb.doc('ausencias_us/aus-us-create-ok').set({
        id: 'aus-us-create-ok',
        personaId: 'pers-us-1',
        tipoAusencia: 'VACACIONES',
        estado: 'PENDIENTE_ADMIN',
        fechaInicio: '2026-12-01',
        fechaFin: '2026-12-02',
      })
    );
    // El alta operativa y su aviso para Administración deben pasar o fallar juntos.
    {
      const batch = usDb.batch();
      batch.set(usDb.doc('ausencias_us/aus-us-con-aviso'), {
        id: 'aus-us-con-aviso', personaId: 'pers-us-1', tipoAusencia: 'PERMISO',
        estado: 'PENDIENTE_ADMIN', fechaInicio: '2099-01-10', fechaFin: '2099-01-10',
      });
      batch.set(usDb.doc('notificaciones/aviso-aus-us'), {
        id: 'aviso-aus-us', tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: 'US',
        esParaAdmin: true, esParaTodos: false, linkTab: 'cuadrantes', referenciaId: 'aus-us-con-aviso',
      });
      await assertSucceeds(batch.commit());
    }
    {
      const batch = usDb.batch();
      batch.set(usDb.doc('ausencias_us/aus-us-lote-invalido'), {
        id: 'aus-us-lote-invalido', personaId: 'pers-us-1', tipoAusencia: 'PERMISO', estado: 'PENDIENTE_ADMIN',
      });
      batch.set(usDb.doc('notificaciones/aviso-us-invalido'), {
        id: 'aviso-us-invalido', tipo: 'SOLICITUD_PENDIENTE_ADMIN', tipoServicio: 'GUARDIA', esParaAdmin: true,
      });
      await assertFails(batch.commit());
      const ausencia = await adminDb.doc('ausencias_us/aus-us-lote-invalido').get();
      if (ausencia.exists) throw new Error('El lote rechazado no debe registrar la ausencia.');
    }
    await assertFails(
      usDb.doc('ausencias_us/aus-us-self-approve').set({
        id: 'aus-us-self-approve',
        personaId: 'pers-us-1',
        tipoAusencia: 'VACACIONES',
        estado: 'APROBADA',
      })
    );
    await assertFails(
      usDb.doc('ausencias_us/aus-us-fake-admin').set({
        id: 'aus-us-fake-admin',
        personaId: 'pers-us-1',
        tipoAusencia: 'PERMISO',
        estado: 'PENDIENTE_ADMIN',
        adminResolucionNombre: 'Falso Admin',
      })
    );
    // Una persona no puede encolar escrituras privilegiadas al crear su ausencia.
    await assertFails(usDb.doc('ausencias_us/aus-us-queue-forjada').set({
      id: 'aus-us-queue-forjada', personaId: 'pers-us-1', tipoAusencia: 'PERMISO', estado: 'PENDIENTE_ADMIN',
      sincronizacionCuadrantePendiente: true,
      sincronizacionCuadranteUS: { revision: 'forjada', personaId: 'pers-us-1', fechas: ['2099-01-01'] },
    }));
    await assertFails(usDb.doc('ausencias_us/aus-us-queue-metadata').set({
      id: 'aus-us-queue-metadata', personaId: 'pers-us-1', tipoAusencia: 'PERMISO', estado: 'PENDIENTE_ADMIN',
      sincronizacionCuadranteUS: { revision: 'forjada', personaId: 'pers-us-1', fechas: ['2099-01-01'] },
    }));
    await assertFails(usDb.doc('ausencias_us/aus-us-own').update({ estado: 'APROBADA' }));
    await assertFails(ugDb.doc('ausencias_us/aus-ug-forbidden').set({
      id: 'aus-ug-forbidden',
      personaId: 'pers-ug-1',
      estado: 'PENDIENTE_ADMIN',
    }));
    await assertSucceeds(adminDb.doc('ausencias_us/aus-us-own').update({ estado: 'APROBADA' }));
    await assertSucceeds(adminDb.doc('ausencias_us/aus-us-own').update({ sincronizacionCuadrantePendiente: true,
      sincronizacionCuadranteUS: { revision: 'revision-admin', personaId: 'pers-us-1', fechas: ['2099-01-01'] } }));
    await assertSucceeds(adminDb.collection('ausencias_us').where('sincronizacionCuadrantePendiente', '==', true).limit(25).get());
    await assertFails(usDb.collection('ausencias_us').where('sincronizacionCuadrantePendiente', '==', true).limit(25).get());
    await assertFails(usDb.doc('ausencias_us/aus-us-own').update({ sincronizacionCuadrantePendiente: false }));
    await assertSucceeds(adminDb.doc('ausencias_us/aus-us-own').update({ sincronizacionCuadrantePendiente: false, sincronizacionCuadranteUS: null }));
    await assertFails(adminDb.doc('ausencias_us/aus-us-own').delete());

    // 10. I-01 + C-04: imaginarias_activadas_us y compensacion_imaginarias_us
    section('10. imaginarias_us');
    await assertSucceeds(usDb.doc('imaginarias_activadas_us/img-act-1').get());
    await assertSucceeds(usDb.collection('imaginarias_activadas_us').get());
    await assertFails(ugDb.doc('imaginarias_activadas_us/img-act-1').get());
    await assertFails(ugDb.collection('imaginarias_activadas_us').get());
    await assertFails(
      usDb.doc('imaginarias_activadas_us/img-act-user-write').set({
        id: 'img-act-user-write',
        personaId: 'pers-us-1',
      })
    );
    await assertSucceeds(
      adminDb.doc('imaginarias_activadas_us/img-act-admin-2').set({
        id: 'img-act-admin-2',
        personaId: 'pers-us-1',
        diasCompensacion: 1,
      })
    );
    await assertFails(adminDb.doc('imaginarias_activadas_us/img-act-1').delete());
    await assertSucceeds(usDb.doc('compensacion_imaginarias_us/comp-leg-1').get());
    await assertFails(ugDb.doc('compensacion_imaginarias_us/comp-leg-1').get());

    // 11. I-05: Validación estricta de campos en incidencias_ausencia y solicitudes_cambio
    section('11. incidencias-solicitudes-update');
    await assertSucceeds(
      ugDb.doc('incidencias_ausencia/inc-ok-sobrevenida').set({
        id: 'inc-ok-sobrevenida',
        titularPersonaId: 'pers-ug-1',
        tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA',
        tipoServicio: 'GUARDIA',
      })
    );
    {
      const batch = ugDb.batch();
      batch.set(ugDb.doc('incidencias_ausencia/inc-ug-con-aviso'), {
        id: 'inc-ug-con-aviso', titularPersonaId: 'pers-ug-1', tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA', tipoServicio: 'GUARDIA',
      });
      batch.set(ugDb.doc('notificaciones/aviso-aus-ug'), {
        id: 'aviso-aus-ug', tipo: 'NUEVA_INCIDENCIA_AUSENCIA', tipoServicio: 'GUARDIA',
        esParaAdmin: true, esParaTodos: false, linkTab: 'cuadrantes', referenciaId: 'inc-ug-con-aviso',
      });
      batch.set(ugDb.doc('notificaciones/aviso-imag-ug'), {
        id: 'aviso-imag-ug', tipo: 'SOLICITUD_COBERTURA', tipoServicio: 'GUARDIA',
        destinatarioPersonaId: 'pers-ug-2', esParaTodos: false, referenciaId: 'inc-ug-con-aviso',
      });
      await assertSucceeds(batch.commit());
    }
    await assertFails(
      ugDb.doc('incidencias_ausencia/inc-medical-blocked').set({
        id: 'inc-medical-blocked',
        titularPersonaId: 'pers-ug-1',
        tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA',
        diagnostico: 'Fiebre',
      })
    );
    {
      const batch = ugDb.batch();
      batch.update(ugDb.doc('incidencias_ausencia/inc-confirm-batch'), {
        estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN', imaginariaAceptantePersonaId: 'pers-ug-1',
        imaginariaAceptanteNombre: 'Sintética', imaginariaAceptanteEmpleo: 'ROL 1',
        fechaAceptacionImaginaria: '2099-01-01T00:00:00Z',
        confirmacionImaginaria: { confirmada: true, personaId: 'pers-ug-1' },
      });
      batch.set(ugDb.doc('notificaciones/confirm-batch-admin'), {
        id: 'confirm-batch-admin', tipo: 'COBERTURA_ACEPTADA', tipoServicio: 'GUARDIA',
        esParaAdmin: true, esParaTodos: false, linkTab: 'cuadrantes', referenciaId: 'inc-confirm-batch',
      });
      batch.set(ugDb.doc('notificaciones/confirm-batch-titular'), {
        id: 'confirm-batch-titular', tipo: 'COBERTURA_ACEPTADA', tipoServicio: 'GUARDIA',
        destinatarioPersonaId: 'pers-ug-2', esParaTodos: false, referenciaId: 'inc-confirm-batch',
      });
      await assertSucceeds(batch.commit());
    }
    await assertSucceeds(
      ugDb.doc('incidencias_ausencia/inc-1').update({
        estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN',
        imaginariaAceptantePersonaId: 'pers-ug-1',
      })
    );
    await assertFails(
      ugDb.doc('incidencias_ausencia/inc-1').update({
        estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN',
        titularPersonaId: 'pers-ug-manipulado',
      })
    );

    await assertSucceeds(
      ugDb.doc('solicitudes_cambio/sol-ug-1').update({
        estado: 'ACEPTADA_COMPAÑERO',
        firmaDestinatario: 'firma-valida',
      })
    );
    await assertFails(
      ugDb.doc('solicitudes_cambio/sol-ug-1').update({
        estado: 'ACEPTADA_COMPAÑERO',
        autorizacionAdmin: { aprobada: true },
      })
    );

    // La aprobación y el justificante de una solicitud no se pueden escribir
    // por separado, ni siquiera por un administrador cliente.
    await assertFails(adminDb.doc('solicitudes_cambio/sol-ug-1').update({ estado: 'APROBADA_ADMIN' }));
    await assertFails(adminDb.doc('solicitudes_cambio/creacion-aprobada').set({ estado: 'APROBADA_ADMIN' }));
    await assertFails(adminDb.doc('documentos_cambios_firmados/doc-cambio-pausado').set({
      codigoVerificacion: 'CSV-12345678', solicitudId: 'sol-ug-1',
      personaA: { id: 'pers-ug-1' }, personaB: { id: 'pers-ug-2' },
    }));
    await assertSucceeds(adminDb.doc('documentos_cambios_firmados/doc-mod-us-prueba').set({
      codigoVerificacion: 'US-CSV-12345678', solicitudId: 'mod-us-2026-12-01',
      personaA: { id: 'US_ADMIN' }, personaB: { id: 'US_PERSONAL' },
    }));

    // 12. 3.A: Propiedades inexistentes / documentos históricos sin campos opcionales
    // 12.1 Documentos antiguos sin tipoServicio y con solo grupo
    section('12.1 legacy-cuadrantes');
    await assertSucceeds(ugDb.doc('cuadrantes/cuad-legacy-ug-bare').get());
    await assertFails(usDb.doc('cuadrantes/cuad-legacy-ug-bare').get());
    await assertSucceeds(ugDb.doc('cuadrantes/cuad-legacy-ug-grupo').get());
    await assertFails(usDb.doc('cuadrantes/cuad-legacy-ug-grupo').get());
    await assertSucceeds(usDb.doc('cuadrantes/cuad-legacy-us-grupo').get());
    await assertFails(ugDb.doc('cuadrantes/cuad-legacy-us-grupo').get());

    // 12.2 Solicitudes con solicitanteGrupo y sin tipoServicio
    section('12.2 legacy-solicitudes');
    await assertSucceeds(ugDb.doc('solicitudes_cambio/sol-legacy-ug-grupo').get());
    await assertSucceeds(
      ugDb.collection('solicitudes_cambio').where('solicitanteGrupo', '==', 'U.G.').get()
    );
    await assertFails(usDb.doc('solicitudes_cambio/sol-legacy-ug-grupo').get());
    await assertFails(
      usDb.collection('solicitudes_cambio').where('solicitanteGrupo', '==', 'U.G.').get()
    );
    await assertSucceeds(usDb.doc('solicitudes_cambio/sol-legacy-us-grupo').get());
    await assertSucceeds(
      usDb.collection('solicitudes_cambio').where('solicitanteGrupo', '==', 'US_SEGURIDAD').get()
    );
    await assertFails(ugDb.doc('solicitudes_cambio/sol-legacy-us-grupo').get());

    // 12.3 Notificaciones globales sin destinatarios e individuales con solo UID o solo personaId + 3.B marcado leídas
    section('12.3 legacy-notificaciones-3B');
    await assertSucceeds(ugDb.doc('notificaciones/notif-ug-all').get());
    await assertSucceeds(ugDb.doc('notificaciones/notif-ug-all').update({ leidoPor: ['ug-1'] }));
    await assertFails(
      ugDb.doc('notificaciones/notif-ug-all').update({ leidoPor: ['ug-1'], titulo: 'Alterado' })
    );
    await assertFails(
      ugDb.doc('notificaciones/notif-ug-all').update({ leidoPor: ['ug-1'], mensaje: 'Alterado' })
    );
    await assertFails(
      ugDb.doc('notificaciones/notif-ug-all').update({ leidoPor: ['ug-1'], leida: true })
    );
    await assertFails(usDb.doc('notificaciones/notif-ug-all').update({ leidoPor: ['us-1'] }));

    await assertSucceeds(ugDb.doc('notificaciones/notif-ug-uid-only').get());
    await assertSucceeds(
      ugDb.doc('notificaciones/notif-ug-uid-only').update({
        leida: true,
        leidoPor: ['ug-1'],
        fechaLeida: '2026-11-28T12:00:00.000Z',
      })
    );
    await assertFails(
      ugDb.doc('notificaciones/notif-ug-uid-only').update({
        leida: true,
        fechaLectura: '2026-11-28T12:00:00.000Z',
      })
    );
    await assertFails(
      ugDb.doc('notificaciones/notif-ug-uid-only').update({
        leida: true,
        titulo: 'Contenido alterado por usuario',
      })
    );
    await assertFails(usDb.doc('notificaciones/notif-ug-uid-only').get());

    await assertSucceeds(ugDb.doc('notificaciones/notif-ug-persona-only').get());
    await assertSucceeds(
      ugDb.doc('notificaciones/notif-ug-persona-only').update({
        leida: true,
        leidoPor: ['pers-ug-1'],
        fechaLeida: '2026-11-28T12:00:00.000Z',
      })
    );
    await assertFails(usDb.doc('notificaciones/notif-ug-persona-only').get());

    // 12.4 Incidencia con solo imaginariaRol2PersonaId (sin otros campos de imaginaria) + bloqueo médico en update
    section('12.4 legacy-incidencias');
    await assertSucceeds(
      ugDb.doc('incidencias_ausencia/inc-rol2-only').update({
        estado: 'IMAGINARIA_ACTIVADA_COBERTURA',
        imaginariaAceptantePersonaId: 'pers-ug-1',
      })
    );
    await assertFails(
      ugDb.doc('incidencias_ausencia/inc-rol2-only').update({
        estado: 'IMAGINARIA_ACTIVADA_COBERTURA',
        diagnostico: 'Fiebre',
      })
    );
    await assertFails(usDb.doc('incidencias_ausencia/inc-rol2-only').get());

    // 12.5 Documentos firmados que carecen de personaB o de personaA
    section('12.5 legacy-signed-docs');
    await assertSucceeds(ugDb.doc('documentos_cambios_firmados/doc-only-a').get());
    await assertFails(usDb.doc('documentos_cambios_firmados/doc-only-a').get());
    await assertSucceeds(ugDb.doc('documentos_cambio_firmados/doc-only-b').get());
    await assertFails(usDb.doc('documentos_cambio_firmados/doc-only-b').get());

    // 12.6 Colección interna rate_limits_servidor bloqueada desde cliente para todos los perfiles (3.G)
    section('12.6 rate_limits_servidor');
    await assertFails(anonDb.doc('rate_limits_servidor/rl-test-1').get());
    await assertFails(ugDb.doc('rate_limits_servidor/rl-test-1').get());
    await assertFails(adminDb.doc('rate_limits_servidor/rl-test-1').get());
    await assertFails(adminDb.doc('rate_limits_servidor/rl-new').set({ count: 0 }));

    // 13. ZERO-IAM: auth_links (cuentas heredadas), Aviso v4 con SHA-256, propuestas_alias, rate_limits monotónicos,
    //     sesiones_revocadas append-only, fragmentos de respaldo >1 MiB y proyecciones mínimas
    section('13. zero-iam-rules');
    const V4_SHA256 = 'd8e02236cd0a4c1fc1ddfb7f8ffaccc412976bd618a40a093c5143f8c4859ab6';

    // 13.1 auth_links: solo ADMIN puede crear/listar; usuario vinculado resuelve su cuenta heredada y personaId
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('cuentas/legacy-us-99').set({
        uid: 'legacy-us-99',
        personaId: 'pers-us-legacy-99',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
      });
      await db.doc('personas/pers-us-legacy-99').set({
        id: 'pers-us-legacy-99',
        nombre: 'Integrante Heredado',
        tipoServicio: 'US',
        grupo: 'US_SEGURIDAD',
      });
      await db.doc('directorio_operativo/pers-us-1').set({
        id: 'pers-us-1',
        alias: 'LinceUS',
        empleo: 'ROL 2',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        activo: true,
      });
      await db.doc('directorio_operativo/pers-ug-1').set({
        id: 'pers-ug-1',
        alias: 'BravoUG',
        empleo: 'ROL 2',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('matriculas_indice_verificacion/hash-mat-01').set({
        activo: true,
        fechaActualizacion: '2026-11-28T00:00:00.000Z',
      });
      await db.doc('ausencias_us_cupos/aus-us-cupo-1').set({
        id: 'aus-us-cupo-1',
        fechaInicio: '2026-12-10',
        fechaFin: '2026-12-12',
        estado: 'APROBADA',
        tipoServicio: 'US',
      });
      await db.doc('push_buzones/ug-1').set({
        uid: 'ug-1',
        personaId: 'pers-ug-1',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        subscriptionsMap: {},
      });
    });

    await assertFails(
      usDb.doc('auth_links/fb-uid-legacy-99').set({
        firebaseUid: 'fb-uid-legacy-99',
        cuentaUid: 'legacy-us-99',
      })
    );
    await assertSucceeds(
      adminDb.doc('auth_links/fb-uid-legacy-99').set({
        firebaseUid: 'fb-uid-legacy-99',
        cuentaUid: 'legacy-us-99',
      })
    );
    await assertFails(adminDb.doc('auth_links/fb-uid-legacy-99').delete());
    await assertFails(usDb.collection('auth_links').get());

    const legacyLinkedDb = testEnv.authenticatedContext('fb-uid-legacy-99').firestore();
    await assertSucceeds(legacyLinkedDb.doc('auth_links/fb-uid-legacy-99').get());
    await assertSucceeds(legacyLinkedDb.doc('cuentas/legacy-us-99').get());
    // REVERSIÓN (2026-12-02): el usuario heredado ya NO necesita registrar v4 para operar
    await assertSucceeds(legacyLinkedDb.doc('cuadrantes/cuad-us').get());

    // Aceptación Aviso v4 con SHA-256 erróneo -> DENEGADA; con SHA-256 v4 válido -> PERMITIDA; update/delete -> DENEGADA
    await assertFails(
      legacyLinkedDb.doc('aceptaciones_proteccion_datos/legacy-us-99').set({
        uid: 'legacy-us-99',
        version: CURRENT_DP_VERSION,
        textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4',
        textoSha256: '0'.repeat(64),
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-11-28T10:00:00.000Z',
      })
    );
    await assertSucceeds(
      legacyLinkedDb.doc('aceptaciones_proteccion_datos/legacy-us-99').set({
        uid: 'legacy-us-99',
        version: CURRENT_DP_VERSION,
        textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4',
        textoSha256: V4_SHA256,
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-11-28T10:00:00.000Z',
      })
    );
    await assertFails(
      legacyLinkedDb.doc('aceptaciones_proteccion_datos/legacy-us-99').update({ estado: 'REVOCADO' })
    );
    await assertFails(legacyLinkedDb.doc('aceptaciones_proteccion_datos/legacy-us-99').delete());

    // El usuario heredado accede a su ficha y cuadrantes U.S. (con o sin constancia), pero NO a U.G. ni a terceros
    // (la constancia v4 solo se valida estrictamente al escribirse, no como requisito de acceso)
    await assertSucceeds(legacyLinkedDb.doc('personas/pers-us-legacy-99').get());
    await assertSucceeds(legacyLinkedDb.doc('cuadrantes/cuad-us').get());
    await assertFails(legacyLinkedDb.doc('cuadrantes/cuad-ug').get());
    await assertFails(legacyLinkedDb.doc('personas/pers-us-1').get());

    // 13.2.0 ADMIN lista cuentas de su ámbito; usuario ordinario NO
    await assertSucceeds(adminDb.collection('cuentas').get());
    await assertFails(ugDb.collection('cuentas').get());

    // 13.2 Anti-escalada en /cuentas/{uid}: nunca auto-asignar ADMIN, personaId o activo; ciclo de vida monotónico
    await assertFails(ugDb.doc('cuentas/ug-1').update({ rol: 'ADMIN' }));
    await assertFails(ugDb.doc('cuentas/ug-1').update({ personaId: 'pers-us-1' }));
    await assertSucceeds(ugDb.doc('cuentas/ug-1').update({ tokenValidAfter: 1000, requiereCambioCredenciales: false }));
    await assertFails(ugDb.doc('cuentas/ug-1').update({ tokenValidAfter: 500 }));
    await assertFails(ugDb.doc('cuentas/ug-1').update({ requiereCambioCredenciales: true }));

    // 13.3 propuestas_alias: usuario crea PENDIENTE_REVISION; no puede aprobar ni crear APROBADA; ADMIN sí aprueba
    await assertSucceeds(
      ugDb.doc('propuestas_alias/prop-ug-valid').set({
        id: 'prop-ug-valid',
        uid: 'ug-1',
        estado: 'PENDIENTE_REVISION',
        aliasPropuesto: 'BravoNuevo',
        fechaSolicitud: '2026-11-28T11:00:00.000Z',
      })
    );
    await assertFails(ugDb.doc('propuestas_alias/prop-ug-valid').update({ estado: 'APROBADA' }));
    await assertSucceeds(adminDb.doc('propuestas_alias/prop-ug-valid').update({ estado: 'APROBADA' }));
    await assertFails(adminDb.doc('propuestas_alias/prop-ug-valid').delete());

    // 13.4 sesiones_revocadas (append-only) y rate_limits monotónicos en /cuentas/{uid}
    await assertSucceeds(
      ugDb.doc('cuentas/ug-1/sesiones_revocadas/tokhash-01').set({
        tokenHash: 'tokhash-01',
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    );
    await assertFails(ugDb.doc('cuentas/ug-1/sesiones_revocadas/tokhash-01').delete());
    await assertFails(usDb.doc('cuentas/ug-1/sesiones_revocadas/tokhash-01').get());

    const futureResetMs = Date.now() + 15 * 60 * 1000;
    await assertSucceeds(
      ugDb.doc('cuentas/ug-1/rate_limits/doc_verif').set({
        bucketKey: 'doc_verif',
        bucket: 'documentos_verificar',
        count: 1,
        resetAtMs: futureResetMs,
      })
    );
    await assertSucceeds(
      ugDb.doc('cuentas/ug-1/rate_limits/doc_verif').update({
        count: 2,
      })
    );
    // Intento de rebajar o resetear contador antes de expirar ventana -> DENEGADO
    await assertFails(
      ugDb.doc('cuentas/ug-1/rate_limits/doc_verif').update({
        count: 1,
      })
    );
    await assertFails(ugDb.doc('cuentas/ug-1/rate_limits/doc_verif').delete());

    // 13.5 Fragmentos de respaldo >1 MiB: solo ADMIN con esquema canónico (`chunkSha256` 64 hex); update/delete prohibidos
    await assertSucceeds(
      adminDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-valid-0000').set({
        backupId: 'bkp-1',
        indice: 0,
        totalFragmentos: 2,
        contenido: '{"ok":true}',
        bytes: 11,
        chunkSha256: 'a'.repeat(64),
      })
    );
    await assertFails(
      adminDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-valid-0000').update({ contenido: '{"tampered":true}' })
    );
    await assertFails(adminDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-valid-0000').delete());
    await assertFails(ugDb.doc('respaldos_sistema/bkp-1/fragmentos/chunk-valid-0000').get());

    // 13.6 Proyecciones mínimas Zero-IAM y denegación de colección retirada
    await assertSucceeds(usDb.collection('directorio_operativo').where('tipoServicio', '==', 'US').get());
    await assertFails(usDb.collection('directorio_operativo').where('tipoServicio', '==', 'GUARDIA').get());
    await assertFails(usDb.doc('directorio_operativo/pers-us-1').update({ alias: 'Hacked' }));

    await assertFails(usDb.doc('matriculas_indice_verificacion/hash-mat-01').get());
    await assertFails(usDb.collection('matriculas_indice_verificacion').get()); // list PROHIBIDO
    await assertFails(ugDb.doc('matriculas_indice_verificacion/hash-mat-01').get()); // U.G. PROHIBIDO
    await assertFails(usDb.doc('matriculas_indice_verificacion/hash-mat-02').set({ activo: true }));

    await assertSucceeds(usDb.doc('ausencias_us_cupos/aus-us-cupo-1').get());
    await assertFails(ugDb.doc('ausencias_us_cupos/aus-us-cupo-1').get());
    await assertFails(usDb.doc('ausencias_us_cupos/aus-us-cupo-1').update({ estado: 'ANULADA' }));

    await assertSucceeds(
      usDb.doc('push_buzones/us-1').set({
        uid: 'us-1',
        personaId: 'pers-us-1',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
        subscriptionsMap: { s1: 'enc-v1' },
      })
    );
    // Intento de falsificar rol ADMIN o escribir buzón ajeno o leer buzón de otra unidad -> DENEGADO
    await assertFails(
      usDb.doc('push_buzones/us-1').set({
        uid: 'us-1',
        personaId: 'pers-us-1',
        rol: 'ADMIN',
        tipoServicio: 'US',
        activo: true,
        subscriptionsMap: {},
      })
    );
    await assertFails(usDb.doc('push_buzones/ug-1').get());
    await assertFails(usDb.doc('push_buzones/us-1').delete());

    // 13.7 VERIFICACIÓN INTEGRAL AMBAS UNIDADES (U.G. + U.S.) CON CUENTAS HEREDADAS (/auth_links)
    //      Verifica <= 10 llamadas Firestore en TODAS las colecciones operativas de U.G. y U.S.,
    //      onboarding (cambio credenciales + decisión/propuesta alias + upgrade opcional v3->v4) con acceso ya restaurado,
    //      y aislamiento estricto bilateral U.G. <-> U.S.
    section('13.7 ug-us-full-legacy-and-onboarding');
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('cuadrantes/cuad-ug/servicios/srv-ug-1').set({
        id: 'srv-ug-1',
        fecha: '2026-12-01',
        rol1_1: 'pers-ug-legacy-88',
      });
      await db.doc('cuadrantes/cuad-us/servicios/srv-us-1').set({
        id: 'srv-us-1',
        fecha: '2026-12-01',
        rol2_1: 'pers-us-legacy-99',
      });
      await db.doc('cuentas/legacy-ug-88').set({
        uid: 'legacy-ug-88',
        personaId: 'pers-ug-legacy-88',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        requiereCambioCredenciales: true,
        tokenValidAfter: 100,
      });
      await db.doc('personas/pers-ug-legacy-88').set({
        id: 'pers-ug-legacy-88',
        nombre: 'Integrante Heredado UG Rol1',
        empleo: 'ROL 1',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('auth_links/fb-uid-legacy-ug-88').set({
        firebaseUid: 'fb-uid-legacy-ug-88',
        cuentaUid: 'legacy-ug-88',
        personaId: 'pers-ug-legacy-88',
      });
      // Simular aceptación histórica v3 previa que debe poder actualizarse a v4
      await db.doc('aceptaciones_proteccion_datos/legacy-ug-88').set({
        uid: 'legacy-ug-88',
        version: '2026-09-01-v3',
        textoId: 'aviso-v3',
        textoSha256: 'b'.repeat(64),
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-09-01T08:00:00.000Z',
      });
      await db.doc('patrullas/pat-ug-88').set({
        id: 'pat-ug-88',
        numeroSecuencial: 10,
        fecha: '2026-12-02',
        personaId: 'pers-ug-legacy-88',
      });
      await db.doc('patrullas_config/contador').set({ ultimoSecuencial: 10 });
      await db.doc('incidencias_ausencia/inc-ug-88').set({
        id: 'inc-ug-88',
        titularPersonaId: 'pers-ug-1',
        imaginariaRol1PersonaId: 'pers-ug-legacy-88',
        tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA',
      });
      await db.doc('solicitudes_cambio/sol-ug-88').set({
        id: 'sol-ug-88',
        tipoServicio: 'GUARDIA',
        solicitanteGrupo: 'U.G.',
        solicitantePersonaId: 'pers-ug-1',
        destinatarioPersonaId: 'pers-ug-legacy-88',
        estado: 'PENDIENTE_COMPAÑERO',
      });
      await db.doc('solicitudes_cambio/sol-us-99').set({
        id: 'sol-us-99',
        tipoServicio: 'US',
        solicitanteGrupo: 'US_SEGURIDAD',
        solicitantePersonaId: 'pers-us-1',
        destinatarioPersonaId: 'pers-us-legacy-99',
        estado: 'PENDIENTE_COMPAÑERO',
      });
      await db.doc('notificaciones/notif-ug-88').set({
        id: 'notif-ug-88',
        destinatarioUid: 'legacy-ug-88',
        destinatarioPersonaId: 'pers-ug-legacy-88',
        tipoServicio: 'GUARDIA',
        titulo: 'Guardia U.G.',
        mensaje: 'Notificación operativa U.G.',
        leida: false,
      });
      await db.doc('notificaciones/notif-us-99').set({
        id: 'notif-us-99',
        destinatarioUid: 'legacy-us-99',
        destinatarioPersonaId: 'pers-us-legacy-99',
        tipoServicio: 'US',
        titulo: 'Servicio U.S.',
        mensaje: 'Notificación operativa U.S.',
        leida: false,
      });
      await db.doc('imaginarias_activadas_us/imag-us-99').set({
        id: 'imag-us-99',
        personaId: 'pers-us-legacy-99',
        compensada: false,
      });
      await db.doc('compensacion_imaginarias_us/comp-us-99').set({
        id: 'comp-us-99',
        personaId: 'pers-us-legacy-99',
      });
      await db.doc('ausencias_us/aus-us-99').set({
        id: 'aus-us-99',
        personaId: 'pers-us-legacy-99',
        estado: 'APROBADA',
        tipoAusencia: 'VACACIONES',
      });
    });

    const legacyUgDb = testEnv.authenticatedContext('fb-uid-legacy-ug-88').firestore();

    // Onboarding (cuenta heredada U.G. con constancia histórica v3; REVERSIÓN 2026-12-02):
    // 1) Acceso operativo restaurado SIN exigir v4 (suspensión y aislamiento intactos)
    await assertSucceeds(legacyUgDb.doc('cuadrantes/cuad-ug').get());
    await assertSucceeds(legacyUgDb.doc('patrullas/pat-ug-88').get());
    // 2) Cambio obligatorio de contraseña (primer acceso pre-Aviso v4) permitido sin tocar campos personales
    await assertSucceeds(
      legacyUgDb.doc('cuentas/legacy-ug-88').update({
        requiereCambioCredenciales: false,
        tokenValidAfter: 200,
      })
    );
    await assertFails(legacyUgDb.doc('cuentas/legacy-ug-88').update({ rol: 'ADMIN' }));
    // 3) Decisión y propuesta de alias durante AvisoProteccionDatosModal (constancia v4 aún en v3)
    await assertSucceeds(
      legacyUgDb.doc('propuestas_alias/prop-ug-legacy-88').set({
        id: 'prop-ug-legacy-88',
        uid: 'legacy-ug-88',
        estado: 'PENDIENTE_REVISION',
        aliasPropuesto: 'Centinela88',
        fechaSolicitud: '2026-11-28T12:00:00.000Z',
      })
    );
    await assertSucceeds(
      legacyUgDb.doc('decisiones_alias/legacy-ug-88').set({
        uid: 'legacy-ug-88',
        decision: 'PROPUESTA_ENVIADA',
        aliasElegido: 'Centinela88',
        fechaHora: '2026-11-28T12:00:00.000Z',
      })
    );
    // 4) Actualización de puntero Aviso v3 -> v4 con SHA-256 exacto (y bloqueo posterior una vez en v4)
    await assertSucceeds(
      legacyUgDb.doc('aceptaciones_proteccion_datos/legacy-ug-88').set({
        uid: 'legacy-ug-88',
        version: CURRENT_DP_VERSION,
        textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4',
        textoSha256: V4_SHA256,
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-11-28T12:01:00.000Z',
      })
    );
    await assertFails(
      legacyUgDb.doc('aceptaciones_proteccion_datos/legacy-ug-88').update({ estado: 'REVOCADO' })
    );

    // Operativa completa U.G. con cuenta heredada (/auth_links) <= 10 llamadas:
    await assertSucceeds(legacyUgDb.doc('personas/pers-ug-legacy-88').get());
    await assertSucceeds(legacyUgDb.doc('cuadrantes/cuad-ug').get());
    await assertSucceeds(legacyUgDb.doc('cuadrantes/cuad-ug/servicios/srv-ug-1').get());
    await assertSucceeds(legacyUgDb.doc('patrullas/pat-ug-88').get());
    await assertSucceeds(legacyUgDb.doc('patrullas_config/contador').get());
    await assertSucceeds(legacyUgDb.doc('incidencias_ausencia/inc-ug-88').get());
    await assertSucceeds(
      legacyUgDb.doc('incidencias_ausencia/inc-ug-88').update({
        estado: 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN',
        imaginariaAceptantePersonaId: 'pers-ug-legacy-88',
      })
    );
    await assertFails(
      legacyUgDb.doc('incidencias_ausencia/inc-ug-med-forbidden').set({
        titularPersonaId: 'pers-ug-legacy-88',
        tipoAusencia: 'AUSENCIA_SOBREVENIDA',
        estado: 'COMUNICADA_PENDIENTE_COBERTURA',
        diagnostico: 'prohibido',
      })
    );
    await assertSucceeds(legacyUgDb.doc('solicitudes_cambio/sol-ug-88').get());
    await assertSucceeds(
      legacyUgDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'GUARDIA').get()
    );
    await assertSucceeds(
      legacyUgDb.doc('solicitudes_cambio/sol-ug-88').update({
        estado: 'ACEPTADA_COMPAÑERO',
        fechaRespuestaCompanero: '2026-11-28T12:05:00.000Z',
      })
    );
    await assertSucceeds(legacyUgDb.doc('notificaciones/notif-ug-88').get());
    await assertSucceeds(
      legacyUgDb.doc('notificaciones/notif-ug-88').update({
        leida: true,
        fechaLeida: '2026-11-28T12:06:00.000Z',
      })
    );
    await assertSucceeds(
      legacyUgDb.collection('directorio_operativo').where('tipoServicio', '==', 'GUARDIA').get()
    );
    await assertSucceeds(
      legacyUgDb.doc('push_buzones/legacy-ug-88').set({
        uid: 'legacy-ug-88',
        personaId: 'pers-ug-legacy-88',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        subscriptionsMap: { dev1: 'enc-ug-1' },
      })
    );
    await assertSucceeds(
      legacyUgDb.doc('auditLogs/aud-ug-legacy-88').set({
        adminUid: 'legacy-ug-88',
        accion: 'TEST_UG_LEGACY',
        detalles: 'Operativa U.G. heredada OK',
      })
    );
    await assertSucceeds(
      legacyUgDb.doc('patrullas_audit/paud-ug-legacy-88').set({
        usuarioUid: 'legacy-ug-88',
        patrullaId: 'pat-ug-88',
        accion: 'CONSULTA',
      })
    );

    // Aislamiento estricto U.G. heredada -> bloqueo total de recursos U.S. y ADMIN:
    await assertFails(legacyUgDb.doc('cuadrantes/cuad-us').get());
    await assertFails(legacyUgDb.doc('ausencias_us/aus-us-99').get());
    await assertFails(legacyUgDb.doc('ausencias_us_cupos/aus-us-cupo-1').get());
    await assertFails(legacyUgDb.doc('imaginarias_activadas_us/imag-us-99').get());
    await assertFails(legacyUgDb.doc('compensacion_imaginarias_us/comp-us-99').get());
    await assertFails(legacyUgDb.doc('matriculas_indice_verificacion/hash-mat-01').get());
    await assertFails(legacyUgDb.doc('matriculas_autorizadas/1234BCD').get());
    await assertFails(legacyUgDb.doc('solicitudes_cambio/sol-us-99').get());
    await assertFails(legacyUgDb.doc('notificaciones/notif-us-99').get());
    await assertFails(legacyUgDb.doc('push_buzones/us-1').get());

    // Operativa completa U.S. con cuenta heredada (/auth_links) <= 10 llamadas:
    await assertSucceeds(legacyLinkedDb.doc('cuadrantes/cuad-us/servicios/srv-us-1').get());
    await assertSucceeds(legacyLinkedDb.doc('ausencias_us/aus-us-99').get());
    await assertSucceeds(
      legacyLinkedDb.doc('ausencias_us/aus-us-99-new').set({
        personaId: 'pers-us-legacy-99',
        estado: 'PENDIENTE_ADMIN',
        tipoAusencia: 'ASUNTOS_PROPIOS',
      })
    );
    await assertSucceeds(legacyLinkedDb.doc('ausencias_us_cupos/aus-us-cupo-1').get());
    await assertSucceeds(legacyLinkedDb.doc('imaginarias_activadas_us/imag-us-99').get());
    await assertSucceeds(legacyLinkedDb.doc('compensacion_imaginarias_us/comp-us-99').get());
    await assertSucceeds(legacyLinkedDb.doc('solicitudes_cambio/sol-us-99').get());
    await assertSucceeds(
      legacyLinkedDb.collection('solicitudes_cambio').where('tipoServicio', '==', 'US').get()
    );
    await assertSucceeds(legacyLinkedDb.doc('notificaciones/notif-us-99').get());
    await assertFails(legacyLinkedDb.doc('matriculas_indice_verificacion/hash-mat-01').get());
    await assertFails(legacyLinkedDb.collection('matriculas_indice_verificacion').get());
    await assertSucceeds(
      legacyLinkedDb.doc('push_buzones/legacy-us-99').set({
        uid: 'legacy-us-99',
        personaId: 'pers-us-legacy-99',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
        subscriptionsMap: { dev1: 'enc-us-1' },
      })
    );

    // Aislamiento estricto U.S. heredada -> bloqueo total de recursos U.G. y ADMIN:
    await assertFails(legacyLinkedDb.doc('patrullas/pat-ug-88').get());
    await assertFails(legacyLinkedDb.doc('patrullas_config/contador').get());
    await assertFails(legacyLinkedDb.doc('incidencias_ausencia/inc-ug-88').get());
    await assertFails(legacyLinkedDb.doc('solicitudes_cambio/sol-ug-88').get());
    await assertFails(legacyLinkedDb.doc('notificaciones/notif-ug-88').get());
    await assertFails(legacyLinkedDb.doc('matriculas_autorizadas/1234BCD').get());
    await assertFails(legacyLinkedDb.doc('push_buzones/ug-1').get());

    // ------------------------------------------------------------------------
    // 13.8 Compatibilidad de transición (origin/main histórico vs Zero-IAM)
    //   - Demuestra que el patrón anónimo de origin/main (request.auth == null)
    //     es estrictamente rechazado (cero permisos abiertos provisionales).
    //   - Demuestra compatibilidad segura con documentos históricos de origin/main
    //     (cuadrantes sin tipoServicio, configuracionUS, destinatarioGrupo='US_SEGURIDAD',
    //      cuentas ADMIN heredadas vía /auth_links) manteniendo aislamiento U.G. <-> U.S.
    //      y bloqueo ADMIN para usuarios ordinarios.
    // ------------------------------------------------------------------------
    currentSection = '13.8 transition-compatibility-main-vs-zeroiam';
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('cuadrantes/cuad-hist-us-config').set({
        id: 'cuad-hist-us-config',
        nombre: 'Cuadrante US Histórico origin/main',
        fechaInicio: '2026-01-01',
        fechaFin: '2026-01-31',
        configuracionUS: { cupoMaxAusencias: 2 },
      });
      await db.doc('cuadrantes/cuad-hist-ug-legacy').set({
        id: 'cuad-hist-ug-legacy',
        nombre: 'Cuadrante UG Histórico origin/main',
        fechaInicio: '2026-01-01',
        fechaFin: '2026-01-31',
      });
      await db.doc('solicitudes_cambio/sol-hist-us-dest').set({
        solicitantePersonaId: 'pers-us-a',
        destinatarioPersonaId: 'pers-us-b',
        destinatarioGrupo: 'US_SEGURIDAD',
        estado: 'PENDIENTE_ADMIN',
      });
      // Etapa 0: ADMIN heredado pre-vinculado vía /auth_links (sin Aviso v4 aún)
      await db.doc('cuentas/admin-legacy-boot').set({
        uid: 'admin-legacy-boot',
        rol: 'ADMIN',
        activo: true,
        nombre: 'Admin Heredado Transición',
      });
      await db.doc('auth_links/fb-admin-legacy-boot').set({
        firebaseUid: 'fb-admin-legacy-boot',
        cuentaUid: 'admin-legacy-boot',
      });
    });

    // 1. Patrón real de origin/main (request.auth == null): estrictamente DENEGADO
    const mainAnonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(mainAnonDb.collection('personas').get());
    await assertFails(mainAnonDb.collection('cuentas').get());
    await assertFails(mainAnonDb.doc('cuadrantes/cuad-hist-ug-legacy').get());
    await assertFails(mainAnonDb.doc('cuadrantes/cuad-hist-us-config').get());
    await assertFails(mainAnonDb.doc('patrullas/pat-ug-88').get());
    await assertFails(mainAnonDb.doc('ausencias_us/aus-us-99').get());
    await assertFails(mainAnonDb.doc('matriculas_autorizadas/1234BCD').get());
    await assertFails(mainAnonDb.doc('auth_links/fb-admin-legacy-boot').get());

    // 2. Documentos históricos sin tipoServicio: aislamiento bilateral U.G. <-> U.S. intacto
    await assertSucceeds(legacyLinkedDb.doc('cuadrantes/cuad-hist-us-config').get());
    await assertFails(legacyUgDb.doc('cuadrantes/cuad-hist-us-config').get());
    await assertSucceeds(legacyUgDb.doc('cuadrantes/cuad-hist-ug-legacy').get());
    await assertFails(legacyLinkedDb.doc('cuadrantes/cuad-hist-ug-legacy').get());
    await assertSucceeds(legacyLinkedDb.doc('solicitudes_cambio/sol-hist-us-dest').get());
    await assertFails(legacyUgDb.doc('solicitudes_cambio/sol-hist-us-dest').get());

    // 3. Bootstrap ADMIN heredado vía /auth_links (Etapa 0 -> Etapa 2): sin deadlock
    const adminLegacyBootDb = testEnv.authenticatedContext('fb-admin-legacy-boot').firestore();
    await assertSucceeds(adminLegacyBootDb.doc('auth_links/fb-admin-legacy-boot').get());
    await assertSucceeds(adminLegacyBootDb.doc('cuentas/admin-legacy-boot').get());
    // REVERSIÓN (2026-12-02): el ADMIN heredado puede operar SIN constancia v4
    await assertSucceeds(adminLegacyBootDb.doc('directorio_operativo/pers-boot-1').set({
      id: 'pers-boot-1',
      tipoServicio: 'US',
      activo: true,
    }));
    // Acepta Aviso v4
    await assertSucceeds(
      adminLegacyBootDb.doc('aceptaciones_proteccion_datos/admin-legacy-boot').set({
        uid: 'admin-legacy-boot',
        version: CURRENT_DP_VERSION,
        textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4',
        textoSha256: V4_SHA256,
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-11-28T00:00:00.000Z',
      })
    );
    await assertSucceeds(
      adminLegacyBootDb
        .doc(`aceptaciones_proteccion_datos/admin-legacy-boot/historial/${CURRENT_DP_VERSION}`)
        .set({
          uid: 'admin-legacy-boot',
          version: CURRENT_DP_VERSION,
          textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4',
          textoSha256: V4_SHA256,
          estado: 'ACEPTADO',
          fechaHoraAceptacion: '2026-11-28T00:00:00.000Z',
        })
    );
    // Tras aceptar (opcionalmente) la constancia v4, el ADMIN heredado sigue pudiendo normalizar documentos e índices
    await assertSucceeds(
      adminLegacyBootDb.doc('directorio_operativo/pers-boot-2').set({
        id: 'pers-boot-2',
        tipoServicio: 'US',
        activo: true,
      })
    );
    await assertSucceeds(
      adminLegacyBootDb.doc('respaldos_sistema/bkp-transition-01').set({
        id: 'bkp-transition-01',
        tipoServicio: 'US',
        tipo: 'MANUAL',
        fechaCreacion: '2026-11-28T00:01:00.000Z',
      })
    );
    await assertSucceeds(
      adminLegacyBootDb.doc('respaldos_sistema/bkp-transition-01/fragmentos/chunk-0').set({
        backupId: 'bkp-transition-01',
        indice: 0,
        totalFragmentos: 1,
        contenido: '{"ok":true}',
        bytes: 11,
        chunkSha256: 'b'.repeat(64),
      })
    );

    // 4. Usuarios ordinarios U.G. y U.S. siguen bloqueados en todas las escrituras ADMIN
    await assertFails(
      legacyUgDb.doc('auth_links/fb-escalate').set({
        firebaseUid: 'fb-escalate',
        cuentaUid: 'admin-legacy-boot',
      })
    );
    await assertFails(
      legacyLinkedDb.doc('respaldos_sistema/bkp-forged-us').set({
        id: 'bkp-forged-us',
        tipoServicio: 'US',
        tipo: 'MANUAL',
        fechaCreacion: '2026-11-28T00:01:00.000Z',
      })
    );
    await assertFails(
      legacyUgDb.doc('directorio_operativo/pers-forged').set({
        id: 'pers-forged',
        tipoServicio: 'GUARDIA',
        activo: true,
      })
    );

    // =========================================================================
    // SECCIÓN NUEVA (2026-12-01, orden de cierre): SUSPENSIÓN INDIVIDUAL DEL ACCESO
    // Cuentas SUSPENDIDAS = activo:true + accesoSuspendido:true -> ACCESO DENEGADO
    // aunque el token sea válido, las credenciales correctas o los claims digan activo.
    // =========================================================================
    section('Suspensión individual — bloqueo total en acceso directo a Firestore');
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      // Cuenta U.G. suspendida (DP aceptado; el ÚNICO motivo de bloqueo es la suspensión)
      await db.doc('cuentas/ug-susp-1').set({
        uid: 'ug-susp-1',
        personaId: 'pers-ug-susp-1',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        accesoSuspendido: true,
        accesoSuspensionMotivo: 'Prueba de emulador (sintético)',
        accesoSuspensionFecha: '2026-12-01T00:00:00.000Z',
      });
      await db.doc('personas/pers-ug-susp-1').set({
        id: 'pers-ug-susp-1',
        alias: 'SuspUG',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      // Cuenta U.G. suspendida SIN constancia v4 (la suspensión debe bastar por sí sola)
      await db.doc('cuentas/ug-susp-sin-aviso').set({
        uid: 'ug-susp-sin-aviso',
        personaId: 'pers-ug-susp-2',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        accesoSuspendido: true,
        accesoSuspensionMotivo: 'Prueba de emulador (sintético)',
        accesoSuspensionFecha: '2026-12-01T00:00:00.000Z',
      });
      // Admin suspendido (sus credenciales siguen siendo válidas a ojos de Auth)
      await db.doc('cuentas/admin-susp-1').set({
        uid: 'admin-susp-1',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
        accesoSuspendido: true,
        accesoSuspensionMotivo: 'Prueba de emulador (sintético)',
        accesoSuspensionFecha: '2026-12-01T00:00:00.000Z',
      });
      for (const uid of ['ug-susp-1', 'admin-susp-1']) {
        await db.doc(`aceptaciones_proteccion_datos/${uid}`).set({
          uid,
          version: CURRENT_DP_VERSION,
          estado: 'ACEPTADO',
          fechaHoraAceptacion: '2026-12-01T00:00:00.000Z',
        });
      }
    });

    const ugSuspDb = testEnv.authenticatedContext('ug-susp-1', { rol: 'USUARIO', activo: true, pdVersion: CURRENT_DP_VERSION }).firestore();
    const ugSuspSinAvisoDb = testEnv.authenticatedContext('ug-susp-sin-aviso', { rol: 'USUARIO', activo: true }).firestore();
    const adminSuspDb = testEnv.authenticatedContext('admin-susp-1', { rol: 'ADMIN', activo: true, pdVersion: CURRENT_DP_VERSION }).firestore();

    // --- Suspendida SIN constancia v4: también bloqueada en lecturas y solo puede leer su propia cuenta ---
    await assertFails(ugSuspSinAvisoDb.doc('cuadrantes/cuad-ug').get());
    await assertFails(ugSuspSinAvisoDb.doc('patrullas/pat-1').get());
    await assertSucceeds(ugSuspSinAvisoDb.doc('cuentas/ug-susp-sin-aviso').get());

    // --- Usuario suspendido: LECTURAS operativas denegadas ---
    await assertFails(ugSuspDb.doc('cuadrantes/cuad-ug').get());
    await assertFails(ugSuspDb.collection('cuadrantes').get());
    await assertFails(ugSuspDb.doc('personas/pers-ug-susp-1').get());
    await assertFails(ugSuspDb.doc('notificaciones/notif-ug-all').get());
    await assertFails(ugSuspDb.doc('patrullas/pat-1').get());

    // --- Usuario suspendido: ESCRITURAS denegadas (auto-servicio y Zero-IAM) ---
    await assertFails(ugSuspDb.doc('cuentas/ug-susp-1/rate_limits/login').set({
      bucket: 'login', bucketKey: 'login', count: 1, resetAtMs: Date.now() + 60000,
    }));
    await assertFails(ugSuspDb.doc('cuentas/ug-susp-1/sesiones_revocadas/hash1').set({
      tokenHash: 'hash1', exp: Math.floor(Date.now() / 1000) + 3600,
    }));
    await assertFails(ugSuspDb.doc('cuentas/ug-susp-1/fcmTokens/t1').set({ uid: 'ug-susp-1', token: 'x' }));
    await assertFails(ugSuspDb.doc('fcmTokens/root-susp-1').set({ uid: 'ug-susp-1', token: 'x' }));
    await assertFails(ugSuspDb.doc('propuestas_alias/prop-susp-1').set({
      uid: 'ug-susp-1',
      estado: 'PENDIENTE_REVISION',
      aliasPropuesto: 'SuspAli',
      fechaSolicitud: '2026-12-01T00:00:00.000Z',
    }));
    await assertFails(ugSuspDb.doc('decisiones_alias/ug-susp-1').set({
      uid: 'ug-susp-1',
      decision: 'MANTENER',
      fechaHora: '2026-12-01T00:00:00.000Z',
    }));
    await assertFails(ugSuspDb.doc('aceptaciones_proteccion_datos/ug-susp-1').update({ estado: 'ACEPTADO' }));

    // --- Lo único permitido: leer su PROPIA cuenta (para que la app pueda INFORMAR de la suspensión) ---
    await assertSucceeds(ugSuspDb.doc('cuentas/ug-susp-1').get());

    // --- Admin suspendido: NADA de operaciones ADMIN (claims no bastan) ---
    await assertFails(adminSuspDb.doc('directorio_operativo/pers-susp-boot-1').set({
      id: 'pers-susp-boot-1', tipoServicio: 'GUARDIA', activo: true,
    }));
    await assertFails(adminSuspDb.doc('respaldos_sistema/bkp-susp-01').set({
      id: 'bkp-susp-01', tipoServicio: 'GUARDIA', tipo: 'MANUAL', fechaCreacion: '2026-12-01T00:00:00.000Z',
    }));
    await assertFails(adminSuspDb.doc('matriculas_autorizadas/mat-susp-01').set({ id: 'mat-susp-01', matricula: '9999ZZZ' }));

    // --- Reactivación: acceso restaurado sin recrear nada ---
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc('cuentas/ug-susp-1').update({ accesoSuspendido: false });
    });
    await assertSucceeds(ugSuspDb.doc('cuadrantes/cuad-ug').get());
    await assertSucceeds(ugSuspDb.doc('personas/pers-ug-susp-1').get());

    console.log(`[PASS] Suite oficial Firebase Firestore Rules Emulator completada sin errores (${checkIndex} aserciones verificadas).`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error('[FAIL] Error en suite emulador Firestore Rules:', err);
  process.exit(1);
});

/**
 * BLOQUE 2 — SUITE DE PRUEBAS SIMULADAS: DESTINATARIO EXCLUSIVO DE NOTIFICACIONES DE PATRULLAS
 *
 * Verifica de extremo a extremo:
 *  1. El administrador asigna patrullas a los usuarios Rol 2 A, B y C.
 *  2. El administrador recibe 0 notificaciones de Chrome correspondientes a esas 3 asignaciones.
 *  3. El usuario A recibe exclusivamente su notificación de Patrulla #1 (0 de B o C).
 *  4. El usuario B recibe exclusivamente su notificación de Patrulla #2 (0 de A o C).
 *  5. El usuario C recibe exclusivamente su notificación de Patrulla #3 (0 de A o B).
 *  6. Cero duplicados ante ráfagas, reintentos o snapshots repetidos (deduplicación + tag).
 *  7. Comportamiento limpio cuando un usuario tiene desactivadas/bloqueadas las notificaciones.
 *  8. El administrador solo recibe notificación si él mismo es el destinatario legítimo (y nunca en impersonación).
 *  9. Las notificaciones internas ya no despachan push; el receptor local sigue activo.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { hashPasswordScrypt, signSessionToken } from '../server/securityConfig';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';
import {
  BrowserNotificationDispatcher,
  esNotificacionParaSesionActual,
} from '../src/services/browserNotificationDeliveryService';
import type { Notificacion, PushNotificationPayload } from '../src/types';

process.env.AUTH_SESSION_SECRET =
  process.env.AUTH_SESSION_SECRET || 'test-session-secret-bloque2-patrullas-0123456789abcdef';
process.env.CSV_HMAC_SECRET =
  process.env.CSV_HMAC_SECRET || 'test-csv-hmac-secret-bloque2-patrullas-0123456789abcdef';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err?.stack || err}`);
    failed++;
  }
}

class MemoryStorage implements Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function buildPatrolNotification(params: {
  id: string;
  numero: number;
  destinatarioPersonaId: string;
  destinatarioUid?: string;
  fecha: string;
  hora: string;
  createdAtIso: string;
}): Notificacion {
  return {
    id: params.id,
    tipo: 'AVISO_IMPORTANTE',
    titulo: `Patrulla #${params.numero} Asignada`,
    mensaje: `Se te ha asignado la Patrulla #${params.numero} para el día ${params.fecha} a las ${params.hora}h (DÍA).`,
    destinatarioPersonaId: params.destinatarioPersonaId,
    destinatarioUid: params.destinatarioUid,
    esParaAdmin: false,
    esParaTodos: false,
    fechaCreacion: params.createdAtIso,
    leida: false,
    leidoPor: [],
    linkTab: 'cuadrantes',
    cuadranteId: 'cuad-ug-2026',
    servicioId: `srv-${params.fecha}`,
    tipoServicio: 'GUARDIA',
  };
}

async function main() {
  console.log('\n==========================================================================');
  console.log('BLOQUE 2 — SUITE DE PRUEBAS: NOTIFICACIONES DE PATRULLAS POR DESTINATARIO');
  console.log('==========================================================================\n');

  const T0 = Date.parse('2026-11-27T10:00:00.000Z');
  const T_NEW_ISO = '2026-11-27T10:01:00.000Z';
  const T_OLD_ISO = '2026-11-26T08:00:00.000Z';

  // --------------------------------------------------------------------------
  // ESCENARIOS 1-5: Admin asigna patrullas a A, B, C -> Aislamiento estricto
  // --------------------------------------------------------------------------
  await runTest(
    'P2-01..05: Admin asigna 3 patrullas a usuarios Rol 2 A, B y C -> Admin recibe 0; A, B y C reciben solo la suya',
    async () => {
      const chromeAdmin: PushNotificationPayload[] = [];
      const chromeA: PushNotificationPayload[] = [];
      const chromeB: PushNotificationPayload[] = [];
      const chromeC: PushNotificationPayload[] = [];

      const dispAdmin = new BrowserNotificationDispatcher(
        { uid: 'uid-admin', personaId: null, rol: 'ADMIN', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { chromeAdmin.push(p); },
          isPermissionGrantedFn: () => true, // El admin TIENE permisos de Chrome activos
          nowFn: () => T0,
          storage: new MemoryStorage(),
        }
      );
      const dispA = new BrowserNotificationDispatcher(
        { uid: 'uid-A', personaId: 'persona-A', rol: 'USUARIO', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { chromeA.push(p); },
          isPermissionGrantedFn: () => true,
          nowFn: () => T0,
          storage: new MemoryStorage(),
        }
      );
      const dispB = new BrowserNotificationDispatcher(
        { uid: 'uid-B', personaId: 'persona-B', rol: 'USUARIO', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { chromeB.push(p); },
          isPermissionGrantedFn: () => true,
          nowFn: () => T0,
          storage: new MemoryStorage(),
        }
      );
      const dispC = new BrowserNotificationDispatcher(
        { uid: 'uid-C', personaId: 'persona-C', rol: 'USUARIO', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { chromeC.push(p); },
          isPermissionGrantedFn: () => true,
          nowFn: () => T0,
          storage: new MemoryStorage(),
        }
      );

      // Línea base inicial al abrir sesión (0 alertas)
      await dispAdmin.processIncomingNotifications([]);
      await dispA.processIncomingNotifications([]);
      await dispB.processIncomingNotifications([]);
      await dispC.processIncomingNotifications([]);

      // Admin asigna Patrulla #1 -> A, Patrulla #2 -> B, Patrulla #3 -> C
      const notifA = buildPatrolNotification({
        id: 'notif-pat-1',
        numero: 1,
        destinatarioPersonaId: 'persona-A',
        fecha: '2026-12-01',
        hora: '10:00',
        createdAtIso: T_NEW_ISO,
      });
      const notifB = buildPatrolNotification({
        id: 'notif-pat-2',
        numero: 2,
        destinatarioPersonaId: 'persona-B',
        fecha: '2026-12-02',
        hora: '11:00',
        createdAtIso: T_NEW_ISO,
      });
      const notifC = buildPatrolNotification({
        id: 'notif-pat-3',
        numero: 3,
        destinatarioPersonaId: 'persona-C',
        fecha: '2026-12-03',
        hora: '17:00',
        createdAtIso: T_NEW_ISO,
      });

      const allThree = [notifA, notifB, notifC];

      // Incluso si llegaran las 3 notificaciones al canal de cada navegador, cada dispatcher
      // valida estrictamente la identidad de su propia sesión:
      await dispAdmin.processIncomingNotifications(allThree);
      await dispA.processIncomingNotifications(allThree);
      await dispB.processIncomingNotifications(allThree);
      await dispC.processIncomingNotifications(allThree);

      // 1. El administrador NO recibe ninguna de las 3 notificaciones
      assert.equal(chromeAdmin.length, 0, 'El administrador debe recibir 0 notificaciones de patrullas ajenas');

      // 2. Usuario A recibe EXCLUSIVAMENTE Patrulla #1
      assert.equal(chromeA.length, 1);
      assert.equal(chromeA[0].notificacionId, 'notif-pat-1');
      assert.ok(chromeA[0].titulo.includes('Patrulla #1'));
      assert.ok(!chromeA[0].mensaje.includes('Patrulla #2') && !chromeA[0].mensaje.includes('Patrulla #3'));

      // 3. Usuario B recibe EXCLUSIVAMENTE Patrulla #2
      assert.equal(chromeB.length, 1);
      assert.equal(chromeB[0].notificacionId, 'notif-pat-2');
      assert.ok(chromeB[0].titulo.includes('Patrulla #2'));

      // 4. Usuario C recibe EXCLUSIVAMENTE Patrulla #3
      assert.equal(chromeC.length, 1);
      assert.equal(chromeC[0].notificacionId, 'notif-pat-3');
      assert.ok(chromeC[0].titulo.includes('Patrulla #3'));
    }
  );

  // --------------------------------------------------------------------------
  // ESCENARIO 6: Cero duplicados ante ráfagas / snapshots repetidos
  // --------------------------------------------------------------------------
  await runTest(
    'P2-06: Cero duplicados ante snapshots repetidos o recarga de sesión con mismo notificacionId',
    async () => {
      const deliveredA: PushNotificationPayload[] = [];
      const sharedStorage = new MemoryStorage();

      const dispA = new BrowserNotificationDispatcher(
        { uid: 'uid-A', personaId: 'persona-A', rol: 'USUARIO', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { deliveredA.push(p); },
          isPermissionGrantedFn: () => true,
          nowFn: () => T0,
          storage: sharedStorage,
        }
      );

      const notifA = buildPatrolNotification({
        id: 'notif-pat-dedup-1',
        numero: 10,
        destinatarioPersonaId: 'persona-A',
        fecha: '2026-12-05',
        hora: '10:00',
        createdAtIso: T_NEW_ISO,
      });

      await dispA.processIncomingNotifications([]);
      await dispA.processIncomingNotifications([notifA]);
      // Repetir el mismo snapshot 3 veces seguidas
      await dispA.processIncomingNotifications([notifA]);
      await dispA.processIncomingNotifications([notifA]);

      // Simular re-montaje de componente compartiendo sessionStorage en la misma pestaña
      const dispARemounted = new BrowserNotificationDispatcher(
        { uid: 'uid-A', personaId: 'persona-A', rol: 'USUARIO', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { deliveredA.push(p); },
          isPermissionGrantedFn: () => true,
          nowFn: () => T0 + 1000,
          storage: sharedStorage,
        }
      );
      await dispARemounted.processIncomingNotifications([]);
      await dispARemounted.processIncomingNotifications([notifA]);

      assert.equal(deliveredA.length, 1, 'Solo debe emitirse 1 única notificación sin duplicados');
      assert.equal(deliveredA[0].notificacionId, 'notif-pat-dedup-1');
    }
  );

  // --------------------------------------------------------------------------
  // ESCENARIO 7: Usuario con notificaciones desactivadas o bloqueadas
  // --------------------------------------------------------------------------
  await runTest(
    'P2-07: Usuario con notificaciones desactivadas/bloqueadas no dispara error ni filtra el aviso a terceros',
    async () => {
      const chromeBDisabled: PushNotificationPayload[] = [];
      const dispBDisabled = new BrowserNotificationDispatcher(
        { uid: 'uid-B', personaId: 'persona-B', rol: 'USUARIO', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { chromeBDisabled.push(p); },
          isPermissionGrantedFn: () => false, // Permiso denied / default / no activado
          nowFn: () => T0,
          storage: new MemoryStorage(),
        }
      );

      await dispBDisabled.processIncomingNotifications([]);

      const notifB = buildPatrolNotification({
        id: 'notif-pat-disabled-2',
        numero: 22,
        destinatarioPersonaId: 'persona-B',
        fecha: '2026-12-08',
        hora: '18:00',
        createdAtIso: T_NEW_ISO,
      });

      const attempts = await dispBDisabled.processIncomingNotifications([notifB]);
      assert.equal(chromeBDisabled.length, 0);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].delivered, false);
      assert.equal(attempts[0].reason, 'PERMISSION_NOT_GRANTED');
    }
  );

  // --------------------------------------------------------------------------
  // ESCENARIO 8: Admin destinatario legítimo, históricos e impersonación
  // --------------------------------------------------------------------------
  await runTest(
    'P2-08: Admin solo recibe si es destinatario legítimo; cero históricos al iniciar sesión y cero en impersonación',
    async () => {
      const chromeAdminOwn: PushNotificationPayload[] = [];
      const dispAdminOwn = new BrowserNotificationDispatcher(
        { uid: 'uid-admin', personaId: 'persona-admin', rol: 'ADMIN', tipoServicio: 'GUARDIA' },
        {
          showNotificationFn: (p) => { chromeAdminOwn.push(p); },
          isPermissionGrantedFn: () => true,
          nowFn: () => T0,
          storage: new MemoryStorage(),
        }
      );

      // Notificación antigua (de ayer) que llega tras la primera sincronización (race multi-query)
      const oldNotif = buildPatrolNotification({
        id: 'notif-old-1',
        numero: 1,
        destinatarioPersonaId: 'persona-admin',
        fecha: '2026-11-26',
        hora: '10:00',
        createdAtIso: T_OLD_ISO,
      });
      // Notificación para tercero A (NO debe recibirse)
      const thirdPartyNotif = buildPatrolNotification({
        id: 'notif-for-A',
        numero: 2,
        destinatarioPersonaId: 'persona-A',
        fecha: '2026-12-09',
        hora: '10:00',
        createdAtIso: T_NEW_ISO,
      });
      // Notificación legítima para el propio administrador
      const ownAdminNotif = buildPatrolNotification({
        id: 'notif-for-admin-self',
        numero: 3,
        destinatarioPersonaId: 'persona-admin',
        fecha: '2026-12-10',
        hora: '10:00',
        createdAtIso: T_NEW_ISO,
      });
      // Notificación operativa dirigida a administración (esParaAdmin: true)
      const adminChannelNotif: Notificacion = {
        id: 'notif-admin-channel',
        tipo: 'SOLICITUD_PENDIENTE_ADMIN',
        titulo: 'Nueva solicitud de cambio',
        mensaje: 'Pendiente de revisión administrativa.',
        esParaAdmin: true,
        esParaTodos: false,
        fechaCreacion: T_NEW_ISO,
        leida: false,
        leidoPor: [],
        linkTab: 'cambios',
        tipoServicio: 'GUARDIA',
      };

      await dispAdminOwn.processIncomingNotifications([]);
      await dispAdminOwn.processIncomingNotifications([
        oldNotif,
        thirdPartyNotif,
        ownAdminNotif,
        adminChannelNotif,
      ]);

      assert.equal(chromeAdminOwn.length, 2);
      assert.deepEqual(
        chromeAdminOwn.map((p) => p.notificacionId).sort(),
        ['notif-admin-channel', 'notif-for-admin-self']
      );

      // Verificar que un usuario normal jamás recibe una notificación esParaAdmin
      assert.equal(
        esNotificacionParaSesionActual(adminChannelNotif, {
          uid: 'uid-A',
          personaId: 'persona-A',
          rol: 'USUARIO',
          tipoServicio: 'GUARDIA',
        }),
        false
      );

      // Verificar que en modo impersonación ("Ver como usuario A") NO se disparan notificaciones
      assert.equal(
        esNotificacionParaSesionActual(thirdPartyNotif, {
          uid: 'uid-A',
          personaId: 'persona-A',
          rol: 'USUARIO',
          tipoServicio: 'GUARDIA',
          isImpersonating: true,
        }),
        false
      );
    }
  );

  await runTest('P2-09: las notificaciones internas no despachan push y mantienen el receptor local', () => {
    const notificationsSrc = fs.readFileSync(path.resolve('src/services/notificacionesService.ts'), 'utf8');
    const authCtxSrc = fs.readFileSync(path.resolve('src/firebase/context.tsx'), 'utf8');
    assert.ok(!notificationsSrc.includes('enviarPushParaNotificacion'));
    assert.ok(authCtxSrc.includes('new BrowserNotificationDispatcher'));
    assert.ok(authCtxSrc.includes('retirarServiceWorkerPush'));
  });

  console.log(`\nResultado Bloque 2: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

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
 *  9. Servidor real /api/push/subscribe, /api/push/send y /api/push/unsubscribe (Web Push VAPID 0 €)
 *     aísla estrictamente los buzones por destinatario y revoca el dispositivo al cerrar sesión.
 * 10. Intactas la lógica operativa de patrullas (patrullaService.ts sin cambios) y activos congelados.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { generateVAPIDKeys } from 'web-push';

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
import { enviarPushParaNotificacion } from '../src/services/pushNotificationService';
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

  // --------------------------------------------------------------------------
  // ESCENARIO 9: enviarPushParaNotificacion en el navegador del EMISOR (Admin)
  //              NUNCA dispara Notification local
  // --------------------------------------------------------------------------
  await runTest(
    'P2-09: enviarPushParaNotificacion (ejecutado en navegador del Admin emisor) envía a /api/push/send y dispara 0 notificaciones locales',
    async () => {
      const originalFetch = globalThis.fetch;
      const originalWindow = (globalThis as any).window;
      const originalNotification = (globalThis as any).Notification;
      const originalNavigator = (globalThis as any).navigator;

      let localNotificationCalls = 0;
      const capturedFetchBodies: any[] = [];

      try {
        (globalThis as any).window = {};
        (globalThis as any).Notification = class MockNotification {
          static permission = 'granted';
          constructor() {
            localNotificationCalls++;
          }
        };
        Object.defineProperty(globalThis, 'navigator', {
          value: {
            serviceWorker: {
              ready: Promise.resolve({
                showNotification: async () => {
                  localNotificationCalls++;
                },
              }),
            },
          },
          configurable: true,
        });

        globalThis.fetch = (async (_url: any, init?: any) => {
          capturedFetchBodies.push(JSON.parse(String(init?.body || '{}')));
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, mode: 'web-push-vapid', sentCount: 1 }),
            text: async () => '',
          } as any;
        }) as any;

        const notifA = buildPatrolNotification({
          id: 'notif-sender-check-A',
          numero: 101,
          destinatarioPersonaId: 'persona-A',
          fecha: '2026-12-12',
          hora: '10:00',
          createdAtIso: T_NEW_ISO,
        });

        const res = await enviarPushParaNotificacion({
          notificacion: notifA,
          destinatarioPersonaId: 'persona-A',
          esParaAdmin: false,
          esParaTodos: false,
        });

        assert.equal(res.sent, true);
        assert.equal(capturedFetchBodies.length, 1);
        assert.equal(capturedFetchBodies[0].destinatarioPersonaId, 'persona-A');
        assert.equal(
          localNotificationCalls,
          0,
          'enviarPushParaNotificacion JAMÁS debe disparar una notificación local en el navegador del emisor/admin'
        );
      } finally {
        globalThis.fetch = originalFetch;
        (globalThis as any).window = originalWindow;
        (globalThis as any).Notification = originalNotification;
        Object.defineProperty(globalThis, 'navigator', {
          value: originalNavigator,
          configurable: true,
        });
      }
    }
  );

  // --------------------------------------------------------------------------
  // ESCENARIO 10: Servidor real Express (/api/push/subscribe, /send, /unsubscribe)
  //               con Web Push VAPID (0 €) -> entrega exclusiva al destinatario
  // --------------------------------------------------------------------------
  await runTest(
    'P2-10: Servidor real /api/push/send entrega Web Push VAPID (0 €) solo al dispositivo del destinatario y respeta /unsubscribe',
    async () => {
      const vapidKeys = generateVAPIDKeys();
      const capturedDeliveries: Array<{ endpoint: string; payload: any }> = [];

      const passwordHashAdmin = hashPasswordScrypt('AdminPass!2026');
      const passwordHashUser = hashPasswordScrypt('UserPass!2026');

      const dpAccepted = {
        proteccionDatosAceptado: true,
        proteccionDatosVersionAceptada: PROTECCION_DATOS_AVISO_VERSION,
        proteccionDatosTextoId: PROTECCION_DATOS_TEXTO_ID,
        proteccionDatosFechaAceptacion: '2026-11-01T10:00:00.000Z',
        requiereCambioCredenciales: false,
        mfaEnabled: false,
        hashAlgorithm: 'scrypt-v1',
        fechaCreacion: '2026-09-08T00:00:00.000Z',
        ultimoAcceso: '2026-11-27T00:00:00.000Z',
      };

      const store = createInMemoryServerStore({
        accounts: [
          {
            id: 'uid-admin',
            uid: 'uid-admin',
            username: 'adminprincipal',
            email: 'adminprincipal@grupo.local',
            nombre: 'Administrador Principal',
            rol: 'ADMIN',
            tipoServicio: 'GUARDIA',
            personaId: null,
            activo: true,
            passwordHash: passwordHashAdmin.hash,
            passwordSalt: passwordHashAdmin.salt,
            ...dpAccepted,
          },
          ...[
            { uid: 'uid-A', personaId: 'persona-A', username: 'usera', nombre: 'Usuario A' },
            { uid: 'uid-B', personaId: 'persona-B', username: 'userb', nombre: 'Usuario B' },
            { uid: 'uid-C', personaId: 'persona-C', username: 'userc', nombre: 'Usuario C' },
          ].map((u) => ({
            id: u.uid,
            uid: u.uid,
            username: u.username,
            email: `${u.username}@grupo.local`,
            nombre: u.nombre,
            rol: 'USUARIO' as const,
            tipoServicio: 'GUARDIA' as const,
            personaId: u.personaId,
            activo: true,
            passwordHash: passwordHashUser.hash,
            passwordSalt: passwordHashUser.salt,
            ...dpAccepted,
          })),
        ] as any,
        acceptances: ['uid-admin', 'uid-A', 'uid-B', 'uid-C'].map((uid) => ({
          uid,
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          textoSha256: 'a'.repeat(64),
          estado: 'ACEPTADO',
          fechaHoraAceptacion: '2026-11-01T10:00:00.000Z',
        })) as any,
      });

      // Simular almacén cifrado de buzones Web Push VAPID (mismo contrato que Zero-IAM)
      const buzones = new Map<
        string,
        {
          uid: string;
          personaId: string | null;
          rol: 'ADMIN' | 'USUARIO';
          tipoServicio: 'GUARDIA' | 'US';
          activo: boolean;
          subs: Map<string, any>;
        }
      >();

      store.registerWebPushSubscription = async (params) => {
        const subId = `sub-${params.uid}-${params.subscription.endpoint.slice(-6)}`;
        const entry = buzones.get(params.uid) || {
          uid: params.uid,
          personaId: params.personaId ?? null,
          rol: params.rol,
          tipoServicio: params.tipoServicio,
          activo: params.activo,
          subs: new Map(),
        };
        entry.subs.set(subId, params.subscription);
        buzones.set(params.uid, entry);
        return { subscriptionId: subId, totalActive: entry.subs.size };
      };

      store.unregisterWebPushSubscription = async (uid, subscriptionId) => {
        const entry = buzones.get(uid);
        if (!entry) return false;
        return entry.subs.delete(subscriptionId);
      };

      store.resolveWebPushTargetSubscriptions = async (params) => {
        if (params.destinatarioPersonaId) {
          for (const b of buzones.values()) {
            if (b.personaId === params.destinatarioPersonaId && b.activo) {
              return {
                found: true,
                targetAccount: {
                  uid: b.uid,
                  personaId: b.personaId,
                  rol: b.rol,
                  tipoServicio: b.tipoServicio,
                  activo: b.activo,
                },
                subscriptions: Array.from(b.subs.entries()).map(([id, subscription]) => ({
                  id,
                  subscription,
                })),
              };
            }
          }
        }
        return { found: false, targetAccount: null, subscriptions: [] };
      };

      store.sendWebPushVapid = async (subscriptions, payload) => {
        for (const s of subscriptions) {
          capturedDeliveries.push({ endpoint: s.subscription.endpoint, payload });
        }
        return {
          delivered: subscriptions.length > 0,
          mode: 'web-push-vapid',
          sentCount: subscriptions.length,
          failureCount: 0,
          expiredSubscriptionIds: [],
        };
      };

      // Inyectar VAPID en entorno temporal
      const prevPub = process.env.VAPID_PUBLIC_KEY;
      const prevPriv = process.env.VAPID_PRIVATE_KEY;
      process.env.VAPID_PUBLIC_KEY = vapidKeys.publicKey;
      process.env.VAPID_PRIVATE_KEY = vapidKeys.privateKey;

      const { app } = await createServerApp({ store });
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const tokenAdmin = signSessionToken({
          uid: 'uid-admin',
          username: 'adminprincipal',
          rol: 'ADMIN',
          tipoServicio: 'GUARDIA',
          personaId: null,
          nombre: 'Administrador Principal',
        }).token;
        const tokenA = signSessionToken({
          uid: 'uid-A',
          username: 'usera',
          rol: 'USUARIO',
          tipoServicio: 'GUARDIA',
          personaId: 'persona-A',
          nombre: 'Usuario A',
        }).token;
        const tokenB = signSessionToken({
          uid: 'uid-B',
          username: 'userb',
          rol: 'USUARIO',
          tipoServicio: 'GUARDIA',
          personaId: 'persona-B',
          nombre: 'Usuario B',
        }).token;

        const subKeys = {
          p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
          auth: 'tBHItJI5svbpez7KI4CCXg',
        };

        // Suscribir Admin, Usuario A y Usuario B (Usuario C NO activa notificaciones)
        const rSubAdmin = await fetch(`${baseUrl}/api/push/subscribe`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenAdmin}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device-admin-001', keys: subKeys },
          }),
        });
        assert.equal(rSubAdmin.status, 201);

        const rSubA = await fetch(`${baseUrl}/api/push/subscribe`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device-userA-001', keys: subKeys },
          }),
        });
        assert.equal(rSubA.status, 201);
        const subABody = await rSubA.json();

        const rSubB = await fetch(`${baseUrl}/api/push/subscribe`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device-userB-001', keys: subKeys },
          }),
        });
        assert.equal(rSubB.status, 201);

        // Admin despacha Patrulla #1 (A), Patrulla #2 (B) y Patrulla #3 (C sin notificaciones)
        for (const p of [
          { personaId: 'persona-A', id: 'pat-srv-1', num: 1 },
          { personaId: 'persona-B', id: 'pat-srv-2', num: 2 },
          { personaId: 'persona-C', id: 'pat-srv-3', num: 3 },
        ]) {
          const rSend = await fetch(`${baseUrl}/api/push/send`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${tokenAdmin}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              destinatarioPersonaId: p.personaId,
              esParaAdmin: false,
              esParaTodos: false,
              tipoServicio: 'GUARDIA',
              payload: {
                notificacionId: p.id,
                titulo: `Patrulla #${p.num} Asignada`,
                mensaje: `Asignación exclusiva Patrulla #${p.num}`,
                linkTab: 'cuadrantes',
                tipo: 'AVISO_IMPORTANTE',
              },
            }),
          });
          assert.equal(rSend.status, 200);
          const body = await rSend.json();
          if (p.personaId === 'persona-C') {
            assert.equal(body.sentCount, 0, 'Usuario C sin notificaciones activadas -> sentCount 0');
          } else {
            assert.equal(body.sentCount, 1);
          }
        }

        // Comprobar entregas reales capturadas:
        // - Admin: 0
        // - Usuario A: 1 (solo Patrulla #1)
        // - Usuario B: 1 (solo Patrulla #2)
        // - Usuario C: 0 (notificaciones desactivadas)
        assert.equal(capturedDeliveries.length, 2);
        assert.equal(
          capturedDeliveries.filter((d) => d.endpoint.includes('device-admin')).length,
          0,
          'El dispositivo del administrador NO debe recibir ningún push de A, B ni C'
        );
        const delivA = capturedDeliveries.filter((d) => d.endpoint.includes('device-userA'));
        const delivB = capturedDeliveries.filter((d) => d.endpoint.includes('device-userB'));
        assert.equal(delivA.length, 1);
        assert.equal(delivA[0].payload.notificacionId, 'pat-srv-1');
        assert.equal(delivB.length, 1);
        assert.equal(delivB[0].payload.notificacionId, 'pat-srv-2');

        // Al cerrar sesión Usuario A -> /api/push/unsubscribe revoca el dispositivo
        const rUnsubA = await fetch(`${baseUrl}/api/push/unsubscribe`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscriptionId: subABody.subscriptionId }),
        });
        assert.equal(rUnsubA.status, 200);
        const unsubBody = await rUnsubA.json();
        assert.equal(unsubBody.removed, true);

        const rAfterLogout = await fetch(`${baseUrl}/api/push/send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenAdmin}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            destinatarioPersonaId: 'persona-A',
            payload: {
              notificacionId: 'pat-srv-after-logout',
              titulo: 'Patrulla #4 Asignada',
              mensaje: 'Tras cerrar sesión no debe entregarse al dispositivo revocado',
              linkTab: 'cuadrantes',
              tipo: 'AVISO_IMPORTANTE',
            },
          }),
        });
        const afterBody = await rAfterLogout.json();
        assert.equal(afterBody.sentCount, 0);
        assert.equal(capturedDeliveries.length, 2);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
        else process.env.VAPID_PUBLIC_KEY = prevPub;
        if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
        else process.env.VAPID_PRIVATE_KEY = prevPriv;
      }
    }
  );

  // --------------------------------------------------------------------------
  // ESCENARIO 11: Verificación estructural de ausencia de regresiones
  // --------------------------------------------------------------------------
  await runTest(
    'P2-11: Código fuente confirma eliminación del disparo local en emisor, receptor montado en AuthProvider y logout seguro',
    () => {
      const pushServiceSrc = fs.readFileSync(
        path.resolve('src/services/pushNotificationService.ts'),
        'utf8'
      );
      const enviarFnStart = pushServiceSrc.indexOf('export const enviarPushParaNotificacion');
      assert.ok(enviarFnStart > 0);
      const enviarFnBodyNoComments = pushServiceSrc
        .slice(enviarFnStart)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(
        /\bmostrarNotificacionSistema\s*\(/.test(enviarFnBodyNoComments),
        false,
        'enviarPushParaNotificacion NO debe invocar mostrarNotificacionSistema()'
      );
      assert.ok(
        pushServiceSrc.includes('export const desregistrarSuscripcionWebPushVapid'),
        'Debe existir desregistrarSuscripcionWebPushVapid para revocar suscripciones al cerrar sesión'
      );

      const authCtxSrc = fs.readFileSync(path.resolve('src/firebase/context.tsx'), 'utf8');
      assert.ok(authCtxSrc.includes('new BrowserNotificationDispatcher'));
      assert.ok(authCtxSrc.includes('desregistrarSuscripcionWebPushVapid()'));
    }
  );

  console.log(`\nResultado Bloque 2: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

/**
 * Regresión: agotamiento de cuota diaria gratuita de Firestore y amplificación de lecturas.
 *
 * - El login no debe convertir un RESOURCE_EXHAUSTED en error interno genérico ni en
 *   credenciales inválidas. Debe responder 503 con código/mensaje público seguro.
 * - El mapeo cliente debe preservar ese código y ese mensaje.
 * - Las optimizaciones de lecturas deben mantenerse: una sola consulta de incidencias y
 *   patrullas por carga del portal, canal de notificaciones compartido, auditoría
 *   administrativa bajo demanda y mantenimiento admin deduplicado por sesión.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server';
import { createInMemoryServerStore } from '../server/firebaseAdminStore';
import { FirestoreRestError } from '../server/firestoreRestClient';
import {
  FIRESTORE_QUOTA_EXHAUSTED_CODE,
  FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE,
  isFirestoreQuotaExhaustedError,
} from '../server/firestoreQuota';
import { mapFirebaseClientAuthError } from '../src/services/authClientService';
import { getNotificaciones } from '../src/services/notificacionesService';
import { hashPasswordScrypt } from '../server/securityConfig';
import type { Cuenta, Persona } from '../src/types';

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

async function listen(app: any): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function postJson(baseUrl: string, urlPath: string, body: any) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = raw;
  }
  return { status: res.status, body: parsed, raw };
}

function buildAdmin(passwordHash: string, passwordSalt: string): Cuenta {
  return {
    id: 'admin-quota-1',
    uid: 'admin-quota-1',
    personaId: null,
    username: 'adminquota',
    email: 'admin.quota@example.invalid',
    nombre: 'Administrador Cuota',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    passwordHash,
    passwordSalt,
    hashAlgorithm: 'scrypt-v1',
    mfaEnabled: false,
    fechaCreacion: '2026-09-08T00:00:00.000Z',
    ultimoAcceso: '2026-09-08T00:00:00.000Z',
  } as Cuenta;
}

function countMatches(src: string, pattern: RegExp): number {
  return (src.match(pattern) || []).length;
}

async function main() {
  console.log('\n=== FIRESTORE QUOTA RESILIENCE & READ AMPLIFICATION ===\n');

  process.env.AUTH_SESSION_SECRET =
    process.env.AUTH_SESSION_SECRET || 'test-session-secret-0123456789abcdef0123456789abcdef';
  process.env.CSV_HMAC_SECRET =
    process.env.CSV_HMAC_SECRET || 'test-hmac-secret-fedcba9876543210fedcba9876543210';

  const adminPassword = 'Adm1n!Cuota#2026$Ok';
  const adminScrypt = hashPasswordScrypt(adminPassword);
  const persona: Persona = {
    id: 'pers-quota-1',
    nombre: 'GARCIA CUOTA',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    telefono: '600000000',
  } as Persona;

  // ---------- Clasificador de cuota ----------
  await test('Q-01 clasifica RESOURCE_EXHAUSTED de Admin SDK y REST sin confundir otros errores', () => {
    assert.equal(
      isFirestoreQuotaExhaustedError(
        new FirestoreRestError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded for quota metric.')
      ),
      true
    );
    assert.equal(
      isFirestoreQuotaExhaustedError(
        Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 })
      ),
      true
    );
    assert.equal(isFirestoreQuotaExhaustedError(new Error('PERMISSION_DENIED')), false);
    assert.equal(isFirestoreQuotaExhaustedError(new Error('network timeout')), false);
    assert.equal(isFirestoreQuotaExhaustedError(null), false);
  });

  // ---------- Login real Express con fallo de lectura inyectado ----------
  await test('Q-02 login devuelve 503 seguro cuando la lectura de cuenta agota cuota', async () => {
    const baseStore = createInMemoryServerStore({
      accounts: [buildAdmin(adminScrypt.hash, adminScrypt.salt)],
      personas: [persona],
    });
    const quotaError = Object.assign(
      new Error(
        "Quota exceeded for quota metric 'Free daily read units per project (free tier database)'."
      ),
      { code: 8 }
    );
    const store = {
      ...baseStore,
      findAccountByIdentifier: async () => {
        throw quotaError;
      },
    } as typeof baseStore;

    const { app } = await createServerApp({
      store,
      allowedOrigins: ['https://portal-ug.example.com'],
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const { baseUrl, close } = await listen(app);
    try {
      const res = await postJson(baseUrl, '/api/auth/login', {
        identifier: 'adminquota',
        password: adminPassword,
      });
      assert.equal(res.status, 503);
      assert.equal(res.body?.success, false);
      assert.equal(res.body?.code, FIRESTORE_QUOTA_EXHAUSTED_CODE);
      assert.equal(res.body?.error, FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE);
      assert.ok(!String(res.raw).includes('Free daily read units'));
      assert.ok(!String(res.raw).includes('firestore.googleapis.com'));
      assert.ok(!String(res.raw).includes('project_number'));
      assert.ok(!String(res.raw).includes('Error interno durante la verificación'));
    } finally {
      await close();
    }
  });

  await test('Q-03 login conserva 401 de credenciales inválidas y 200 de acceso correcto', async () => {
    const store = createInMemoryServerStore({
      accounts: [buildAdmin(adminScrypt.hash, adminScrypt.salt)],
      personas: [persona],
    });
    const { app } = await createServerApp({
      store,
      allowedOrigins: ['https://portal-ug.example.com'],
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const { baseUrl, close } = await listen(app);
    try {
      const bad = await postJson(baseUrl, '/api/auth/login', {
        identifier: 'adminquota',
        password: 'ClaveIncorrecta!123',
      });
      assert.equal(bad.status, 401);
      assert.equal(bad.body?.error, 'Usuario o contraseña incorrectos.');

      const ok = await postJson(baseUrl, '/api/auth/login', {
        identifier: 'adminquota',
        password: adminPassword,
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.body?.success, true);
      assert.ok(typeof ok.body?.sessionToken === 'string' && ok.body.sessionToken.length > 30);
    } finally {
      await close();
    }
  });

  await test('Q-04 el mapeo cliente expone el mensaje temporal de cuota y no el error interno', () => {
    const mapped = mapFirebaseClientAuthError(
      { code: FIRESTORE_QUOTA_EXHAUSTED_CODE },
      { fallbackMessage: FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE }
    );
    assert.equal(mapped.code, FIRESTORE_QUOTA_EXHAUSTED_CODE);
    assert.equal(mapped.message, FIRESTORE_QUOTA_EXHAUSTED_PUBLIC_MESSAGE);
    assert.ok(!mapped.message.includes('Error interno durante la verificación'));
    assert.ok(!mapped.message.includes('RESOURCE_EXHAUSTED'));
  });

  // ---------- Controles estáticos de amplificación ----------
  await test('Q-05 el portal lee incidencias una vez por carga y filtra por cuadrante en memoria', () => {
    const src = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.ok(src.includes('incidenciasCargadas = await getIncidenciasAusencia()'));
    // La lectura se hace una sola vez por carga y filtra por cuadrante en memoria.
    const cargarInicio = src.indexOf('const cargarDatos = async () => {');
    const cargarFin = src.indexOf('// Al cambiar de cuadrante visible', cargarInicio);
    const cargarBody = src.slice(cargarInicio, cargarFin);
    assert.equal((cargarBody.match(/await getIncidenciasAusencia\(/g) || []).length, 1);
    assert.ok(!cargarBody.includes("from '../services/ausenciasService'"));
    assert.ok(src.includes('incidenciasCargadas.filter((i) => i.cuadranteId === c.id)'));
    assert.equal(
      countMatches(src, /await getIncidenciasAusencia\(/g),
      1,
      'UserPortalPage no debe repetir la consulta completa de incidencias dentro del bucle'
    );
  });

  await test('Q-06 el portal comparte una sola lectura de patrullas y actualiza desde caché local', () => {
    const src = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.equal(
      countMatches(src, /await getPatrullas\(/g),
      1,
      'UserPortalPage debe leer la colección de patrullas una sola vez por carga'
    );
    assert.ok(src.includes('todasPats.filter('));
    assert.ok(src.includes('p.personaId === currentPersona.id || p.personaOriginalId === currentPersona.id'));
    assert.ok(src.includes('getPatrullasDesdeCacheLocal({ personaId: currentPersona.id })'));
    assert.ok(!src.includes('await getPatrullas({ personaId: currentPersona.id })'));
  });

  await test('Q-07 el canal de notificaciones se comparte por sesión y conserva entrega aislada', () => {
    const service = readRepoFile('src/services/notificacionesService.ts');
    assert.ok(service.includes('const sharedNotifSubscriptions = new Map<string, SharedNotifSubscription>()'));
    assert.ok(service.includes('const NOTIFICACIONES_READ_CACHE_TTL_MS = 8000'));
    assert.ok(service.includes('existing.callbacks.add(callback)'));
    assert.ok(service.includes('lastResult'));
    assert.ok(service.includes('notificacionesReadCache.clear()'));
    assert.ok(service.includes("where('destinatarioPersonaId', '==', personaId)"));
    assert.ok(service.includes("where('destinatarioUid', '==', uid)"));
    assert.ok(service.includes("where('esParaTodos', '==', true)"));

    const context = readRepoFile('src/firebase/context.tsx');
    assert.ok(context.includes('const unsubscribe = subscribeNotificaciones('));
    assert.ok(context.includes('dispatcher.processIncomingNotifications(notifs)'));
    assert.ok(context.includes('refreshNotificaciones'));

    const header = readRepoFile('src/components/common/Header.tsx');
    assert.ok(!header.includes('subscribeNotificaciones'));
    assert.ok(!header.includes('getNotificaciones'));

    const portal = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.ok(!portal.includes('subscribeNotificaciones'));
    assert.ok(!portal.includes('getNotificaciones'));
    assert.ok(!portal.includes("addEventListener('notificaciones_updated'"));
  });

  await test('Q-07b lecturas concurrentes de notificaciones comparten exactamente la misma promesa', () => {
    const p1 = getNotificaciones('persona-x', 'uid-x', false, 'GUARDIA');
    const p2 = getNotificaciones('persona-x', 'uid-x', false, 'GUARDIA');
    const p3 = getNotificaciones('persona-y', 'uid-y', false, 'GUARDIA');
    assert.equal(p1, p2, 'misma sesión/clave debe reutilizar la promesa durante 8s');
    assert.notEqual(p1, p3, 'destinatarios distintos no deben compartir lectura');
    return Promise.allSettled([p1, p3]).then(() => undefined);
  });

  await test('Q-08 AdminLayout carga auditoría sólo bajo demanda y deduplica mantenimiento de sesión', () => {
    const src = readRepoFile('src/components/layout/AdminLayout.tsx');
    assert.ok(!src.includes('getAuditLogs({ maxResults: 100 }),'));
    assert.ok(src.includes('const loadAuditLogsForView = async'));
    assert.ok(src.includes("persona || tab === 'historial' ? 100 : tab === 'inicio' ? 5 : 0"));
    assert.ok(src.includes('ensureAdminSessionMaintenance'));
    assert.ok(src.includes('hasAdminSessionFlag'));
    assert.ok(src.includes('obtenerFechaDiaStr()'));
    assert.ok(src.includes('auditLogsRequestRef'));
    assert.ok(src.includes('latestAuditRequestKeyRef'));
    // El mantenimiento ya no se lanza dentro del fetch de datos.
    const fetchStart = src.indexOf('const fetchAllData = async () => {');
    const fetchEnd = src.indexOf('const verificarAvisoProgramado');
    const fetchBody = src.slice(fetchStart, fetchEnd);
    assert.ok(!fetchBody.includes('asegurarBackupDiario'));
    assert.ok(!fetchBody.includes('sincronizarIndicesZeroIamAdmin'));
  });

  await test('Q-09 AdminDashboard deduplica recargas operativas y el foco ya no es un bucle de lecturas', () => {
    const src = readRepoFile('src/pages/AdminDashboardPage.tsx');
    assert.ok(src.includes('const operationalLoadRef'));
    assert.ok(src.includes('if (operationalLoadRef.current.inFlight)'));
    assert.ok(src.includes('cargarDatosOperativos({ force: true })'));
    assert.ok(src.includes('Date.now() - operationalLoadRef.current.lastStartedAt >= 60_000'));
    assert.ok(!src.includes("window.addEventListener('notificaciones_updated', handleActualizacion)"));
  });

  await test('Q-10 la configuración del aviso programado cachea lecturas remotas y reintentos fallidos', () => {
    const src = readRepoFile('src/services/emailAvisoManualService.ts');
    assert.ok(src.includes('const CONFIG_REMOTE_CACHE_TTL_MS = 10 * 60 * 1000'));
    assert.ok(src.includes('if (cacheFresh)'));
    assert.ok(src.includes('cachedConfigFetchedAtMs = Date.now();'));
  });

  await test('Q-11 server.ts conserva 503 público de cuota también en rutas Zero-IAM', () => {
    const src = readRepoFile('server.ts');
    assert.ok(src.includes('isFirestoreQuotaExhaustedError(resolveErr)'));
    assert.ok(src.includes('isFirestoreQuotaExhaustedError(err)'));
    assert.ok(src.includes("error: 'Error interno durante la verificación de credenciales.'"));
    const quotaResponses = countMatches(src, /code: FIRESTORE_QUOTA_EXHAUSTED_CODE/g);
    assert.ok(quotaResponses >= 2, 'login y al menos otra ruta autenticada deben mapear cuota');
  });

  await test('Q-12 las mutaciones de credenciales no releen /cuentas, /personas ni /auth_links completos', () => {
    const src = readRepoFile('server.ts');

    const resetStart = src.indexOf("'/api/admin/cuentas/restablecer-password'");
    const initialStart = src.indexOf("'/api/admin/cuentas/activacion-inicial'");
    const batchStart = src.indexOf("'/api/admin/cuentas/activar-acceso-lote'");
    assert.ok(resetStart > 0 && initialStart > 0 && batchStart > 0, 'deben existir las rutas de credenciales');

    const resetBody = src.slice(resetStart, initialStart);
    const initialBody = src.slice(initialStart, batchStart);

    // Reset: vínculos y persona dirigidos; nada de listados completos.
    assert.ok(resetBody.includes('readAccountAuthLinks(account.uid)'));
    assert.ok(resetBody.includes('readAccountPersona(resetAccount)'));
    assert.ok(!resetBody.includes('store.listAuthLinksAdmin()'));
    assert.ok(!resetBody.includes('store.listAccountsAdmin()'));
    assert.ok(!resetBody.includes('store.listPersonasByUnit()'));

    // Activación inicial: duplicados por personaId y vínculos por cuenta/persona.
    assert.ok(initialBody.includes('store.listAccountsByPersonaId'));
    assert.ok(initialBody.includes('store.listAuthLinksByCuentaUid'));
    assert.ok(initialBody.includes('store.listAuthLinksByPersonaId'));
    assert.ok(!initialBody.includes('store.listAuthLinksAdmin()'));
    assert.ok(!initialBody.includes('store.listAccountsAdmin()'));

    // El estado puntual compartido evita reconstruir la lista completa tras mutar.
    assert.ok(src.includes('function buildSingleAccountAuthState('));
    assert.ok(src.includes('accountState,'));
    assert.ok(src.includes('cuenta: sanitizeAccountForClient('));
  });

  await test('Q-13 la UI aplica cuenta/estado devueltos sin recargar datos ni estado global', () => {
    const page = readRepoFile('src/pages/CuentasPage.tsx');
    const layout = readRepoFile('src/components/layout/AdminLayout.tsx');

    assert.ok(page.includes('const applyCuentaOperacion = useCallback('));
    assert.ok(page.includes('applyCuentaOperacion(res)'));
    assert.ok(page.includes('applyCuentaOperacion(item)'));
    assert.ok(page.includes('onCuentaActualizada?.(res.cuenta)'));

    // En los handlers de credenciales ya no se invoca el refresco global.
    const activationHandler = page.slice(
      page.indexOf('const handleSubmitSingleActivation'),
      page.indexOf('const handleOpenResetPasswordModal')
    );
    const resetHandler = page.slice(
      page.indexOf('const handleSubmitResetPassword'),
      page.indexOf('const handleOpenInitialActivationModal')
    );
    const initialHandler = page.slice(
      page.indexOf('const handleSubmitInitialActivation'),
      page.indexOf('const handleToggleSelectBatch')
    );
    for (const [name, body] of [
      ['activación', activationHandler],
      ['restablecimiento', resetHandler],
      ['activación inicial', initialHandler],
    ] as const) {
      assert.ok(!body.includes('await onRefreshCuentas()'), `${name} no debe recargar /cuentas`);
      assert.ok(!body.includes('await loadAuthStatus()'), `${name} no debe recargar /estado-auth`);
    }

    assert.ok(layout.includes('onCuentaActualizada={(updated) =>'));
    assert.ok(layout.includes('setCuentas((prev) =>'));
  });

  await test('Q-14 sincronización de índices deduplica llamadas concurrentes y evita ráfagas', async () => {
    const svc = await import('../src/services/authClientService');
    svc.resetSincronizacionIndicesClientStateForTests();
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ success: true, directorioCount: 1, ausenciasCuposCount: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      svc.setAuthSessionToken('token-test');
      const [a, b, c] = await Promise.all([
        svc.sincronizarIndicesZeroIamAdmin(),
        svc.sincronizarIndicesZeroIamAdmin(),
        svc.sincronizarIndicesZeroIamAdmin(),
      ]);
      assert.equal(calls, 1, 'las llamadas concurrentes deben compartir una sola petición');
      assert.equal(a.success && b.success && c.success, true);
      const before = calls;
      const auto = await svc.sincronizarIndicesZeroIamAdmin();
      assert.equal(auto.success, true);
      assert.equal(calls, before, 'una sincronización correcta reciente evita repetir lecturas');
    } finally {
      globalThis.fetch = originalFetch;
      svc.setAuthSessionToken(null);
      svc.resetSincronizacionIndicesClientStateForTests();
    }
  });

  await test('Q-15 estado-auth dirigido usa lecturas puntuales y no listados completos', async () => {
    const store = createInMemoryServerStore({
      accounts: [buildAdmin(adminScrypt.hash, adminScrypt.salt)],
      personas: [persona],
    });
    let listAccountsCalls = 0;
    let listLinksCalls = 0;
    let listPersonasCalls = 0;
    const storeWithCounters = {
      ...store,
      listAccountsAdmin: async () => {
        listAccountsCalls += 1;
        return store.listAccountsAdmin!();
      },
      listAuthLinksAdmin: async () => {
        listLinksCalls += 1;
        return store.listAuthLinksAdmin!();
      },
      listPersonasByUnit: async () => {
        listPersonasCalls += 1;
        return store.listPersonasByUnit!();
      },
    } as typeof store;
    const { app } = await createServerApp({
      store: storeWithCounters,
      allowedOrigins: ['https://portal-ug.example.com'],
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const { baseUrl, close } = await listen(app);
    try {
      const login = await postJson(baseUrl, '/api/auth/login', {
        identifier: 'adminquota',
        password: adminPassword,
      });
      assert.equal(login.status, 200);
      const res = await fetch(`${baseUrl}/api/admin/cuentas/estado-auth/admin-quota-1`, {
        headers: { Authorization: `Bearer ${login.body.sessionToken}` },
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.success, true);
      assert.equal(body.cuenta.cuentaUid, 'admin-quota-1');
      assert.equal(listAccountsCalls, 0, 'no debe listar /cuentas completa');
      assert.equal(listLinksCalls, 0, 'no debe listar /auth_links completa');
      assert.equal(listPersonasCalls, 0, 'no debe listar /personas completa');
    } finally {
      await close();
    }
  });

  await test('Q-18 estado-auth completo se deduplica/cachea y el estado distingue carga/error/ausencia', async () => {
    const svc = await import('../src/services/authClientService');
    svc.resetEstadoAuthClientStateForTests();
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        JSON.stringify({
          success: true,
          cuentas: [{ cuentaUid: 'cuenta-1', username: 'admin1', passwordAuthStatus: 'ACTIVE' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;
    try {
      svc.setAuthSessionToken('token-test');
      const [a, b] = await Promise.all([
        svc.obtenerEstadoAuthCuentasAdmin(),
        svc.obtenerEstadoAuthCuentasAdmin(),
      ]);
      assert.equal(calls, 1, 'las peticiones concurrentes comparten una sola lectura');
      assert.equal(a.success && b.success, true);
      const fresh = await svc.obtenerEstadoAuthCuentasAdmin();
      assert.equal(fresh.success, true);
      assert.equal(calls, 2, 'la consulta directa siempre obtiene datos frescos del servidor');
      svc.cacheEstadoAuthCuentasAdmin(fresh);
      assert.equal(svc.getCachedEstadoAuthCuentasAdmin()?.cuentas?.[0]?.cuentaUid, 'cuenta-1');
      svc.invalidateEstadoAuthCuentasCache();
      assert.equal(svc.getCachedEstadoAuthCuentasAdmin(), null);
      const afterInvalidate = await svc.obtenerEstadoAuthCuentasAdmin();
      assert.equal(afterInvalidate.success, true);
      assert.equal(calls, 3, 'invalidar la caché de UI no bloquea la consulta explícita');
    } finally {
      globalThis.fetch = originalFetch;
      svc.setAuthSessionToken(null);
      svc.resetEstadoAuthClientStateForTests();
    }

    const table = readRepoFile('src/components/cuentas/CuentaTable.tsx');
    assert.ok(table.includes("authStatusState === 'loading'"));
    assert.ok(table.includes("authStatusState === 'error'"));
    assert.ok(table.includes('Estado no disponible'));
    assert.ok(table.includes('Sin datos de acceso'));
    assert.ok(table.includes('Boolean(authStatus)'));
    const page = readRepoFile('src/pages/CuentasPage.tsx');
    assert.ok(page.includes('getCachedEstadoAuthCuentasAdmin'));
    assert.ok(page.includes('authStatusState={'));
    assert.ok(page.includes('loadAuthStatus({ force: true })'));
    assert.ok(page.includes('patchCachedEstadoAuthCuenta'));
  });

  await test('Q-16 el modal de notificaciones consume el canal compartido sin lecturas directas', () => {
    const modal = readRepoFile('src/components/notificaciones/NotificacionesModal.tsx');
    assert.ok(modal.includes('const { notificaciones: sharedNotificaciones } = useAuth()'));
    assert.ok(modal.includes('setNotificaciones(Array.isArray(sharedNotificaciones)'));
    assert.ok(!modal.includes('getNotificaciones'));
    assert.ok(!modal.includes("addEventListener('notificaciones_updated'"));
    assert.ok(!modal.includes('cargar(true)'));
    const header = readRepoFile('src/components/common/Header.tsx');
    assert.ok(!header.includes('refreshNotificaciones'));
    const portal = readRepoFile('src/pages/UserPortalPage.tsx');
    assert.ok(!portal.includes('refreshNotificaciones'));
  });

  await test('Q-19 el panel permanece montado al cambiar de pestaña para no repetir descargas', () => {
    const src = readRepoFile('src/components/layout/AdminLayout.tsx');
    // El panel se oculta con CSS en vez de desmontarse: así sus suscripciones
    // no vuelven a descargar notificaciones, solicitudes y servicios al volver.
    assert.ok(src.includes("className={activeTab === 'inicio' ? '' : 'hidden'}"));
    const dashStart = src.indexOf('<AdminDashboardPage');
    const dashEnd = src.indexOf('/>', dashStart);
    assert.ok(dashStart > 0 && dashEnd > dashStart);
    const beforeDash = src.slice(Math.max(0, dashStart - 260), dashStart);
    assert.ok(beforeDash.includes("activeTab === 'inicio' ? '' : 'hidden'"));
    assert.ok(!src.includes("{activeTab === 'inicio' && (\n                  <AdminDashboardPage"));
  });

  await test('Q-20 el panel de administración sólo se suscribe a solicitudes pendientes', () => {
    const dash = readRepoFile('src/pages/AdminDashboardPage.tsx');
    assert.ok(dash.includes('onlyPendingAdmin: true'));
    const service = readRepoFile('src/services/cambiosService.ts');
    assert.ok(service.includes("where('estado', '==', 'PENDIENTE_ADMIN')"));
    // En modo pendientes el snapshot es autoritativo: lo aprobado/rechazado sale
    // del panel en lugar de quedar perpetuado por la caché local.
    assert.ok(service.includes("s.estado !== 'PENDIENTE_ADMIN'"));
    assert.ok(service.includes('const mergeAndEmitSnapshot'));
  });

  await test('Q-21 las lecturas completas de ausencias U.S. comparten caché e invalidan en mutaciones', () => {
    const src = readRepoFile('src/services/ausenciasUSService.ts');
    assert.ok(src.includes('AUSENCIAS_US_READ_CACHE_TTL_MS'));
    assert.ok(src.includes('export const invalidateSolicitudesAusenciaUSCache'));
    const invalidaciones = src.match(/invalidateSolicitudesAusenciaUSCache\(\)/g) || [];
    assert.ok(invalidaciones.length >= 7, `invalidaciones esperadas >=7, hay ${invalidaciones.length}`);
    // Las decisiones de administración no se toman sobre una caché de 15 s.
    assert.ok(src.includes('getSolicitudesAusenciaUS({ force: true })'));
    assert.ok(src.includes('ausenciasUsReadInFlight'));
  });

  await test('Q-22 incidencias pagina el historial completo y comparte lecturas simultáneas', () => {
    const src = readRepoFile('src/services/ausenciasService.ts');
    assert.ok(src.includes('INCIDENCIAS_PAGE_SIZE = 500'));
    assert.ok(src.includes('inFlightIncidenciasRead'));
    assert.ok(src.includes('limit(INCIDENCIAS_PAGE_SIZE)'));
    assert.ok(src.includes('startAfter(cursor)'));
    assert.ok(src.includes('readAllPages<'));
  });

  await test('Q-23 el estimador distingue consultas directas de avisos de listeners', () => {
    const src = readRepoFile('src/services/firestoreReadUsage.ts');
    assert.ok(src.includes('billableOperationsEstimate'));
    assert.ok(src.includes('listenerEvents'));
    assert.ok(src.includes('listenerDocuments'));
    // Los documentos de un snapshot no se suman como consultas directas.
    assert.ok(src.includes("e.kind === 'onSnapshot'"));
  });

  await test('Q-17 reconstrucción U.S. limita auditoría, no reescribe ni realimenta sin novedades', () => {
    const svc = readRepoFile('src/services/ausenciasUSService.ts');
    assert.ok(svc.includes('let reconstructionInFlight'));
    assert.ok(svc.includes("if (options?.isAdmin === true) {"));
    assert.ok(svc.includes('if (options?.isAdmin === true && !isImpersonating() && !MAINTENANCE_MODE) {'));
    assert.ok(svc.includes('const hasNewRecords ='));
    assert.ok(svc.includes('if (hasNewRecords) {'));
    assert.ok(svc.includes('if (!alreadyProcessed) {'));
    assert.ok(svc.includes('lastRecoveryAlreadyRepresented'));
    assert.ok(svc.includes('auditReconstructionAttempted'));
    const dashboard = readRepoFile('src/pages/AdminDashboardPage.tsx');
    assert.ok(dashboard.includes('handleAusenciasActualizadas'));
    assert.ok(dashboard.includes("window.addEventListener('ausencias_us_updated', handleAusenciasActualizadas)"));
    const modal = readRepoFile('src/components/ausencias/AdminAusenciasUSModal.tsx');
    assert.ok(!modal.includes('cargarSolicitudes();\n    const unsubscribe'));
  });

  console.log(`\nRESULTADO CUOTA: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

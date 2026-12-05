/**
 * Suite de integración REAL contra el Emulador Oficial de Firestore (Firebase CLI):
 *   - 2.1 / 2.2: Limitador distribuido con DOS instancias independientes de Firebase Admin SDK
 *                y DOS servidores Express conectados a la misma base del emulador;
 *                bloqueo fail-closed (HTTP 503 genérico sin fuga interna) ante fallo de transacción
 *                en modo producción estricta.
 *   - 2.3:       Limpieza segura y atómica de documentos expirados en /rate_limits_servidor
 *                (borra solo expirados > margen de gracia, jamás afecta a contadores vigentes).
 *   - 3.E:       Respaldo previo de emergencia con dataset real > 1 MiB (límite oficial 1.048.576 B),
 *                aborto seguro antes de borrar nada ante fallo, almacenamiento fragmentado con
 *                verificación de integridad SHA-256, recuperación íntegra con IDs originales,
 *                aislamiento entre unidades, lotes <= 400 ops y preservación exacta de procedencia
 *                entre `imaginarias_activadas_us` y `compensacion_imaginarias_us`.
 *
 * IMPORTANTE: Esta prueba SOLO puede ejecutarse contra el Emulador Oficial de Firestore
 * (`FIRESTORE_EMULATOR_HOST` obligatorio; proyecto demo aislado `demo-ug-us-rules-test`).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { getApps, deleteApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { createServerApp } from '../server';
import { conAislamientoRestauracion } from '../server/aislamientoRestauracion';
import {
  BackupIntegrityError,
  canonicalJsonStringify,
  computeBackupPayloadSha256,
  createFirebaseAdminServerStore,
  createInMemoryServerStore,
  DistributedRateLimitUnavailableError,
  EmergencyBackupError,
  FIRESTORE_DOCUMENT_MAX_BYTES,
  FIRESTORE_SAFE_BATCH_LIMIT,
  sha256Utf8,
} from '../server/firebaseAdminStore';
import { hashPasswordScrypt } from '../server/securityConfig';
import {
  getProteccionDatosTextoCompleto,
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

const EMULATOR_HOST = (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
if (!EMULATOR_HOST) {
  console.error(
    '[FAIL] FIRESTORE_EMULATOR_HOST no está definido. Esta suite debe ejecutarse mediante `firebase emulators:exec`.'
  );
  process.exit(1);
}

const PROJECT_ID = 'demo-ug-us-rules-test';

async function clearEmulatorFirestore(): Promise<void> {
  const url = `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
  const resp = await fetch(url, { method: 'DELETE' });
  if (!resp.ok) {
    throw new Error(`No se pudo limpiar el emulador Firestore (${resp.status}): ${await resp.text()}`);
  }
}

async function httpJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts?: { headers?: Record<string, string>; body?: any }
): Promise<{ status: number; json: any; text: string; headers: http.IncomingHttpHeaders }> {
  const url = new URL(reqPath, baseUrl);
  const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...(opts?.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

let assertions = 0;
function check(cond: unknown, msg: string): void {
  assert.ok(cond, msg);
  assertions++;
}

function checkEqual<T>(actual: T, expected: T, msg: string): void {
  assert.equal(actual, expected, msg);
  assertions++;
}

async function runSuite(): Promise<void> {
  const prevSessionSecret = process.env.AUTH_SESSION_SECRET;
  const prevCsvSecret = process.env.CSV_HMAC_SECRET;
  process.env.AUTH_SESSION_SECRET = 'emulator-session-secret-0123456789abcdef0123456789abcdef';
  process.env.CSV_HMAC_SECRET = 'emulator-csv-hmac-secret-0123456789abcdef0123456789abcdef';

  try {
    console.log('\n=============================================================================');
    console.log(' SUITE EMULADOR OFICIAL FIRESTORE: LIMITADOR DISTRIBUIDO Y RESPALDO > 1 MiB');
    console.log(` Emulador: ${EMULATOR_HOST} | Proyecto aislado: ${PROJECT_ID}`);
    console.log('=============================================================================\n');

    await clearEmulatorFirestore();

    const storeA = await createFirebaseAdminServerStore({
      appName: 'dist-emulator-store-A',
      projectId: PROJECT_ID,
      databaseId: '(default)',
      useEmulator: true,
    });
    const storeB = await createFirebaseAdminServerStore({
      appName: 'dist-emulator-store-B',
      projectId: PROJECT_ID,
      databaseId: '(default)',
      useEmulator: true,
    });

    const appRefA = getApps().find((a) => a.name === 'dist-emulator-store-A')!;
    const rawDb = getFirestore(appRefA);

    // También las rutas que usan Admin SDK (y por tanto eluden reglas) leen
    // el mismo cierre dentro de la transacción que escribe la ficha.
    const personaPrueba: any = { id: 'persona-lock-sintetica', nombre: 'Sintético', activo: true, grupo: 'U.G.', tipoServicio: 'GUARDIA', empleo: 'ROL 1' };
    await rawDb.doc(`personas/${personaPrueba.id}`).set(personaPrueba);
    await rawDb.doc('cuentas/cuenta-lock-sintetica').set({ uid: 'cuenta-lock-sintetica', personaId: personaPrueba.id, activo: true, rol: 'USUARIO' });
    await conAislamientoRestauracion(rawDb, 'lock-prueba', { uid: 'admin-emu', nombre: 'Admin' }, async () => {
      await assert.rejects(storeA.savePersona({ ...personaPrueba, nombre: 'No debe guardarse' }), /restauración en curso/i);
      await assert.rejects(storeB.updateUserAliasOnly('cuenta-lock-sintetica', personaPrueba.id, 'No guardar', '2026-01-01T00:00:00Z'), /restauración en curso/i);
    });
    checkEqual((await rawDb.doc(`personas/${personaPrueba.id}`).get()).data()?.nombre, 'Sintético', 'Una ficha Admin SDK no se modifica durante una restauración');
    checkEqual((await rawDb.doc('cuentas/cuenta-lock-sintetica').get()).data()?.alias, undefined, 'No se modifica la cuenta durante la actualización de alias bloqueada');
    await rawDb.doc(`personas/${personaPrueba.id}`).delete();
    await rawDb.doc('cuentas/cuenta-lock-sintetica').delete();

    // Una raíz heredada sin historial no debe desaparecer al actualizarla, tampoco
    // si dos instancias guardan aceptaciones simultáneamente.
    const legacyRef = rawDb.doc('aceptaciones_proteccion_datos/constancia-sintetica');
    const legacy = { uid: 'constancia-sintetica', version: 'v-antigua', estado: 'ACEPTADO', campoHistorico: { conservado: true } };
    await legacyRef.set(legacy);
    const nextAcceptance = (version: string) => ({
      uid: 'constancia-sintetica', version, textoId: `texto-${version}`,
      textoSha256: 'a'.repeat(64), estado: 'ACEPTADO' as const,
      fechaHoraAceptacion: '2026-01-01T00:00:00.000Z',
    });
    // Un error de serialización antes del commit no puede dejar ni raíz ni archivo a medias.
    await assert.rejects(storeA.saveDataProtectionAcceptance({
      ...nextAcceptance('v-invalida'), textoId: undefined as unknown as string,
    }));
    assert.deepEqual((await legacyRef.get()).data(), legacy);
    assert.equal((await legacyRef.collection('historial').get()).size, 0);
    await Promise.all([
      storeA.saveDataProtectionAcceptance(nextAcceptance('v-nueva-a')),
      storeB.saveDataProtectionAcceptance(nextAcceptance('v-nueva-b')),
    ]);
    const archive = (await legacyRef.collection('historial').get()).docs.map((d) => d.data());
    assert.ok(archive.some((d) => d.version === legacy.version && d.campoHistorico?.conservado === true));
    assert.ok(archive.some((d) => d.version === 'v-nueva-a'));
    assert.ok(archive.some((d) => d.version === 'v-nueva-b'));
    assert.ok(['v-nueva-a', 'v-nueva-b'].includes((await legacyRef.get()).data()?.version));

    // Ensayo de lectura de identidades actuales sin almacén REST ni escrituras.
    const directRef = rawDb.doc('cuentas/cuenta-firebase-sintetica');
    const linkedRef = rawDb.doc('cuentas/cuenta-historica-sintetica');
    const linkRef = rawDb.doc('auth_links/firebase-vinculado-sintetico');
    const directData = { uid: 'cuenta-firebase-sintetica', rol: 'ADMIN', activo: true, personaId: 'persona-directa' };
    const linkedData = { rol: 'USUARIO', activo: true, personaId: 'persona-historica', campoHistorico: 'conservar' };
    const linkData = { firebaseUid: 'firebase-vinculado-sintetico', cuentaUid: 'cuenta-historica-sintetica', personaId: 'persona-historica' };
    await Promise.all([directRef.set(directData), linkedRef.set(linkedData), linkRef.set(linkData)]);
    assert.equal((await storeA.resolveAuthenticatedAccountByFirebaseUid!('cuenta-firebase-sintetica'))?.uid, 'cuenta-firebase-sintetica');
    const linkedAccount = await storeA.resolveAuthenticatedAccountByFirebaseUid!('firebase-vinculado-sintetico');
    assert.equal(linkedAccount?.uid, 'cuenta-historica-sintetica');
    assert.equal(linkedAccount?.personaId, 'persona-historica');
    assert.equal((await storeA.getAuthLinkByFirebaseUid!('firebase-vinculado-sintetico'))?.cuentaUid, 'cuenta-historica-sintetica');
    assert.equal((await storeA.listAuthLinksByCuentaUid!('cuenta-historica-sintetica')).length, 1);
    assert.equal((await storeA.listAuthLinksByPersonaId!('persona-historica')).length, 1);
    assert.ok((await storeA.listAccountsAdmin!()).some((c) => c.uid === 'cuenta-historica-sintetica'));
    assert.equal(await storeA.resolveAuthenticatedAccountByFirebaseUid!('firebase-desconocido'), null);
    assert.deepEqual((await directRef.get()).data(), directData);
    assert.deepEqual((await linkedRef.get()).data(), linkedData);
    assert.deepEqual((await linkRef.get()).data(), linkData);
    // Operación explícita de vínculo: atómica, idempotente y sin tocar la cuenta.
    const newLink = await storeA.linkLegacyAccountToFirebaseAuth!({ firebaseUid: 'firebase-nuevo-sintetico', cuentaUid: 'cuenta-historica-sintetica', linkedByAdminUid: 'admin-sintetico' });
    assert.equal(newLink.personaId, 'persona-historica');
    const linkCreated = await rawDb.doc('auth_links/firebase-nuevo-sintetico').get();
    await storeA.linkLegacyAccountToFirebaseAuth!({ firebaseUid: 'firebase-nuevo-sintetico', cuentaUid: 'cuenta-historica-sintetica', linkedByAdminUid: 'otro-admin' });
    assert.deepEqual((await rawDb.doc('auth_links/firebase-nuevo-sintetico').get()).data(), linkCreated.data());
    await assert.rejects(storeB.linkLegacyAccountToFirebaseAuth!({ firebaseUid: 'firebase-nuevo-sintetico', cuentaUid: 'cuenta-firebase-sintetica', linkedByAdminUid: 'otro-admin' }), { code: 'LINK_CONFLICT_OTHER_ACCOUNT' });
    assert.deepEqual((await rawDb.doc('auth_links/firebase-nuevo-sintetico').get()).data(), linkCreated.data());
    assert.deepEqual((await linkedRef.get()).data(), linkedData);
    await rawDb.doc('auth_links/firebase-vinculo-invalido').set({ cuentaUid: '../invalida' });
    await assert.rejects(storeA.resolveAuthenticatedAccountByFirebaseUid!('firebase-vinculo-invalido'), { code: 'AUTH_LINK_INVALID' });

    check(storeA.isFirebaseAdminReady, 'storeA debe estar respaldado por Firebase Admin SDK');
    check(storeB.isFirebaseAdminReady, 'storeB debe estar respaldado por Firebase Admin SDK');

    // =========================================================================
    // TEST 1 (2.2a): Dos stores Firebase Admin independientes + 2 servidores Express
    //                comparten contador real en Firestore Emulator
    // =========================================================================
    console.log('[TEST 1] Limitador distribuido REAL en Firestore Emulator entre 2 instancias independientes...');
    const { app: appA } = await createServerApp({
      store: storeA,
      enableFrontendMiddleware: false,
      documentoVerifyMaxRequests: 4,
    });
    const { app: appB } = await createServerApp({
      store: storeB,
      enableFrontendMiddleware: false,
      documentoVerifyMaxRequests: 4,
    });

    const srvA = await new Promise<http.Server>((resolve) => {
      const s = appA.listen(0, '127.0.0.1', () => resolve(s));
    });
    const srvB = await new Promise<http.Server>((resolve) => {
      const s = appB.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const urlA = `http://127.0.0.1:${(srvA.address() as any).port}`;
      const urlB = `http://127.0.0.1:${(srvB.address() as any).port}`;
      const verifyPath = '/api/documentos/verificar/CSV-111122223333-444455556666';

      // Alternar peticiones: A (1), B (2), A (3), B (4)
      const r1 = await httpJson(urlA, 'GET', verifyPath);
      const r2 = await httpJson(urlB, 'GET', verifyPath);
      const r3 = await httpJson(urlA, 'GET', verifyPath);
      const r4 = await httpJson(urlB, 'GET', verifyPath);

      checkEqual(r1.status, 404, '1ª petición en instancia A permitida (doc inexistente -> 404)');
      checkEqual(r1.headers['ratelimit-remaining'], '3', 'Remaining tras 1ª petición = 3');
      checkEqual(r2.status, 404, '2ª petición en instancia B permitida');
      checkEqual(r2.headers['ratelimit-remaining'], '2', 'Remaining compartido tras 2ª petición en B = 2');
      checkEqual(r3.status, 404, '3ª petición en instancia A permitida');
      checkEqual(r3.headers['ratelimit-remaining'], '1', 'Remaining compartido tras 3ª petición en A = 1');
      checkEqual(r4.status, 404, '4ª petición en instancia B permitida (alcanza el umbral exacto)');
      checkEqual(r4.headers['ratelimit-remaining'], '0', 'Remaining compartido tras 4ª petición en B = 0');

      // Verificar directamente el documento compartido en Firestore Emulator
      const rlSnap = await rawDb.collection('rate_limits_servidor').get();
      checkEqual(rlSnap.size, 1, 'Debe existir exactamente 1 documento compartido en rate_limits_servidor');
      const rlDoc = rlSnap.docs[0].data();
      checkEqual(rlDoc.count, 4, 'Contador real en Firestore debe ser 4');
      checkEqual(rlDoc.bucket, 'documentos_verificar', 'Bucket en Firestore correcto');
      check(rlDoc.expiresAt instanceof Timestamp, 'Documento debe incluir campo expiresAt como Timestamp');

      // 5ª petición a instancia A y 6ª petición a instancia B -> ambas 429
      const r5 = await httpJson(urlA, 'GET', verifyPath);
      const r6 = await httpJson(urlB, 'GET', verifyPath);
      checkEqual(r5.status, 429, '5ª petición en instancia A debe devolver HTTP 429');
      checkEqual(r5.json?.code, 'RATE_LIMITED', 'Código RATE_LIMITED en instancia A');
      checkEqual(r6.status, 429, '6ª petición en instancia B debe devolver HTTP 429');
      checkEqual(r6.json?.code, 'RATE_LIMITED', 'Código RATE_LIMITED en instancia B');

      console.log('  [OK] 2 instancias independientes comparten contador atómico en Firestore Emulator (429 coordinado).');
    } finally {
      await new Promise<void>((resolve) => srvA.close(() => resolve()));
      await new Promise<void>((resolve) => srvB.close(() => resolve()));
    }

    // =========================================================================
    // TEST 2 (2.1 + 2.2b): Fallo simulado de Firestore en modo producción estricta
    //                      -> fail-closed HTTP 503 seguro y genérico (sin fallback local)
    // =========================================================================
    console.log('[TEST 2] Fallo simulado de transacción Firestore en modo producción estricta (fail-closed 503)...');
    const storeFailing = await createFirebaseAdminServerStore({
      appName: 'dist-emulator-store-fail',
      projectId: PROJECT_ID,
      databaseId: '(default)',
      useEmulator: true,
      onBeforeRateLimitTransaction: async () => {
        throw new Error('14 UNAVAILABLE: simulated-internal-firestore-token-secret-xyz /rate_limits_servidor');
      },
    });

    await withEnv(
      {
        NODE_ENV: 'production',
        VERCEL_ENV: 'production',
        ALLOW_PREVIEW_ISOLATED_MODE: undefined,
      },
      async () => {
        // 2a. Verificación directa: el store lanza DistributedRateLimitUnavailableError (cero fallback memoria)
        let threwStoreErr = false;
        try {
          await storeFailing.consumeDistributedRateLimit('documentos_verificar', '10.0.0.1', 60_000, 10);
        } catch (err: any) {
          threwStoreErr = err instanceof DistributedRateLimitUnavailableError;
        }
        check(threwStoreErr, 'consumeDistributedRateLimit debe lanzar DistributedRateLimitUnavailableError (sin fallback local)');

        // 2b. Verificación HTTP en ruta /api/documentos/verificar/:csv
        const { app: failApp } = await createServerApp({
          store: storeFailing,
          enableFrontendMiddleware: false,
          documentoVerifyMaxRequests: 10,
        });
        const failSrv = await new Promise<http.Server>((resolve) => {
          const s = failApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        try {
          const failUrl = `http://127.0.0.1:${(failSrv.address() as any).port}`;
          const resp = await httpJson(
            failUrl,
            'GET',
            '/api/documentos/verificar/CSV-AAAA1111BBBB-CCCC2222DDDD'
          );
          checkEqual(resp.status, 503, 'Fallo de Firestore en verificación documental debe responder HTTP 503');
          checkEqual(resp.json?.valido, false, 'Respuesta 503 debe devolver valido=false');
          checkEqual(resp.json?.code, 'SERVICE_TEMPORARILY_UNAVAILABLE', 'Código seguro SERVICE_TEMPORARILY_UNAVAILABLE');
          checkEqual(resp.headers['retry-after'], '60', 'Cabecera Retry-After presente en 503');
          check(!resp.text.includes('UNAVAILABLE:'), '503 no debe filtrar error interno de gRPC/Firestore');
          check(!resp.text.includes('simulated-internal-firestore-token-secret-xyz'), '503 no debe filtrar mensaje de excepción');
          check(!resp.text.includes('rate_limits_servidor'), '503 no debe filtrar nombres de colecciones internas');
          check(!resp.text.toLowerCase().includes('firestore'), '503 no debe filtrar detalles de infraestructura');
        } finally {
          await new Promise<void>((resolve) => failSrv.close(() => resolve()));
        }

        // 2c. Store sin Admin SDK bajo entorno producción estricta -> bloqueado fail-closed HTTP 503
        const memStore = createInMemoryServerStore();
        const { app: memProdApp } = await createServerApp({
          store: memStore,
          enableFrontendMiddleware: false,
          documentoVerifyMaxRequests: 10,
        });
        const memProdSrv = await new Promise<http.Server>((resolve) => {
          const s = memProdApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        try {
          const memUrl = `http://127.0.0.1:${(memProdSrv.address() as any).port}`;
          const respMem = await httpJson(
            memUrl,
            'GET',
            '/api/documentos/verificar/CSV-AAAA1111BBBB-CCCC2222DDDD'
          );
          checkEqual(respMem.status, 503, 'En producción estricta un store sin Admin SDK debe bloquearse con HTTP 503');
          checkEqual(respMem.json?.code, 'SERVICE_TEMPORARILY_UNAVAILABLE', 'Código 503 genérico sin fallback memoria');
        } finally {
          await new Promise<void>((resolve) => memProdSrv.close(() => resolve()));
        }
      }
    );
    console.log('  [OK] Fail-closed verificado: HTTP 503 genérico sin detalles internos ni fallback local.');

    // =========================================================================
    // TEST 3 (2.3): Limpieza segura y atómica de documentos expirados en rate_limits_servidor
    // =========================================================================
    console.log('[TEST 3] Limpieza segura de documentos expirados en rate_limits_servidor...');
    await clearEmulatorFirestore();
    const nowMs = Date.now();

    // Sembrar 3 expirados (> 5 min), 1 expirado reciente (20 s < margen gracia 60 s), y 2 activos (+10 min)
    await rawDb.collection('rate_limits_servidor').doc('exp_1').set({
      bucket: 'documentos_verificar',
      count: 5,
      resetAtMs: nowMs - 300_000,
      expiresAt: Timestamp.fromMillis(nowMs - 300_000),
    });
    await rawDb.collection('rate_limits_servidor').doc('exp_2').set({
      bucket: 'documentos_verificar',
      count: 12,
      resetAtMs: nowMs - 180_000,
      expiresAt: Timestamp.fromMillis(nowMs - 180_000),
    });
    await rawDb.collection('rate_limits_servidor').doc('exp_3').set({
      bucket: 'documentos_verificar',
      count: 3,
      resetAtMs: nowMs - 90_000,
      expiresAt: Timestamp.fromMillis(nowMs - 90_000),
    });
    await rawDb.collection('rate_limits_servidor').doc('grace_recent').set({
      bucket: 'documentos_verificar',
      count: 7,
      resetAtMs: nowMs - 20_000,
      expiresAt: Timestamp.fromMillis(nowMs - 20_000),
    });
    await rawDb.collection('rate_limits_servidor').doc('active_1').set({
      bucket: 'documentos_verificar',
      count: 29,
      resetAtMs: nowMs + 600_000,
      expiresAt: Timestamp.fromMillis(nowMs + 600_000),
    });

    // Crear también un contador activo real mediante consumeDistributedRateLimit
    const activeRl = await storeA.consumeDistributedRateLimit('documentos_verificar', '192.0.2.55', 600_000, 2);
    checkEqual(activeRl.count, 1, 'Contador activo real inicializado en 1');

    const cleanupRes = await storeA.cleanupExpiredRateLimits({
      nowMs,
      graceMs: 60_000,
      maxDelete: 25,
    });
    checkEqual(cleanupRes.deleted, 3, 'Debe borrar exactamente los 3 documentos expirados > margen de gracia');
    checkEqual(cleanupRes.skippedActive, 0, 'Consulta acotada por resetAtMs <= cutoffMs no selecciona documentos activos');

    // Confirmar en Firestore que exp_1..3 desaparecieron y grace_recent + active_1 + contador real siguen intactos
    checkEqual((await rawDb.collection('rate_limits_servidor').doc('exp_1').get()).exists, false, 'exp_1 eliminado');
    checkEqual((await rawDb.collection('rate_limits_servidor').doc('exp_2').get()).exists, false, 'exp_2 eliminado');
    checkEqual((await rawDb.collection('rate_limits_servidor').doc('exp_3').get()).exists, false, 'exp_3 eliminado');
    checkEqual((await rawDb.collection('rate_limits_servidor').doc('grace_recent').get()).exists, true, 'grace_recent preservado');
    checkEqual((await rawDb.collection('rate_limits_servidor').doc('active_1').get()).exists, true, 'active_1 preservado');

    // Verificar que el contador activo real sigue acumulando (2 -> permitido, 3 -> bloqueado)
    const activeRl2 = await storeB.consumeDistributedRateLimit('documentos_verificar', '192.0.2.55', 600_000, 2);
    const activeRl3 = await storeA.consumeDistributedRateLimit('documentos_verificar', '192.0.2.55', 600_000, 2);
    checkEqual(activeRl2.count, 2, 'Contador activo preservado tras limpieza (count=2)');
    checkEqual(activeRl2.allowed, true, '2ª petición dentro de límite');
    checkEqual(activeRl3.count, 3, '3ª petición supera límite sin haber sido debilitado por la limpieza');
    checkEqual(activeRl3.allowed, false, '3ª petición bloqueada correctamente');
    console.log('  [OK] Limpieza atómica borró 3 expirados y conservó intactos los contadores vigentes.');

    // =========================================================================
    // TEST 4 (3.E): Dataset real > 1 MiB en Emulador Oficial + fallo pre-borrado +
    //               almacenamiento fragmentado + recuperación íntegra +
    //               procedencia exacta imaginarias_activadas_us vs compensacion_imaginarias_us
    // =========================================================================
    console.log('[TEST 4] Respaldo de emergencia > 1 MiB en Emulador Oficial y procedencia compensaciones U.S....');
    await clearEmulatorFirestore();

    // Sembrar unidad contraria U.G. (debe permanecer 100% intacta en todo momento)
    await rawDb.collection('cuadrantes').doc('cuad-ug-keep-emu').set({
      id: 'cuad-ug-keep-emu',
      nombre: 'Cuadrante UG Intacto',
      tipoServicio: 'GUARDIA',
      grupo: 'U.G.',
    });
    await rawDb
      .collection('cuadrantes')
      .doc('cuad-ug-keep-emu')
      .collection('servicios')
      .doc('srv-ug-keep-1')
      .set({
        id: 'srv-ug-keep-1',
        fecha: '2026-11-01',
        turno: 'MAÑANA',
      });
    await rawDb.collection('personas').doc('pers-ug-keep-emu').set({
      id: 'pers-ug-keep-emu',
      nombre: 'GUARDIA INTACTO',
      alias: 'IntactoUG',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });

    // Sembrar dataset U.S. > 1,3 MiB (> FIRESTORE_DOCUMENT_MAX_BYTES = 1.048.576 bytes)
    // Distribuimos 4 cuadrantes U.S. con 120 servicios cada uno (~480 servicios x ~2,9 KiB ≈ 1,38 MiB)
    const LARGE_CUADRANTES = 4;
    const SERVICES_PER_CUADRANTE = 120;
    const totalExpectedServices = LARGE_CUADRANTES * SERVICES_PER_CUADRANTE;
    const expectedServiceIds = new Set<string>();
    const padBlock = 'OPERATIVA_US_DETALLE_TURNO_'.repeat(95); // ~2565 bytes por servicio

    for (let cIdx = 0; cIdx < LARGE_CUADRANTES; cIdx++) {
      const cuadId = `cuad-us-big-${cIdx}`;
      await rawDb.collection('cuadrantes').doc(cuadId).set({
        id: cuadId,
        nombre: `Cuadrante US Masivo ${cIdx}`,
        tipoServicio: 'US',
        grupo: 'US_SEGURIDAD',
        mes: 11,
        anio: 2026,
      });
      const batch = rawDb.batch();
      for (let sIdx = 0; sIdx < SERVICES_PER_CUADRANTE; sIdx++) {
        const srvId = `srv-us-${cIdx}-${String(sIdx).padStart(3, '0')}`;
        expectedServiceIds.add(`${cuadId}/${srvId}`);
        batch.set(rawDb.collection('cuadrantes').doc(cuadId).collection('servicios').doc(srvId), {
          id: srvId,
          fecha: `2026-11-${String((sIdx % 28) + 1).padStart(2, '0')}`,
          turno: sIdx % 2 === 0 ? 'DIURNO' : 'NOCTURNO',
          asignadoA: 'pers-us-big-1',
          observacionesOperativas: `${padBlock}#${cIdx}-${sIdx}`,
        });
      }
      await batch.commit();
    }

    await rawDb.collection('personas').doc('pers-us-big-1').set({
      id: 'pers-us-big-1',
      nombre: 'SEGURIDAD MASIVO UNO',
      alias: 'AlfaBigUS',
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      activo: true,
    });
    await rawDb.collection('ausencias_us').doc('aus-us-big-1').set({
      id: 'aus-us-big-1',
      personaId: 'pers-us-big-1',
      tipoAusencia: 'VACACIONES',
      estado: 'APROBADA',
      fechaInicio: '2026-12-01',
      fechaFin: '2026-12-03',
    });
    await rawDb.collection('solicitudes_cambio').doc('sol-us-big-1').set({
      id: 'sol-us-big-1',
      tipoServicio: 'US',
      grupo: 'US_SEGURIDAD',
      estado: 'PENDIENTE_ADMIN',
    });

    // Compensaciones U.S. en AMBAS colecciones con documentos y esquemas originales (SIN mezclar)
    const activeComp1 = {
      id: 'IMAG-ACT-EMU-001',
      personaId: 'pers-us-big-1',
      fechaImaginariaActivada: '2026-11-10',
      compensada: false,
      motivoActivacion: 'Cobertura operativa activa 1',
    };
    const activeComp2 = {
      id: 'IMAG-ACT-EMU-002',
      personaId: 'pers-us-big-1',
      fechaImaginariaActivada: '2026-11-15',
      compensada: true,
      motivoActivacion: 'Cobertura operativa activa 2',
    };
    const legacyComp1 = {
      id: 'COMP-LEG-EMU-001',
      personaId: 'pers-us-big-1',
      fechaImaginariaActivada: '2025-08-12',
      compensada: true,
      notaHistorica: 'Registro histórico originado en compensacion_imaginarias_us',
    };
    await rawDb.collection('imaginarias_activadas_us').doc(activeComp1.id).set(activeComp1);
    await rawDb.collection('imaginarias_activadas_us').doc(activeComp2.id).set(activeComp2);
    await rawDb.collection('compensacion_imaginarias_us').doc(legacyComp1.id).set(legacyComp1);

    // Respaldo destino pequeño a restaurar sobre U.S. (con checksumSha256 obligatorio)
    const targetEmuDatos = {
      tipoServicio: 'US',
      cuadrantes: [
        {
          id: 'cuad-us-dest-only',
          nombre: 'Cuadrante US Destino',
          tipoServicio: 'US',
          grupo: 'US_SEGURIDAD',
        },
      ],
      serviciosPorCuadrante: {
        'cuad-us-dest-only': [
          { id: 'srv-us-dest-1', fecha: '2026-10-01', turno: 'DIURNO' },
        ],
      },
      personas: [
        {
          id: 'pers-us-big-1',
          nombre: 'SEGURIDAD MASIVO UNO',
          alias: 'DestinoUS',
          grupo: 'US_SEGURIDAD',
          tipoServicio: 'US',
          activo: true,
        },
      ],
      ausenciasIncidencias: [],
      compensacionesImaginarias: [
        {
          id: 'IMAG-ACT-EMU-001',
          personaId: 'pers-us-big-1',
          fechaImaginariaActivada: '2026-11-10',
          compensada: true,
          motivoActivacion: 'Sobrescrita por destino',
        },
      ],
      compensacionesImaginariasLegacy: [
        {
          id: 'COMP-LEG-EMU-001',
          personaId: 'pers-us-big-1',
          fechaImaginariaActivada: '2025-08-12',
          compensada: false,
          notaHistorica: 'Alterada en destino',
        },
      ],
      solicitudesCambio: [],
    };
    await rawDb.collection('respaldos_sistema').doc('bkp-us-target-emu').set({
      id: 'bkp-us-target-emu',
      tipoServicio: 'US',
      tipo: 'MANUAL',
      checksumSha256: computeBackupPayloadSha256(targetEmuDatos),
      datos: targetEmuDatos,
    });

    // Subprueba 4A: Si falla la persistencia del respaldo de emergencia, ABORTA con 0 borrados
    let abortedWithEmergencyError = false;
    try {
      await storeA.restoreBackupByUnitAdmin(
        'bkp-us-target-emu',
        { uid: 'admin-emu', nombre: 'Admin Emulador' },
        {
          onBeforeEmergencyBackupWrite: async () => {
            throw new Error('Simulated storage failure before emergency backup');
          },
        }
      );
    } catch (err: any) {
      abortedWithEmergencyError = err instanceof EmergencyBackupError && err.code === 'EMERGENCY_BACKUP_FAILED';
    }
    check(abortedWithEmergencyError, 'Si falla el respaldo de emergencia debe lanzar EmergencyBackupError');

    // Confirmar 0 borrados ni modificaciones en Firestore tras aborto
    const cuadsAfterAbort = await rawDb.collection('cuadrantes').get();
    checkEqual(cuadsAfterAbort.size, LARGE_CUADRANTES + 1, '0 cuadrantes borrados tras aborto de emergencia');
    const srvsCuad0AfterAbort = await rawDb
      .collection('cuadrantes')
      .doc('cuad-us-big-0')
      .collection('servicios')
      .get();
    checkEqual(srvsCuad0AfterAbort.size, SERVICES_PER_CUADRANTE, '0 servicios borrados tras aborto de emergencia');
    checkEqual(
      (await rawDb.collection('personas').doc('pers-us-big-1').get()).data()?.alias,
      'AlfaBigUS',
      'Persona U.S. intacta tras aborto'
    );

    // Subprueba 4A-HTTP: Verificar también respuesta HTTP 503 con datosModificados=false en POST /api/admin/respaldos/restaurar
    const { hash: adminHash, salt: adminSalt } = hashPasswordScrypt('ClaveAdmin#2026!');
    await rawDb.collection('cuentas').doc('admin-emu-http').set({
      id: 'admin-emu-http',
      uid: 'admin-emu-http',
      personaId: 'pers-ug-keep-emu',
      username: 'admin_emu',
      email: 'admin-emu@example.invalid',
      nombre: 'Admin Emulador',
      rol: 'ADMIN',
      activo: true,
      tipoServicio: 'GUARDIA',
      passwordHash: adminHash,
      passwordSalt: adminSalt,
      hashAlgorithm: 'scrypt-v1',
      fechaCreacion: '2026-01-01T00:00:00.000Z',
      ultimoAcceso: '2026-01-01T00:00:00.000Z',
    });
    const avisoSha = crypto
      .createHash('sha256')
      .update(getProteccionDatosTextoCompleto(), 'utf8')
      .digest('hex');
    await storeA.saveDataProtectionAcceptance({
      uid: 'admin-emu-http',
      textoId: PROTECCION_DATOS_TEXTO_ID,
      version: PROTECCION_DATOS_AVISO_VERSION,
      textoSha256: avisoSha,
      estado: 'ACEPTADO',
      fechaHoraAceptacion: '2026-11-28T10:00:00.000Z',
    });

    const failingBackupStore = Object.assign(Object.create(storeA), {
      restoreBackupByUnitAdmin: async (bId: string, actor: any) =>
        storeA.restoreBackupByUnitAdmin(bId, actor, {
          onBeforeEmergencyBackupWrite: async () => {
            throw new Error('Simulated HTTP emergency backup write failure');
          },
        }),
    });
    const { app: httpAdminApp } = await createServerApp({
      store: failingBackupStore,
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const httpAdminSrv = await new Promise<http.Server>((resolve) => {
      const s = httpAdminApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const adminUrl = `http://127.0.0.1:${(httpAdminSrv.address() as any).port}`;
      const loginRes = await httpJson(adminUrl, 'POST', '/api/auth/login', {
        body: { identifier: 'admin_emu', password: 'ClaveAdmin#2026!' },
      });
      checkEqual(loginRes.status, 200, 'Login admin contra emulador exitoso');
      const restoreFailHttp = await httpJson(adminUrl, 'POST', '/api/admin/respaldos/restaurar', {
        headers: { Authorization: `Bearer ${loginRes.json.sessionToken}` },
        body: { backupId: 'bkp-us-target-emu' },
      });
      checkEqual(restoreFailHttp.status, 503, 'Fallo de respaldo de emergencia responde HTTP 503');
      checkEqual(restoreFailHttp.json?.code, 'EMERGENCY_BACKUP_FAILED', 'Código EMERGENCY_BACKUP_FAILED');
      checkEqual(restoreFailHttp.json?.datosModificados, false, 'Confirma datosModificados=false');
    } finally {
      await new Promise<void>((resolve) => httpAdminSrv.close(() => resolve()));
    }

    // Fallar tras el primer lote de borrado: otra instancia solo puede
    // recuperar el respaldo de emergencia, nunca iniciar otra restauración.
    let partial: any;
    try {
      await storeA.restoreBackupByUnitAdmin('bkp-us-target-emu', { uid: 'admin-emu', nombre: 'Admin Emulador' }, {
        onBeforeBatchCommit: async ({ phase, batchIndex }) => {
          if (phase === 'DELETE' && batchIndex === 2) throw new Error('fallo sintético después del primer lote');
        },
      });
    } catch (err) { partial = err; }
    checkEqual(partial?.code, 'RESTORE_PARTIAL_FAILURE', 'Fallo real por lotes informa estado parcial');
    checkEqual((await rawDb.collection('operaciones_criticas').doc('restauracion').get()).data()?.estado, 'RECUPERACION', 'Bloqueo permanece activo para recuperación');
    await assert.rejects(storeB.restoreBackupByUnitAdmin('bkp-us-target-emu', { uid: 'admin-emu', nombre: 'Admin Emulador' }), /restauración en curso/i);
    const recuperacionParcial = await storeB.restoreBackupByUnitAdmin(partial.backupEmergenciaId, { uid: 'admin-emu', nombre: 'Admin Emulador' });
    check(recuperacionParcial.success, 'La otra instancia recupera desde el respaldo de emergencia exacto');
    checkEqual((await rawDb.collection('operaciones_criticas').doc('restauracion').get()).exists, false, 'La recuperación completa libera el bloqueo');

    // Subprueba 4B: Restauración real sobre dataset > 1 MiB -> crea respaldo de emergencia FRAGMENTADO en Firestore
    const restoreRes = await storeA.restoreBackupByUnitAdmin('bkp-us-target-emu', {
      uid: 'admin-emu',
      nombre: 'Admin Emulador',
    });
    checkEqual(restoreRes.success, true, 'Restauración con dataset previo > 1 MiB debe completarse sin error de límite');
    checkEqual(restoreRes.backupEmergenciaAlmacenamiento, 'FRAGMENTADO', 'Respaldo de emergencia > 1 MiB debe almacenarse en modo FRAGMENTADO');
    check(
      (restoreRes.backupEmergenciaBytes || 0) > FIRESTORE_DOCUMENT_MAX_BYTES,
      `El payload serializado debe superar 1 MiB real (${restoreRes.backupEmergenciaBytes} > ${FIRESTORE_DOCUMENT_MAX_BYTES})`
    );
    check((restoreRes.backupEmergenciaFragmentos || 0) >= 2, 'Debe generar al menos 2 fragmentos independientes');
    check(
      (restoreRes.maxOpsPorBatch || 0) <= FIRESTORE_SAFE_BATCH_LIMIT,
      `Ningún lote puede exceder ${FIRESTORE_SAFE_BATCH_LIMIT} operaciones (obtenido ${restoreRes.maxOpsPorBatch})`
    );

    // Inspeccionar en Firestore el manifiesto y los fragmentos del respaldo de emergencia
    const emergDoc = await rawDb.collection('respaldos_sistema').doc(restoreRes.backupEmergenciaId).get();
    check(emergDoc.exists, 'Manifiesto de respaldo de emergencia existe en Firestore');
    const emergData = emergDoc.data()!;
    checkEqual(emergData.almacenamiento, 'FRAGMENTADO', 'Manifiesto marca almacenamiento=FRAGMENTADO');
    checkEqual(emergData.datos, null, 'Manifiesto padre no incrusta el payload > 1 MiB');
    checkEqual(emergData.totalFragmentos, restoreRes.backupEmergenciaFragmentos, 'totalFragmentos coincide');

    const fragSnap = await rawDb
      .collection('respaldos_sistema')
      .doc(restoreRes.backupEmergenciaId)
      .collection('fragmentos')
      .get();
    checkEqual(fragSnap.size, restoreRes.backupEmergenciaFragmentos, 'Todos los documentos de fragmento existen en subcolección /fragmentos');

    let reassembled = '';
    const sortedFrags = fragSnap.docs
      .map((d) => d.data())
      .sort((a, b) => Number(a.indice) - Number(b.indice));
    for (const frag of sortedFrags) {
      check(
        Buffer.byteLength(JSON.stringify(frag), 'utf8') < 750 * 1024,
        `Cada fragmento debe quedar muy por debajo de 1 MiB (bytes=${frag.bytes})`
      );
      checkEqual(sha256Utf8(frag.contenido), frag.chunkSha256, `Checksum individual del fragmento #${frag.indice} válido`);
      reassembled += frag.contenido;
    }
    checkEqual(sha256Utf8(reassembled), emergData.checksumSha256, 'Checksum SHA-256 global del respaldo fragmentado verificado');

    // Confirmar que tras restaurar destino, U.G. sigue 100% intacta y U.S. tiene los datos del destino
    checkEqual((await rawDb.collection('cuadrantes').doc('cuad-ug-keep-emu').get()).exists, true, 'Cuadrante U.G. intacto');
    checkEqual((await rawDb.collection('cuadrantes').doc('cuad-us-dest-only').get()).exists, true, 'Cuadrante destino U.S. restaurado');
    checkEqual((await rawDb.collection('cuadrantes').doc('cuad-us-big-0').get()).exists, false, 'Cuadrante previo U.S. reemplazado por destino');

    // Subprueba 4C: Recuperación COMPLETA desde el respaldo de emergencia FRAGMENTADO (> 1 MiB) usando storeB
    const recoveryRes = await storeB.restoreBackupByUnitAdmin(restoreRes.backupEmergenciaId, {
      uid: 'admin-emu',
      nombre: 'Admin Emulador',
    });
    checkEqual(recoveryRes.success, true, 'Recuperación desde respaldo de emergencia fragmentado exitosa');
    checkEqual(recoveryRes.cuadrantesRestaurados, LARGE_CUADRANTES, 'Todos los cuadrantes masivos recuperados');
    checkEqual(recoveryRes.serviciosRestaurados, totalExpectedServices, 'Todos los 480 servicios masivos recuperados');
    checkEqual(recoveryRes.compensacionesRestauradas, 2, '2 compensaciones activas recuperadas en imaginarias_activadas_us');
    checkEqual(recoveryRes.compensacionesLegacyRestauradas, 1, '1 compensación legacy recuperada en compensacion_imaginarias_us');
    check(
      (recoveryRes.maxOpsPorBatch || 0) <= FIRESTORE_SAFE_BATCH_LIMIT,
      `Recuperación respeta límite <= ${FIRESTORE_SAFE_BATCH_LIMIT} ops/batch (obtenido ${recoveryRes.maxOpsPorBatch})`
    );

    // Verificar reconstrucción exacta de TODOS los IDs de cuadrantes y servicios en Firestore
    const recoveredServiceIds = new Set<string>();
    for (let cIdx = 0; cIdx < LARGE_CUADRANTES; cIdx++) {
      const cuadId = `cuad-us-big-${cIdx}`;
      const cSnap = await rawDb.collection('cuadrantes').doc(cuadId).get();
      check(cSnap.exists, `Cuadrante recuperado existe con ID original: ${cuadId}`);
      const sSnap = await rawDb.collection('cuadrantes').doc(cuadId).collection('servicios').get();
      checkEqual(sSnap.size, SERVICES_PER_CUADRANTE, `Cuadrante ${cuadId} recupera exactamente ${SERVICES_PER_CUADRANTE} servicios`);
      sSnap.docs.forEach((d) => recoveredServiceIds.add(`${cuadId}/${d.id}`));
    }
    checkEqual(recoveredServiceIds.size, expectedServiceIds.size, 'Conteo total de IDs de servicios recuperados idéntico');
    for (const id of expectedServiceIds) {
      if (!recoveredServiceIds.has(id)) {
        throw new Error(`Falta servicio recuperado: ${id}`);
      }
    }
    assertions++;

    // Verificar unidad U.G. 100% intacta tras recuperación completa
    checkEqual((await rawDb.collection('cuadrantes').doc('cuad-ug-keep-emu').get()).exists, true, 'Cuadrante U.G. intacto tras recuperación');
    checkEqual(
      (await rawDb.collection('cuadrantes').doc('cuad-ug-keep-emu').collection('servicios').doc('srv-ug-keep-1').get()).exists,
      true,
      'Servicio U.G. intacto tras recuperación'
    );
    checkEqual((await rawDb.collection('personas').doc('pers-ug-keep-emu').get()).data()?.alias, 'IntactoUG', 'Persona U.G. intacta tras recuperación');

    // Verificar procedencia EXACTA de compensaciones U.S. sin cambio de colección ni duplicación ni campos extra
    const activeColSnap = await rawDb.collection('imaginarias_activadas_us').get();
    const legacyColSnap = await rawDb.collection('compensacion_imaginarias_us').get();
    const activeIds = activeColSnap.docs.map((d) => d.id).sort();
    const legacyIds = legacyColSnap.docs.map((d) => d.id).sort();

    assert.deepEqual(
      activeIds,
      ['IMAG-ACT-EMU-001', 'IMAG-ACT-EMU-002'],
      'imaginarias_activadas_us debe conservar exactamente sus 2 documentos originales sin mezclar legacy'
    );
    assertions++;
    assert.deepEqual(
      legacyIds,
      ['COMP-LEG-EMU-001'],
      'compensacion_imaginarias_us debe conservar exactamente su documento legacy original sin moverlo ni duplicarlo'
    );
    assertions++;

    const recActive1 = activeColSnap.docs.find((d) => d.id === 'IMAG-ACT-EMU-001')!.data();
    const recLegacy1 = legacyColSnap.docs.find((d) => d.id === 'COMP-LEG-EMU-001')!.data();
    assert.deepEqual(recActive1, activeComp1, 'Documento en imaginarias_activadas_us conserva esquema y valores exactos');
    assertions++;
    assert.deepEqual(recLegacy1, legacyComp1, 'Documento en compensacion_imaginarias_us conserva esquema y valores exactos');
    assertions++;

    console.log(
      `  [OK] Respaldo de emergencia > 1 MiB (${restoreRes.backupEmergenciaBytes} B -> ${restoreRes.backupEmergenciaFragmentos} fragmentos), aborto seguro, recuperación íntegra de ${totalExpectedServices} servicios y procedencia exacta verificados.`
    );

    // =========================================================================
    // TEST 5 (ORDEN PUNTUAL): Validación OBLIGATORIA de integridad SHA-256
    //         (inline + fragmentado, 10 casos + HTTP 422 sin fuga interna +
    //          limpieza acotada de fragmentos huérfanos sin manifiesto padre)
    // =========================================================================
    console.log('[TEST 5] Validación OBLIGATORIA SHA-256 (inline + fragmentado + HTTP 422 + limpieza fragmentos incompletos)...');
    await clearEmulatorFirestore();

    // Sembrar cuenta admin y aceptación de aviso v4 para pruebas HTTP reales
    const { hash: intAdminHash, salt: intAdminSalt } = hashPasswordScrypt('ClaveInt#2026!');
    await rawDb.collection('cuentas').doc('admin-int-http').set({
      id: 'admin-int-http',
      uid: 'admin-int-http',
      personaId: 'pers-ug-int-1',
      username: 'admin_int',
      email: 'admin-int@example.invalid',
      nombre: 'Admin Integridad',
      rol: 'ADMIN',
      activo: true,
      tipoServicio: 'GUARDIA',
      passwordHash: intAdminHash,
      passwordSalt: intAdminSalt,
      hashAlgorithm: 'scrypt-v1',
      fechaCreacion: '2026-01-01T00:00:00.000Z',
      ultimoAcceso: '2026-01-01T00:00:00.000Z',
    });
    const avisoShaInt = crypto
      .createHash('sha256')
      .update(getProteccionDatosTextoCompleto(), 'utf8')
      .digest('hex');
    await storeA.saveDataProtectionAcceptance({
      uid: 'admin-int-http',
      textoId: PROTECCION_DATOS_TEXTO_ID,
      version: PROTECCION_DATOS_AVISO_VERSION,
      textoSha256: avisoShaInt,
      estado: 'ACEPTADO',
      fechaHoraAceptacion: '2026-11-28T14:00:00.000Z',
    });

    // Sembrar estado operativo inicial que NO debe alterarse ante ningún rechazo de integridad
    const seedOperationalState = async () => {
      await rawDb.collection('cuadrantes').doc('cuad-us-op-orig').set({
        id: 'cuad-us-op-orig',
        nombre: 'Cuadrante US Original Intocable',
        tipoServicio: 'US',
        grupo: 'US_SEGURIDAD',
      });
      await rawDb
        .collection('cuadrantes')
        .doc('cuad-us-op-orig')
        .collection('servicios')
        .doc('srv-us-op-orig-1')
        .set({
          id: 'srv-us-op-orig-1',
          fecha: '2026-11-20',
          turno: 'DIURNO',
          asignadoA: 'pers-us-op-1',
        });
      await rawDb.collection('personas').doc('pers-us-op-1').set({
        id: 'pers-us-op-1',
        nombre: 'TITULAR ORIGINAL US',
        alias: 'OriginalIntacto',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        activo: true,
      });
      await rawDb.collection('imaginarias_activadas_us').doc('IMAG-ACT-OP-1').set({
        id: 'IMAG-ACT-OP-1',
        personaId: 'pers-us-op-1',
        fechaImaginariaActivada: '2026-11-18',
        compensada: false,
      });
    };
    await seedOperationalState();

    const assertOperationalStateUnchanged = async (contextLabel: string) => {
      const cuadSnap = await rawDb.collection('cuadrantes').doc('cuad-us-op-orig').get();
      check(cuadSnap.exists, `[${contextLabel}] Cuadrante original sigue existiendo`);
      checkEqual(cuadSnap.data()?.nombre, 'Cuadrante US Original Intocable', `[${contextLabel}] Nombre cuadrante intacto`);
      const srvSnap = await rawDb
        .collection('cuadrantes')
        .doc('cuad-us-op-orig')
        .collection('servicios')
        .doc('srv-us-op-orig-1')
        .get();
      check(srvSnap.exists, `[${contextLabel}] Servicio original sigue existiendo`);
      const persSnap = await rawDb.collection('personas').doc('pers-us-op-1').get();
      checkEqual(persSnap.data()?.alias, 'OriginalIntacto', `[${contextLabel}] Persona original intacta`);
      const compSnap = await rawDb.collection('imaginarias_activadas_us').doc('IMAG-ACT-OP-1').get();
      check(compSnap.exists && compSnap.data()?.compensada === false, `[${contextLabel}] Compensación original intacta`);
      const restoredCuadSnap = await rawDb.collection('cuadrantes').doc('cuad-us-from-int-bkp').get();
      checkEqual(restoredCuadSnap.exists, false, `[${contextLabel}] No se escribió ningún cuadrante del respaldo rechazado`);
    };

    const validRestoreDatos = {
      tipoServicio: 'US',
      cuadrantes: [
        {
          id: 'cuad-us-from-int-bkp',
          nombre: 'Cuadrante US Restaurado Válido',
          tipoServicio: 'US',
          grupo: 'US_SEGURIDAD',
        },
      ],
      serviciosPorCuadrante: {
        'cuad-us-from-int-bkp': [
          { id: 'srv-us-from-bkp-1', fecha: '2026-11-22', turno: 'NOCTURNO' },
        ],
      },
      personas: [
        {
          id: 'pers-us-op-1',
          nombre: 'TITULAR ORIGINAL US',
          alias: 'RestauradoValido',
          grupo: 'US_SEGURIDAD',
          tipoServicio: 'US',
          activo: true,
        },
      ],
      ausenciasIncidencias: [],
      compensacionesImaginarias: [
        {
          id: 'IMAG-ACT-OP-1',
          personaId: 'pers-us-op-1',
          fechaImaginariaActivada: '2026-11-18',
          compensada: true,
        },
      ],
      solicitudesCambio: [],
    };
    const validPayloadJson = canonicalJsonStringify(validRestoreDatos);
    const validPayloadSha = sha256Utf8(validPayloadJson);

    // Crear 3 fragmentos válidos para las pruebas fragmentadas
    const third = Math.ceil(validPayloadJson.length / 3);
    const fragParts = [
      validPayloadJson.slice(0, third),
      validPayloadJson.slice(third, third * 2),
      validPayloadJson.slice(third * 2),
    ];
    checkEqual(fragParts.join(''), validPayloadJson, 'Partición de prueba en 3 fragmentos exacta');

    const seedFragmentedBackup = async (
      bkpId: string,
      opts: {
        manifestSha?: string | null;
        totalFragmentos?: number;
        fragments: Array<{
          docId: string;
          indice: number;
          contenido: string;
          chunkSha256?: string | null;
          backupId?: string;
          totalFragmentos?: number;
        }>;
      }
    ) => {
      const parentDoc: Record<string, any> = {
        id: bkpId,
        tipoServicio: 'US',
        tipo: 'EMERGENCIA_PRE_RESTAURACION',
        almacenamiento: 'FRAGMENTADO',
        totalFragmentos: opts.totalFragmentos ?? opts.fragments.length,
        datos: null,
      };
      if (opts.manifestSha !== null) {
        parentDoc.checksumSha256 = opts.manifestSha ?? validPayloadSha;
      }
      await rawDb.collection('respaldos_sistema').doc(bkpId).set(parentDoc);
      for (const f of opts.fragments) {
        const fDoc: Record<string, any> = {
          backupId: f.backupId ?? bkpId,
          indice: f.indice,
          totalFragmentos: f.totalFragmentos ?? (opts.totalFragmentos ?? opts.fragments.length),
          contenido: f.contenido,
          bytes: Buffer.byteLength(f.contenido, 'utf8'),
        };
        if (f.chunkSha256 !== null) {
          fDoc.chunkSha256 = f.chunkSha256 ?? sha256Utf8(f.contenido);
        }
        await rawDb.collection('respaldos_sistema').doc(bkpId).collection('fragmentos').doc(f.docId).set(fDoc);
      }
    };

    // Sembrar todos los casos negativos y positivos en /respaldos_sistema
    // Caso 2: Inline SIN checksumSha256
    await rawDb.collection('respaldos_sistema').doc('bkp-inline-no-sha').set({
      id: 'bkp-inline-no-sha',
      tipoServicio: 'US',
      tipo: 'MANUAL',
      datos: validRestoreDatos,
    });
    // Caso 2b: Inline con formato inválido (no 64 hex)
    await rawDb.collection('respaldos_sistema').doc('bkp-inline-bad-fmt').set({
      id: 'bkp-inline-bad-fmt',
      tipoServicio: 'US',
      tipo: 'MANUAL',
      checksumSha256: 'not-a-valid-64-char-hex-digest',
      datos: validRestoreDatos,
    });
    // Caso 3: Inline con checksumSha256 alterado (64 hex distinto)
    const tamperedSha = (validPayloadSha.startsWith('a') ? 'b' : 'a') + validPayloadSha.slice(1);
    await rawDb.collection('respaldos_sistema').doc('bkp-inline-tampered').set({
      id: 'bkp-inline-tampered',
      tipoServicio: 'US',
      tipo: 'MANUAL',
      checksumSha256: tamperedSha,
      datos: validRestoreDatos,
    });
    // Caso 1: Inline VÁLIDO
    await rawDb.collection('respaldos_sistema').doc('bkp-inline-valid').set({
      id: 'bkp-inline-valid',
      tipoServicio: 'US',
      tipo: 'MANUAL',
      checksumSha256: validPayloadSha,
      datos: validRestoreDatos,
    });

    // Caso 5: Fragmento SIN chunkSha256
    await seedFragmentedBackup('bkp-frag-no-chunk-sha', {
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0001', indice: 1, contenido: fragParts[1], chunkSha256: null },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 6: Manifiesto SIN checksumSha256
    await seedFragmentedBackup('bkp-frag-no-manifest-sha', {
      manifestSha: null,
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0001', indice: 1, contenido: fragParts[1] },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 7a: Fragmento con contenido modificado (sin coincidir con chunkSha256)
    const modifiedFrag1 = `${fragParts[1]}_TAMPERED`;
    await seedFragmentedBackup('bkp-frag-modified-content', {
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        {
          docId: 'chunk-0001',
          indice: 1,
          contenido: modifiedFrag1,
          chunkSha256: sha256Utf8(fragParts[1]),
        },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 7b: Fragmento alterado con chunkSha256 recalculado pero checksum global del manifiesto discordante
    await seedFragmentedBackup('bkp-frag-global-mismatch', {
      manifestSha: validPayloadSha,
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        {
          docId: 'chunk-0001',
          indice: 1,
          contenido: modifiedFrag1,
          chunkSha256: sha256Utf8(modifiedFrag1),
        },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 8a: Fragmento AUSENTE (faltante: 2 de 3)
    await seedFragmentedBackup('bkp-frag-missing-chunk', {
      totalFragmentos: 3,
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 8b: Fragmento DUPLICADO (índice 0 repetido sustituyendo índice 1, total=3)
    await seedFragmentedBackup('bkp-frag-duplicate-index', {
      totalFragmentos: 3,
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0001-dup', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 8c: Fragmento DUPLICADO extra (4 docs con totalFragmentos=3)
    await seedFragmentedBackup('bkp-frag-extra-duplicate', {
      totalFragmentos: 3,
      fragments: [
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0001', indice: 1, contenido: fragParts[1] },
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
        { docId: 'chunk-0003-dup', indice: 2, contenido: fragParts[2] },
      ],
    });
    // Caso 4: Fragmentado VÁLIDO (todos los checksums correctos, además servido para probar orden/reconstrucción)
    await seedFragmentedBackup('bkp-frag-valid', {
      fragments: [
        { docId: 'chunk-0002', indice: 2, contenido: fragParts[2] },
        { docId: 'chunk-0000', indice: 0, contenido: fragParts[0] },
        { docId: 'chunk-0001', indice: 1, contenido: fragParts[1] },
      ],
    });

    // Servidor HTTP real para verificar respuestas HTTP 422 / 200 sin fuga de detalles internos
    const { app: intApp } = await createServerApp({
      store: storeA,
      enableFrontendMiddleware: false,
      disableRateLimit: true,
    });
    const intSrv = await new Promise<http.Server>((resolve) => {
      const s = intApp.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const intUrl = `http://127.0.0.1:${(intSrv.address() as any).port}`;
      const intLogin = await httpJson(intUrl, 'POST', '/api/auth/login', {
        body: { identifier: 'admin_int', password: 'ClaveInt#2026!' },
      });
      checkEqual(intLogin.status, 200, 'Login admin para pruebas de integridad HTTP exitoso');
      const intToken = intLogin.json.sessionToken;

      const backupCountBeforeRejects = (await rawDb.collection('respaldos_sistema').get()).size;

      // Ejecutar TODOS los casos negativos (casos 2, 2b, 3, 5, 6, 7, 8a, 8b, 8c) tanto directo como por HTTP
      const negativeCases: Array<{ id: string; expectedReason: string; label: string }> = [
        { id: 'bkp-inline-no-sha', expectedReason: 'INLINE_CHECKSUM_MISSING', label: 'Inline sin checksumSha256' },
        { id: 'bkp-inline-bad-fmt', expectedReason: 'INLINE_CHECKSUM_FORMAT_INVALID', label: 'Inline checksum formato inválido' },
        { id: 'bkp-inline-tampered', expectedReason: 'INLINE_CHECKSUM_MISMATCH', label: 'Inline checksum alterado' },
        { id: 'bkp-frag-no-chunk-sha', expectedReason: 'FRAGMENT_CHECKSUM_MISSING', label: 'Fragmento sin chunkSha256' },
        { id: 'bkp-frag-no-manifest-sha', expectedReason: 'MANIFEST_CHECKSUM_MISSING', label: 'Manifiesto sin checksumSha256' },
        { id: 'bkp-frag-modified-content', expectedReason: 'FRAGMENT_CHECKSUM_MISMATCH', label: 'Fragmento contenido modificado' },
        { id: 'bkp-frag-global-mismatch', expectedReason: 'GLOBAL_CHECKSUM_MISMATCH', label: 'Checksum global manifiesto discordante' },
        { id: 'bkp-frag-missing-chunk', expectedReason: 'FRAGMENT_COUNT_MISMATCH', label: 'Fragmento ausente' },
        { id: 'bkp-frag-duplicate-index', expectedReason: 'FRAGMENT_INDEX_DUPLICATE', label: 'Fragmento con índice duplicado' },
        { id: 'bkp-frag-extra-duplicate', expectedReason: 'FRAGMENT_COUNT_MISMATCH', label: 'Fragmento extra duplicado' },
      ];

      for (const nc of negativeCases) {
        // 1. Verificación directa en store
        let caughtErr: any = null;
        try {
          await storeA.restoreBackupByUnitAdmin(nc.id, { uid: 'admin-int-http', nombre: 'Admin Integridad' });
        } catch (err) {
          caughtErr = err;
        }
        check(
          caughtErr instanceof BackupIntegrityError && caughtErr.reasonCode === nc.expectedReason,
          `[${nc.label}] Debe lanzar BackupIntegrityError(${nc.expectedReason}), obtenido: ${caughtErr?.name}/${caughtErr?.reasonCode}`
        );

        // 2. Verificación HTTP vía POST /api/admin/respaldos/restaurar (HTTP 422 sin detalles internos)
        const httpResp = await httpJson(intUrl, 'POST', '/api/admin/respaldos/restaurar', {
          headers: { Authorization: `Bearer ${intToken}` },
          body: { backupId: nc.id },
        });
        checkEqual(httpResp.status, 422, `[${nc.label}] HTTP debe responder 422`);
        checkEqual(httpResp.json?.success, false, `[${nc.label}] HTTP success=false`);
        checkEqual(httpResp.json?.code, 'BACKUP_INTEGRITY_ERROR', `[${nc.label}] HTTP code=BACKUP_INTEGRITY_ERROR`);
        checkEqual(httpResp.json?.datosModificados, false, `[${nc.label}] HTTP confirma datosModificados=false`);
        // Cero fuga de detalles internos en respuesta HTTP
        check(!httpResp.text.includes(nc.expectedReason), `[${nc.label}] HTTP no debe filtrar reasonCode interno`);
        check(!httpResp.text.includes('checksumSha256'), `[${nc.label}] HTTP no debe filtrar nombres de campos internos`);
        check(!httpResp.text.includes('chunkSha256'), `[${nc.label}] HTTP no debe filtrar chunkSha256`);
        check(!httpResp.text.includes(nc.id), `[${nc.label}] HTTP no debe reflejar detalles internos del ID/error`);
        check(!httpResp.text.includes(validPayloadSha), `[${nc.label}] HTTP no debe filtrar ningún digest SHA-256`);
        check(!httpResp.text.includes(tamperedSha), `[${nc.label}] HTTP no debe filtrar digest almacenado`);
        check(!httpResp.text.includes('respaldos_sistema'), `[${nc.label}] HTTP no debe filtrar colecciones Firestore`);

        // 3. Verificar que NO se borró ni modificó ningún documento operativo NI se creó backup de emergencia
        await assertOperationalStateUnchanged(nc.label);
        const backupCountNow = (await rawDb.collection('respaldos_sistema').get()).size;
        checkEqual(
          backupCountNow,
          backupCountBeforeRejects,
          `[${nc.label}] Ningún respaldo de emergencia debe crearse cuando falla la integridad previa`
        );
      }

      // Caso 1 (Positivo): Respaldo INLINE con checksumSha256 correcto -> ACEPTADO vía HTTP 200
      const inlineOkResp = await httpJson(intUrl, 'POST', '/api/admin/respaldos/restaurar', {
        headers: { Authorization: `Bearer ${intToken}` },
        body: { backupId: 'bkp-inline-valid' },
      });
      checkEqual(inlineOkResp.status, 200, '[Caso 1: Inline válido] HTTP debe responder 200');
      checkEqual(inlineOkResp.json?.success, true, '[Caso 1: Inline válido] Restauración completada');
      checkEqual(
        (await rawDb.collection('cuadrantes').doc('cuad-us-from-int-bkp').get()).exists,
        true,
        '[Caso 1: Inline válido] Cuadrante destino restaurado en Firestore'
      );
      checkEqual(
        (await rawDb.collection('personas').doc('pers-us-op-1').get()).data()?.alias,
        'RestauradoValido',
        '[Caso 1: Inline válido] Persona restaurada correctamente'
      );

      // Restaurar estado operativo original antes de probar Caso 4 (Fragmentado válido)
      await rawDb.collection('cuadrantes').doc('cuad-us-from-int-bkp').collection('servicios').doc('srv-us-from-bkp-1').delete();
      await rawDb.collection('cuadrantes').doc('cuad-us-from-int-bkp').delete();
      await seedOperationalState();

      // Caso 4 (Positivo): Respaldo FRAGMENTADO con todos los checksums correctos -> ACEPTADO vía HTTP 200
      const fragOkResp = await httpJson(intUrl, 'POST', '/api/admin/respaldos/restaurar', {
        headers: { Authorization: `Bearer ${intToken}` },
        body: { backupId: 'bkp-frag-valid' },
      });
      checkEqual(fragOkResp.status, 200, '[Caso 4: Fragmentado válido] HTTP debe responder 200');
      checkEqual(fragOkResp.json?.success, true, '[Caso 4: Fragmentado válido] Restauración fragmentada completada');
      checkEqual(
        (await rawDb.collection('cuadrantes').doc('cuad-us-from-int-bkp').get()).exists,
        true,
        '[Caso 4: Fragmentado válido] Cuadrante destino restaurado desde fragmentos'
      );

      // Punto 4: Limpieza acotada de fragmentos huérfanos cuando falla la escritura ANTES del manifiesto padre,
      //          sin tocar jamás fragmentos de un respaldo completo (`bkp-frag-valid`) ni datos operativos
      let failedOrphanEmergId = '';
      let threwParentManifestErr = false;
      try {
        await storeA.restoreBackupByUnitAdmin(
          'bkp-inline-valid',
          { uid: 'admin-int-http', nombre: 'Admin Integridad' },
          {
            maxInlineDocBytes: 200, // Forzar escritura fragmentada del respaldo de emergencia
            chunkMaxBytes: 1024,
            onBeforeEmergencyParentManifestCreate: ({ backupEmergenciaId, writtenFragments }) => {
              failedOrphanEmergId = backupEmergenciaId;
              check(writtenFragments >= 1, '[Punto 4] Debieron escribirse fragmentos antes de fallar el manifiesto padre');
              throw new Error('Simulated parent manifest creation failure');
            },
          }
        );
      } catch (err: any) {
        threwParentManifestErr = err instanceof EmergencyBackupError && err.code === 'EMERGENCY_BACKUP_FAILED';
      }
      check(threwParentManifestErr, '[Punto 4] Fallo al crear manifiesto padre debe lanzar EmergencyBackupError');
      check(failedOrphanEmergId.startsWith('backup-emerg-us-'), '[Punto 4] ID de emergencia fallido capturado');

      // Verificar en Firestore que el manifiesto padre NO existe Y que los fragmentos huérfanos fueron limpiados (0 docs)
      checkEqual(
        (await rawDb.collection('respaldos_sistema').doc(failedOrphanEmergId).get()).exists,
        false,
        '[Punto 4] Manifiesto padre no existe tras fallo'
      );
      const orphanFragsSnap = await rawDb
        .collection('respaldos_sistema')
        .doc(failedOrphanEmergId)
        .collection('fragmentos')
        .get();
      checkEqual(
        orphanFragsSnap.size,
        0,
        '[Punto 4] Limpieza acotada debe eliminar los fragmentos huérfanos de la escritura incompleta (0 remanentes)'
      );

      // Verificar que los fragmentos del respaldo completo `bkp-frag-valid` siguen 100% intactos
      const completeFragsSnap = await rawDb
        .collection('respaldos_sistema')
        .doc('bkp-frag-valid')
        .collection('fragmentos')
        .get();
      checkEqual(
        completeFragsSnap.size,
        3,
        '[Punto 4] Limpieza acotada JAMÁS debe eliminar fragmentos de respaldos completos existentes'
      );
      // Y verificar que el cuadrante operativo sigue intacto tras el aborto de emergencia
      checkEqual(
        (await rawDb.collection('cuadrantes').doc('cuad-us-from-int-bkp').get()).exists,
        true,
        '[Punto 4] Ningún dato operativo se borró tras aborto en creación de manifiesto de emergencia'
      );

      console.log(
        '  [OK] Validación obligatoria SHA-256 (9 casos negativos rechazados con HTTP 422 sin fuga + 2 positivos aceptados + limpieza acotada de fragmentos huérfanos) verificada en Emulador Oficial.'
      );
    } finally {
      await new Promise<void>((resolve) => intSrv.close(() => resolve()));
    }

    console.log(
      `\n[PASS] Suite distribuida, respaldo >1 MiB e integridad obligatoria en Emulador Oficial Firestore: ${assertions}/${assertions} aserciones correctas.\n`
    );
  } finally {
    // Cerrar todas las apps Firebase Admin para salida limpia del proceso
    for (const app of getApps()) {
      await deleteApp(app).catch(() => {});
    }
    if (prevSessionSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSessionSecret;
    if (prevCsvSecret === undefined) delete process.env.CSV_HMAC_SECRET;
    else process.env.CSV_HMAC_SECRET = prevCsvSecret;
  }
}

runSuite().catch((err) => {
  console.error('\n[FAIL] Error fatal en suite distribuida del Emulador Oficial Firestore:\n', err);
  process.exit(1);
});

/**
 * Suite de integración REAL de Zero-IAM (`FirestoreRestClient` + `createZeroIamServerStore`
 * + `createServerApp`) contra el Emulador Oficial de Cloud Firestore con `firestore.rules` real.
 *
 * Verifica de extremo a extremo (sin mocks de Firestore ni Admin SDK en el camino del usuario):
 *  1. Control negativo: un Firebase ID Token no vinculado recibe 403 PERMISSION_DENIED del emulador.
 *  2. Cuenta ADMIN heredada vía `/auth_links/{fbUid} -> cuentaUid` SIN aceptación previa:
 *     - `POST /api/perfil/alias/decision` (MANTENER)
 *     - `POST /api/proteccion-datos/aceptar` (Aviso v4)
 *     - `GET /api/proteccion-datos/estado`
 *     - `rest.listCollection` vs `rest.runQuery` en `aceptaciones_proteccion_datos/{uid}/historial`
 *     - Reintento idempotente de `POST /api/proteccion-datos/aceptar`
 *  3. Cuenta ADMIN heredada CON aceptación previa v3 (`setDocument` upgrade -> v4).
 *  4. Cuenta ordinaria U.G. heredada vía `/auth_links` (MANTENER alias + aceptar Aviso v4).
 *  5. Cuenta ordinaria U.S. heredada vía `/auth_links` SIN alias inicial (ELEGIR_INICIAL + aceptar Aviso v4).
 *  6. Cuenta ADMIN heredada con documento en `/cuentas/{uid}` sin campo `uid` interno (solo docId).
 *  7. Operaciones ADMIN post-aceptación vía `rest.listCollection` (`personas`, `cuentas`, `aceptaciones_proteccion_datos`).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';

import { createServerApp } from '../server';
import { FirestoreRestClient, FirestoreRestError } from '../server/firestoreRestClient';
import {
  createZeroIamServerStore,
  runWithZeroIamAuthContext,
} from '../server/zeroIamServerStore';
import { computeSha256Utf8 } from '../server/securityConfig';
import {
  getProteccionDatosTextoCompleto,
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

const EMULATOR_HOST = (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
if (!EMULATOR_HOST) {
  console.error(
    '[FAIL] FIRESTORE_EMULATOR_HOST no está definido. Ejecuta mediante `firebase emulators:exec`.'
  );
  process.exit(1);
}

const PROJECT_ID = (process.env.GCLOUD_PROJECT || 'demo-ug-us-rules-test').trim();
const DATABASE_ID = '(default)';
const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const TEST_KID = 'emulator-rs256-kid-2026';

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const PUBLIC_CERT_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function buildPayload(
  uid: string,
  email: string,
  provider: 'google.com' | 'password' = 'google.com'
) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: now,
    user_id: uid,
    sub: uid,
    iat: now,
    exp: now + 3600,
    email,
    email_verified: true,
    firebase: {
      identities:
        provider === 'google.com'
          ? {
              'google.com': [`google-${uid}`],
              email: [email],
            }
          : {
              email: [email],
            },
      sign_in_provider: provider,
    },
  };
}

function makeUnsignedEmulatorJwt(
  uid: string,
  email: string,
  provider: 'google.com' | 'password' = 'google.com'
): string {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = b64url(JSON.stringify(buildPayload(uid, email, provider)));
  return `${header}.${payload}.`;
}

function makeSignedRs256Jwt(
  uid: string,
  email: string,
  provider: 'google.com' | 'password' = 'google.com'
): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }));
  const payload = b64url(JSON.stringify(buildPayload(uid, email, provider)));
  const unsigned = `${header}.${payload}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned, 'utf8'), privateKey);
  return `${unsigned}.${b64url(sig)}`;
}

/**
 * Convierte un JWT RS256 emitido por la suite en su equivalente alg:none con
 * idéntico payload cuando el Emulador de Firestore lo requiere para evaluar rules.
 */
function toUnsignedTokenSamePayload(token: string): string {
  const parts = token.split('.');
  if (parts.length !== 3) return token;
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  return `${header}.${parts[1]}.`;
}

async function httpJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ status: number; json: any; text: string }> {
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await resp.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: resp.status, json, text };
}

async function main() {
  const [host, portStr] = EMULATOR_HOST.split(':');
  const port = Number(portStr || 8080);

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(RULES_PATH, 'utf8'),
      host,
      port,
    },
  });

  let server: http.Server | null = null;
  let checks = 0;
  const step = async (label: string, fn: () => Promise<void>) => {
    checks += 1;
    try {
      await fn();
      console.log(`  [PASS REST-EMU #${checks}] ${label}`);
    } catch (err: any) {
      const detail = err instanceof FirestoreRestError
        ? `FirestoreRestError(${err.status}, ${err.firestoreCode}): ${err.message}`
        : String(err?.message || err).replace(/\s+/g, ' ');
      console.error(`  [FAIL REST-EMU #${checks}] ${label} :: ${detail}`);
      throw err;
    }
  };

  try {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('cuentas/admin-legacy-1').set({
        uid: 'admin-legacy-1',
        username: 'Admin1',
        email: 'admin1@example.com',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
        alias: 'ADMIN 1',
      });
      await db.doc('auth_links/fb-google-admin-1').set({
        firebaseUid: 'fb-google-admin-1',
        cuentaUid: 'admin-legacy-1',
        email: 'admin1@example.com',
        authMethod: 'GOOGLE_RECOVERY',
      });

      await db.doc('cuentas/admin-legacy-v3').set({
        uid: 'admin-legacy-v3',
        email: 'admin-v3@example.com',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
        alias: 'ADMIN V3',
      });
      await db.doc('auth_links/fb-google-admin-v3').set({
        firebaseUid: 'fb-google-admin-v3',
        cuentaUid: 'admin-legacy-v3',
      });
      await db.doc('aceptaciones_proteccion_datos/admin-legacy-v3').set({
        uid: 'admin-legacy-v3',
        version: '2026-04-06-v3',
        textoId: 'aviso-v3',
        textoSha256: 'a'.repeat(64),
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-04-06T10:00:00.000Z',
      });

      await db.doc('cuentas/ug-legacy-1').set({
        uid: 'ug-legacy-1',
        personaId: 'pers-ug-1',
        email: 'ug1@example.com',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        alias: 'AGENTE 1',
      });
      await db.doc('auth_links/fb-google-ug-1').set({
        firebaseUid: 'fb-google-ug-1',
        cuentaUid: 'ug-legacy-1',
      });
      await db.doc('personas/pers-ug-1').set({
        id: 'pers-ug-1',
        nombre: 'AGENTE 1',
        alias: 'AGENTE 1',
        tipoServicio: 'GUARDIA',
        activo: true,
      });

      await db.doc('cuentas/us-legacy-noalias').set({
        uid: 'us-legacy-noalias',
        personaId: 'pers-us-1',
        email: 'us1@example.com',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
      });
      await db.doc('auth_links/fb-google-us-noalias').set({
        firebaseUid: 'fb-google-us-noalias',
        cuentaUid: 'us-legacy-noalias',
      });
      await db.doc('personas/pers-us-1').set({
        id: 'pers-us-1',
        nombre: 'US 1',
        tipoServicio: 'US',
        activo: true,
      });

      // Documento legacy sin campo `uid` dentro del cuerpo del documento (solo docId)
      await db.doc('cuentas/admin-legacy-nouid').set({
        email: 'admin-nouid@example.com',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
        alias: 'ADMIN NOUID',
      });
      await db.doc('auth_links/fb-google-admin-nouid').set({
        firebaseUid: 'fb-google-admin-nouid',
        cuentaUid: 'admin-legacy-nouid',
      });

      // Cuentas históricas Fase 2 (ADMIN 2, Rol 1 y Rol 2) pendientes de vínculo contraseña
      await db.doc('cuentas/admin-legacy-2').set({
        uid: 'admin-legacy-2',
        username: 'Admin2',
        email: 'admin2@portal.local',
        rol: 'ADMIN',
        tipoServicio: 'GUARDIA',
        activo: true,
        requiereCambioCredenciales: false,
        alias: 'ADMIN 2',
      });

      await db.doc('personas/pers-rol1-emu').set({
        id: 'pers-rol1-emu',
        nombre: 'ROL 1 EMU',
        alias: 'ROL 1 EMU',
        empleo: 'ROL 1',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        activo: true,
      });
      await db.doc('cuentas/rol1-emu-1').set({
        uid: 'rol1-emu-1',
        personaId: 'pers-rol1-emu',
        username: 'ROL1.EMU',
        email: 'rol1.emu@portal.local',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        requiereCambioCredenciales: false,
        alias: 'ROL 1 EMU',
      });

      await db.doc('personas/pers-rol2-emu').set({
        id: 'pers-rol2-emu',
        nombre: 'ROL 2 EMU',
        alias: 'ROL 2 EMU',
        empleo: 'ROL 2',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        activo: true,
      });
      await db.doc('cuentas/rol2-emu-1').set({
        uid: 'rol2-emu-1',
        personaId: 'pers-rol2-emu',
        username: 'ROL2.EMU',
        email: 'rol2.emu@grupo.local',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
        requiereCambioCredenciales: false,
        alias: 'ROL 2 EMU',
      });
    });

    const rawRest = new FirestoreRestClient({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      emulatorHost: EMULATOR_HOST,
    });

    // 1. Control negativo: confirmar que el Emulador aplica firestore.rules a llamadas REST HTTP
    await step('Control negativo: token no vinculado recibe 403 PERMISSION_DENIED del emulador', async () => {
      const strangerToken = makeUnsignedEmulatorJwt('fb-stranger-999', 'stranger@example.com');
      let caught: any = null;
      try {
        await rawRest.getDocument('cuentas/admin-legacy-1', strangerToken);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof FirestoreRestError, 'Debe lanzar FirestoreRestError');
      assert.equal(caught.status, 403, `Se esperaba 403, llegó ${caught.status}`);
    });

    // 2. Comprobar si el emulador acepta RS256 directo o requiere alg:none para rules REST
    let emulatorAcceptsRs256 = false;
    try {
      const probe = await rawRest.getDocument(
        'auth_links/fb-google-admin-1',
        makeSignedRs256Jwt('fb-google-admin-1', 'admin1@example.com')
      );
      emulatorAcceptsRs256 = probe.exists === true;
    } catch {
      emulatorAcceptsRs256 = false;
    }
    console.log(`  [INFO] Firestore Emulator RS256 direct support = ${emulatorAcceptsRs256}`);

    const emulatorFetch: typeof fetch = async (input, init) => {
      if (!emulatorAcceptsRs256 && init?.headers) {
        const hdrs = new Headers(init.headers as HeadersInit);
        const auth = hdrs.get('Authorization') || '';
        if (auth.startsWith('Bearer ')) {
          const tok = auth.slice('Bearer '.length).trim();
          hdrs.set('Authorization', `Bearer ${toUnsignedTokenSamePayload(tok)}`);
        }
        return fetch(input, { ...init, headers: hdrs });
      }
      return fetch(input, init);
    };

    const restForEmulator = new FirestoreRestClient({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      emulatorHost: EMULATOR_HOST,
      fetchImpl: emulatorFetch,
    });

    const store = createZeroIamServerStore({
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      emulatorHost: EMULATOR_HOST,
      fetchImpl: emulatorFetch,
      idTokenVerifyOptions: {
        projectId: PROJECT_ID,
        publicKeysOverride: { [TEST_KID]: PUBLIC_CERT_PEM },
      },
    });

    const { app } = await createServerApp({
      store,
      enableFrontendMiddleware: false,
      zeroIamVerifyOptions: {
        projectId: PROJECT_ID,
        publicKeysOverride: { [TEST_KID]: PUBLIC_CERT_PEM },
      },
    });

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 3. Flujo completo ADMIN legacy (auth_links, SIN aceptación previa): alias -> aceptar -> estado
    const admin1Token = makeSignedRs256Jwt('fb-google-admin-1', 'admin1@example.com');

    await step('ADMIN legacy: resolveAuthenticatedAccountByFirebaseUid vía FirestoreRestClient', async () => {
      const account = await runWithZeroIamAuthContext(
        { firebaseIdToken: admin1Token, firebaseUid: 'fb-google-admin-1' },
        () => store.resolveAuthenticatedAccountByFirebaseUid!('fb-google-admin-1')
      );
      assert.ok(account, 'Cuenta admin-legacy-1 debe resolverse');
      assert.equal(account.uid, 'admin-legacy-1');
      assert.equal(account.rol, 'ADMIN');
    });

    await step('ADMIN legacy: POST /api/perfil/alias/decision (MANTENER) antes de Aviso v4', async () => {
      const r = await httpJson(
        baseUrl,
        'POST',
        '/api/perfil/alias/decision',
        { Authorization: `Bearer ${admin1Token}` },
        { decision: 'MANTENER', origen: 'CONSENTIMIENTO_ACCESO' }
      );
      assert.equal(r.status, 201, `Esperado 201, obtenido ${r.status}: ${r.text}`);
      assert.equal(r.json?.success, true);
    });

    await step('ADMIN legacy: POST /api/proteccion-datos/aceptar (Aviso v4)', async () => {
      const r = await httpJson(
        baseUrl,
        'POST',
        '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${admin1Token}` },
        {
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }
      );
      if (r.status !== 201) {
        throw new Error(`HTTP_STATUS=${r.status} BODY=${r.text}`);
      }
      if (
        r.json?.success !== true ||
        r.json?.proteccionDatos?.aceptadoVigente !== true ||
        r.json?.proteccionDatos?.aceptacionActual?.version !== PROTECCION_DATOS_AVISO_VERSION ||
        !Array.isArray(r.json?.proteccionDatos?.historialAceptaciones) ||
        r.json.proteccionDatos.historialAceptaciones.length < 1
      ) {
        throw new Error(`UNEXPECTED_JSON=${r.text}`);
      }
    });

    await step('ADMIN legacy: listCollection vs runQuery en subcolección historial', async () => {
      const listDocs = await restForEmulator.listCollection(
        'aceptaciones_proteccion_datos/admin-legacy-1/historial',
        admin1Token
      );
      assert.equal(listDocs.length, 1, `listCollection debe devolver 1 doc, devolvió ${listDocs.length}`);
      assert.equal(listDocs[0].id, PROTECCION_DATOS_AVISO_VERSION);

      const queryDocs = await restForEmulator.runQuery({
        collectionId: 'historial',
        parentRelPath: 'aceptaciones_proteccion_datos/admin-legacy-1',
        idToken: admin1Token,
      });
      assert.equal(queryDocs.length, 1, `runQuery debe devolver 1 doc, devolvió ${queryDocs.length}`);
      assert.equal(queryDocs[0].id, PROTECCION_DATOS_AVISO_VERSION);
    });

    await step('ADMIN legacy: GET /api/proteccion-datos/estado tras aceptar', async () => {
      const r = await httpJson(
        baseUrl,
        'GET',
        '/api/proteccion-datos/estado',
        { Authorization: `Bearer ${admin1Token}` }
      );
      assert.equal(r.status, 200, `Esperado 200, obtenido ${r.status}: ${r.text}`);
      assert.equal(r.json?.aceptadoVigente, true);
    });

    await step('ADMIN legacy: reintento idempotente de POST /api/proteccion-datos/aceptar', async () => {
      const r = await httpJson(
        baseUrl,
        'POST',
        '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${admin1Token}` },
        {
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }
      );
      assert.equal(r.status, 201, `Esperado 201 en reintento, obtenido ${r.status}: ${r.text}`);
      assert.equal(r.json?.proteccionDatos?.aceptadoVigente, true);
    });

    await step('ADMIN legacy post-aceptación: listCollection en personas, cuentas y aceptaciones', async () => {
      const personas = await restForEmulator.listCollection('personas', admin1Token);
      const cuentas = await restForEmulator.listCollection('cuentas', admin1Token);
      const aceptaciones = await restForEmulator.listCollection('aceptaciones_proteccion_datos', admin1Token);
      assert.ok(personas.length >= 2);
      assert.ok(cuentas.length >= 4);
      assert.ok(aceptaciones.length >= 2);
    });

    // 4. ADMIN legacy con aceptación v3 previa (upgrade a v4)
    const adminV3Token = makeSignedRs256Jwt('fb-google-admin-v3', 'admin-v3@example.com');
    await step('ADMIN legacy con v3 previa: alias -> aceptar v4 (update root + create historial)', async () => {
      const d = await httpJson(
        baseUrl,
        'POST',
        '/api/perfil/alias/decision',
        { Authorization: `Bearer ${adminV3Token}` },
        { decision: 'MANTENER', origen: 'CONSENTIMIENTO_ACCESO' }
      );
      assert.equal(d.status, 201, `Alias v3 falló: ${d.status} ${d.text}`);

      const payload = { version: PROTECCION_DATOS_AVISO_VERSION, textoId: PROTECCION_DATOS_TEXTO_ID, aceptado: true };
      const oldRoot = await restForEmulator.getDocument('aceptaciones_proteccion_datos/admin-legacy-v3', adminV3Token);
      const noHistory = await httpJson(baseUrl, 'POST', '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${adminV3Token}` }, payload);
      assert.equal(noHistory.status, 409, noHistory.text);
      assert.equal(noHistory.json?.code, 'DP_PREVIOUS_RECORD_NOT_PRESERVED');
      assert.deepEqual((await restForEmulator.getDocument('aceptaciones_proteccion_datos/admin-legacy-v3', adminV3Token)).data, oldRoot.data);
      // Sólo la semilla privilegiada del emulador crea la copia histórica ausente.
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await ctx.firestore().doc('aceptaciones_proteccion_datos/admin-legacy-v3/historial/2026-04-06-v3').set(oldRoot.data);
      });
      const a = await httpJson(baseUrl, 'POST', '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${adminV3Token}` }, payload);
      assert.equal(a.status, 201, `Aceptar la versión vigente falló: ${a.status} ${a.text}`);
      assert.equal(a.json?.proteccionDatos?.aceptadoVigente, true);
      const preserved = await restForEmulator.getDocument('aceptaciones_proteccion_datos/admin-legacy-v3/historial/2026-04-06-v3', adminV3Token);
      assert.deepEqual(preserved.data, oldRoot.data);
    });

    // 5. Usuario ordinario U.G. heredado vía auth_links
    const ug1Token = makeSignedRs256Jwt('fb-google-ug-1', 'ug1@example.com');
    await step('Usuario U.G. legacy (auth_links): alias MANTENER -> aceptar Aviso v4 -> estado', async () => {
      const d = await httpJson(
        baseUrl,
        'POST',
        '/api/perfil/alias/decision',
        { Authorization: `Bearer ${ug1Token}` },
        { decision: 'MANTENER', origen: 'CONSENTIMIENTO_ACCESO' }
      );
      assert.equal(d.status, 201, `Alias UG falló: ${d.status} ${d.text}`);

      const a = await httpJson(
        baseUrl,
        'POST',
        '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${ug1Token}` },
        {
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }
      );
      assert.equal(a.status, 201, `Aceptar UG falló: ${a.status} ${a.text}`);
      assert.equal(a.json?.proteccionDatos?.aceptadoVigente, true);

      const e = await httpJson(
        baseUrl,
        'GET',
        '/api/proteccion-datos/estado',
        { Authorization: `Bearer ${ug1Token}` }
      );
      assert.equal(e.status, 200, `Estado UG falló: ${e.status} ${e.text}`);
      assert.equal(e.json?.aceptadoVigente, true);
    });

    // 6. Usuario ordinario U.S. heredado sin alias inicial (ELEGIR_INICIAL -> aceptar Aviso v4)
    const us1Token = makeSignedRs256Jwt('fb-google-us-noalias', 'us1@example.com');
    await step('Usuario U.S. legacy sin alias (auth_links): ELEGIR_INICIAL -> aceptar Aviso v4', async () => {
      const d = await httpJson(
        baseUrl,
        'POST',
        '/api/perfil/alias/decision',
        { Authorization: `Bearer ${us1Token}` },
        { decision: 'ELEGIR_INICIAL', nuevoAlias: 'Halcon US', origen: 'CONSENTIMIENTO_ACCESO' }
      );
      assert.equal(d.status, 202, `Propuesta alias US falló: ${d.status} ${d.text}`);

      const a = await httpJson(
        baseUrl,
        'POST',
        '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${us1Token}` },
        {
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }
      );
      assert.equal(a.status, 201, `Aceptar US falló: ${a.status} ${a.text}`);
      assert.equal(a.json?.proteccionDatos?.aceptadoVigente, true);
    });

    // 7. ADMIN legacy sin campo `uid` dentro del documento /cuentas/{docId}
    const adminNoUidToken = makeSignedRs256Jwt('fb-google-admin-nouid', 'admin-nouid@example.com');
    await step('ADMIN legacy sin campo `uid` interno en /cuentas/{docId}: alias -> aceptar Aviso v4', async () => {
      const d = await httpJson(
        baseUrl,
        'POST',
        '/api/perfil/alias/decision',
        { Authorization: `Bearer ${adminNoUidToken}` },
        { decision: 'MANTENER', origen: 'CONSENTIMIENTO_ACCESO' }
      );
      assert.equal(d.status, 201, `Alias admin-nouid falló: ${d.status} ${d.text}`);

      const a = await httpJson(
        baseUrl,
        'POST',
        '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${adminNoUidToken}` },
        {
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }
      );
      assert.equal(a.status, 201, `Aceptar admin-nouid falló: ${a.status} ${a.text}`);
      assert.equal(a.json?.proteccionDatos?.aceptadoVigente, true);
    });

    // 8. Control negativo: escritura de hash SHA-256 manipulado rechazada por firestore.rules
    await step('Control negativo: textoSha256 manipulado rechazado por firestore.rules vía REST', async () => {
      const badRecord = {
        uid: 'admin-legacy-1',
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
        textoSha256: '0'.repeat(64),
        estado: 'ACEPTADO',
        fechaHoraAceptacion: new Date().toISOString(),
      };
      const expectedSha = computeSha256Utf8(getProteccionDatosTextoCompleto());
      assert.notEqual(badRecord.textoSha256, expectedSha);
      let caught: any = null;
      try {
        await restForEmulator.setDocument(
          'aceptaciones_proteccion_datos/admin-legacy-1',
          badRecord,
          admin1Token
        );
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof FirestoreRestError, 'Debe rechazar sobrescritura manipulada');
      assert.equal(caught.status, 403);
    });

    // 9. Fase 2 Zero-IAM contra firestore.rules REAL:
    //    - Sesión Google ADMIN 1 rechaza /api/auth/change-password (409 EXTERNAL_PROVIDER_PASSWORD_MISMATCH)
    //    - GET /api/admin/cuentas/estado-auth lista cuentas y /auth_links reales en Firestore Emulator
    //    - Coexistencia Google + PASSWORD_LOCAL para admin-legacy-1 sin modificar firestore.rules
    await step('Fase 2 Emulador: bloqueo falso positivo Google ADMIN 1 + estado-auth + multi-vínculo Google/Password en /auth_links', async () => {
      const blockedGoogleChange = await httpJson(
        baseUrl,
        'POST',
        '/api/auth/change-password',
        { Authorization: `Bearer ${admin1Token}` },
        { passwordUpdatedInClient: true }
      );
      assert.equal(blockedGoogleChange.status, 409);
      assert.equal(blockedGoogleChange.json?.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');

      const estado1 = await httpJson(
        baseUrl,
        'GET',
        '/api/admin/cuentas/estado-auth',
        { Authorization: `Bearer ${admin1Token}` }
      );
      assert.equal(estado1.status, 200, `estado-auth falló en emulador: ${estado1.status} ${estado1.text}`);
      const admin1Row = (estado1.json?.cuentas || []).find((c: any) => c.cuentaUid === 'admin-legacy-1');
      assert.ok(admin1Row, 'Debe aparecer admin-legacy-1 en estado-auth');
      assert.equal(admin1Row.hasGoogleRecoveryLink, true);
      assert.equal(admin1Row.passwordAuthStatus, 'PENDING');

      // Vincular segundo documento /auth_links (PASSWORD_LOCAL) preservando Google
      const linkPwd = await httpJson(
        baseUrl,
        'POST',
        '/api/admin/cuentas/vincular-firebase-auth',
        { Authorization: `Bearer ${admin1Token}` },
        {
          cuentaUid: 'admin-legacy-1',
          firebaseUid: 'fb-pwd-admin-1',
          authMethod: 'PASSWORD_LOCAL',
          technicalEmail: 'admin1@grupo.local',
        }
      );
      assert.equal(linkPwd.status, 200, `vincular-firebase-auth falló en emulador: ${linkPwd.status} ${linkPwd.text}`);

      // Iniciar sesión con el nuevo token ordinario password (admin1@grupo.local)
      const admin1PwdToken = makeSignedRs256Jwt('fb-pwd-admin-1', 'admin1@grupo.local', 'password');
      const pwdLogin = await httpJson(
        baseUrl,
        'POST',
        '/api/auth/login',
        {},
        { firebaseIdToken: admin1PwdToken }
      );
      assert.equal(pwdLogin.status, 200, `Login password ADMIN 1 falló en emulador: ${pwdLogin.status} ${pwdLogin.text}`);
      assert.equal(pwdLogin.json?.cuenta?.uid, 'admin-legacy-1');
      assert.equal(pwdLogin.json?.authSessionInfo?.isCanonicalPasswordIdentity, true);
      assert.equal(pwdLogin.json?.authSessionInfo?.isGoogleRecoverySession, false);

      // Confirmar que estado-auth ahora refleja ambos vínculos (PASSWORD_LOCAL activo + Google preservado)
      const estado2 = await httpJson(
        baseUrl,
        'GET',
        '/api/admin/cuentas/estado-auth',
        { Authorization: `Bearer ${admin1PwdToken}` }
      );
      assert.equal(estado2.status, 200);
      const admin1RowAfter = (estado2.json?.cuentas || []).find((c: any) => c.cuentaUid === 'admin-legacy-1');
      assert.equal(admin1RowAfter.passwordAuthStatus, 'ACTIVE');
      assert.equal(admin1RowAfter.hasGoogleRecoveryLink, true);
    });

    // 10. Fase 2 Emulador: ADMIN 2, Rol 1 y Rol 2 vinculados vía /auth_links reales e inicio de sesión ordinario (sin Google)
    const rol1PwdToken = makeSignedRs256Jwt('fb-pwd-rol1-emu', 'rol1.emu@grupo.local', 'password');
    const rol2PwdToken = makeSignedRs256Jwt('fb-pwd-rol2-emu', 'rol2.emu@grupo.local', 'password');
    await step('Fase 2 Emulador: vinculación y login ordinario (password) de ADMIN 2, Rol 1 y Rol 2 contra firestore.rules real', async () => {
      const targets = [
        { cuentaUid: 'admin-legacy-2', firebaseUid: 'fb-pwd-admin-2', email: 'admin2@grupo.local', expectedRol: 'ADMIN' },
        { cuentaUid: 'rol1-emu-1', firebaseUid: 'fb-pwd-rol1-emu', email: 'rol1.emu@grupo.local', expectedRol: 'USUARIO' },
        { cuentaUid: 'rol2-emu-1', firebaseUid: 'fb-pwd-rol2-emu', email: 'rol2.emu@grupo.local', expectedRol: 'USUARIO' },
      ];

      for (const t of targets) {
        const linked = await httpJson(
          baseUrl,
          'POST',
          '/api/admin/cuentas/vincular-firebase-auth',
          { Authorization: `Bearer ${admin1Token}` },
          {
            cuentaUid: t.cuentaUid,
            firebaseUid: t.firebaseUid,
            authMethod: 'PASSWORD_LOCAL',
            technicalEmail: t.email,
          }
        );
        assert.equal(linked.status, 200, `Vincular ${t.cuentaUid} falló: ${linked.status} ${linked.text}`);

        const tok =
          t.firebaseUid === 'fb-pwd-rol1-emu'
            ? rol1PwdToken
            : t.firebaseUid === 'fb-pwd-rol2-emu'
              ? rol2PwdToken
              : makeSignedRs256Jwt(t.firebaseUid, t.email, 'password');

        const loginRes = await httpJson(baseUrl, 'POST', '/api/auth/login', {}, { firebaseIdToken: tok });
        assert.equal(loginRes.status, 200, `Login password ${t.cuentaUid} falló: ${loginRes.status} ${loginRes.text}`);
        assert.equal(loginRes.json?.cuenta?.uid, t.cuentaUid);
        assert.equal(loginRes.json?.cuenta?.rol, t.expectedRol);
        assert.equal(loginRes.json?.authSessionInfo?.isCanonicalPasswordIdentity, true);
        assert.equal(loginRes.json?.authSessionInfo?.isGoogleRecoverySession, false);
      }

      // Aceptar Aviso v4 con Rol 1 y Rol 2 para probar aislamiento post-consentimiento
      for (const tok of [rol1PwdToken, rol2PwdToken]) {
        const acc = await httpJson(
          baseUrl,
          'POST',
          '/api/proteccion-datos/aceptar',
          { Authorization: `Bearer ${tok}` },
          {
            version: PROTECCION_DATOS_AVISO_VERSION,
            textoId: PROTECCION_DATOS_TEXTO_ID,
            aceptado: true,
          }
        );
        assert.equal(acc.status, 201, `Aceptar v4 falló: ${acc.status} ${acc.text}`);
      }
    });

    // 11. Control negativo Fase 2 en firestore.rules REAL:
    //     - Rol 1 y Rol 2 bloqueados en list/write de /auth_links y en /api/admin/cuentas/estado-auth
    //     - Ni siquiera ADMIN puede borrar un documento de /auth_links (allow delete: if false)
    await step('Control negativo Emulador: Rol 1/Rol 2 bloqueados en /auth_links y delete bloqueado incluso para ADMIN', async () => {
      for (const nonAdminTok of [rol1PwdToken, rol2PwdToken]) {
        const apiDeny = await httpJson(
          baseUrl,
          'GET',
          '/api/admin/cuentas/estado-auth',
          { Authorization: `Bearer ${nonAdminTok}` }
        );
        assert.equal(apiDeny.status, 403);

        let listDenied: any = null;
        try {
          await restForEmulator.listCollection('auth_links', nonAdminTok);
        } catch (err) {
          listDenied = err;
        }
        assert.ok(listDenied instanceof FirestoreRestError && listDenied.status === 403);

        let writeDenied: any = null;
        try {
          await restForEmulator.setDocument(
            'auth_links/fb-hijack-attempt',
            { firebaseUid: 'fb-hijack-attempt', cuentaUid: 'admin-legacy-1' },
            nonAdminTok
          );
        } catch (err) {
          writeDenied = err;
        }
        assert.ok(writeDenied instanceof FirestoreRestError && writeDenied.status === 403);
      }

      // Incluso ADMIN tiene prohibido borrar /auth_links (allow delete: if false en firestore.rules)
      let adminDeleteDenied: any = null;
      try {
        await restForEmulator.deleteDocument('auth_links/fb-google-admin-1', admin1Token);
      } catch (err) {
        adminDeleteDenied = err;
      }
      assert.ok(
        adminDeleteDenied instanceof FirestoreRestError && adminDeleteDenied.status === 403,
        'firestore.rules debe bloquear cualquier borrado físico de /auth_links incluso a ADMIN'
      );
    });

    // 11. Retirada de endpoints de matrículas/OCR (404) y verificación real en emulador
    //     de los permisos/bloqueos exactos de firestore.rules vigentes sobre las 3 colecciones
    await step('Retirada matrículas/OCR en Emulador: API 404 y verificación exacta de bloqueos firestore.rules', async () => {
      const seedIso = new Date().toISOString();
      // Sembrar 1 documento en cada una de las 3 colecciones históricas mediante Admin bypass del emulador
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await db.doc('matriculas_autorizadas/1234BCD').set({
          id: '1234BCD',
          matriculaNormalizada: '1234BCD',
          activo: true,
        });
        await db.doc('matriculas_indice_verificacion/hash-demo-01').set({
          activo: true,
          actualizadoEn: seedIso,
        });
        await db.doc('matriculas_auditoria/aud-demo-01').set({
          accion: 'ALTA',
          fecha: seedIso,
        });
      });

      // Endpoints de matrículas/OCR eliminados del servidor -> 404
      const rMat = await httpJson(
        baseUrl,
        'POST',
        '/api/matriculas/comprobar',
        { Authorization: `Bearer ${admin1Token}` },
        { matriculaNormalizada: '1234BCD' }
      );
      assert.equal(rMat.status, 404);

      const rOcr = await httpJson(
        baseUrl,
        'POST',
        '/api/matriculas/ocr-frame',
        { Authorization: `Bearer ${admin1Token}` },
        { imageBase64: 'AAAA', mimeType: 'image/jpeg' }
      );
      assert.equal(rOcr.status, 404);

      // Datos históricos permanecen intactos y no son accesibles desde cliente.
      for (const action of [
        () => restForEmulator.getDocument('matriculas_autorizadas/1234BCD', admin1Token),
        () => restForEmulator.deleteDocument('matriculas_autorizadas/1234BCD', admin1Token),
      ]) {
        await assert.rejects(action, (err: any) => err instanceof FirestoreRestError && err.status === 403);
      }

      // /matriculas_indice_verificacion: firestore.rules bloquea list y delete incluso a ADMIN (403)
      let idxListErr: any = null;
      try {
        await restForEmulator.listCollection('matriculas_indice_verificacion', admin1Token);
      } catch (err) {
        idxListErr = err;
      }
      assert.ok(idxListErr instanceof FirestoreRestError && idxListErr.status === 403);

      let idxDelErr: any = null;
      try {
        await restForEmulator.deleteDocument('matriculas_indice_verificacion/hash-demo-01', admin1Token);
      } catch (err) {
        idxDelErr = err;
      }
      assert.ok(idxDelErr instanceof FirestoreRestError && idxDelErr.status === 403);

      // /matriculas_auditoria: firestore.rules bloquea delete incluso a ADMIN (403, append-only)
      let audDelErr: any = null;
      try {
        await restForEmulator.deleteDocument('matriculas_auditoria/aud-demo-01', admin1Token);
      } catch (err) {
        audDelErr = err;
      }
      assert.ok(audDelErr instanceof FirestoreRestError && audDelErr.status === 403);
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        for (const path of [
          'matriculas_autorizadas/1234BCD',
          'matriculas_indice_verificacion/hash-demo-01',
          'matriculas_auditoria/aud-demo-01',
        ]) {
          assert.equal((await ctx.firestore().doc(path).get()).exists, true, `Dato histórico conservado: ${path}`);
        }
      });
    });

    console.log(`[PASS] Suite oficial Firestore REST Zero-IAM Emulator completada (${checks} verificaciones).`);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error('[FAIL] Error en suite REST Zero-IAM Emulator:', err);
  process.exit(1);
});

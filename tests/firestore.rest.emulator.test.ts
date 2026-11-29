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

function buildPayload(uid: string, email: string) {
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
      identities: {
        'google.com': [`google-${uid}`],
        email: [email],
      },
      sign_in_provider: 'google.com',
    },
  };
}

function makeUnsignedEmulatorJwt(uid: string, email: string): string {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = b64url(JSON.stringify(buildPayload(uid, email)));
  return `${header}.${payload}.`;
}

function makeSignedRs256Jwt(uid: string, email: string): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }));
  const payload = b64url(JSON.stringify(buildPayload(uid, email)));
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

    await step('ADMIN legacy: diagnóstico granular saveDataProtectionAcceptance + listCollection vs runQuery', async () => {
      const diagRecord = {
        uid: 'admin-legacy-1',
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
        textoSha256: computeSha256Utf8(getProteccionDatosTextoCompleto()),
        estado: 'ACEPTADO',
        fechaHoraAceptacion: new Date().toISOString(),
        ipOrigen: '127.0.0.1',
        userAgent: 'rest-emulator-test',
      };
      const substeps: Array<[string, () => Promise<unknown>]> = [
        ['get_root', () => restForEmulator.getDocument('aceptaciones_proteccion_datos/admin-legacy-1', admin1Token)],
        ['create_root', () => restForEmulator.createDocument('aceptaciones_proteccion_datos/admin-legacy-1', diagRecord, admin1Token)],
        ['get_hist', () => restForEmulator.getDocument(`aceptaciones_proteccion_datos/admin-legacy-1/historial/${PROTECCION_DATOS_AVISO_VERSION}`, admin1Token)],
        ['create_hist', () => restForEmulator.createDocument(`aceptaciones_proteccion_datos/admin-legacy-1/historial/${PROTECCION_DATOS_AVISO_VERSION}`, diagRecord, admin1Token)],
        ['list_hist', () => restForEmulator.listCollection('aceptaciones_proteccion_datos/admin-legacy-1/historial', admin1Token)],
        ['query_hist', () => restForEmulator.runQuery({ collectionId: 'historial', parentRelPath: 'aceptaciones_proteccion_datos/admin-legacy-1', idToken: admin1Token })],
      ];
      const trace: string[] = [];
      for (const [name, fn] of substeps) {
        try {
          await fn();
          trace.push(`${name}=OK`);
        } catch (err: any) {
          const msg = err instanceof FirestoreRestError
            ? `ERR(${err.status}/${err.firestoreCode}:${err.message})`
            : `ERR(${err?.message || err})`;
          trace.push(`${name}=${msg}`);
        }
      }
      const failedSteps = trace.filter((t) => !t.endsWith('=OK'));
      if (failedSteps.length > 0) {
        throw new Error(`DIAG_TRACE: ${trace.join(' ; ')}`);
      }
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
      if (r.json?.success !== true || r.json?.proteccionDatos?.aceptadoVigente !== true || r.json?.proteccionDatos?.versionAceptada !== PROTECCION_DATOS_AVISO_VERSION) {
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
      assert.equal(r.json?.proteccionDatos?.aceptadoVigente, true);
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

      const a = await httpJson(
        baseUrl,
        'POST',
        '/api/proteccion-datos/aceptar',
        { Authorization: `Bearer ${adminV3Token}` },
        {
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }
      );
      assert.equal(a.status, 201, `Aceptar v4 desde v3 falló: ${a.status} ${a.text}`);
      assert.equal(a.json?.proteccionDatos?.aceptadoVigente, true);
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

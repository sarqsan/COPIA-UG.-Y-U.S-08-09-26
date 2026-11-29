/**
 * SUITE DE VERIFICACIÓN ZERO-IAM Y PREPARACIÓN DE PRODUCCIÓN U.S. (0 €)
 *
 * Verifica de extremo a extremo (con claves RSA-2048 reales para Firebase ID Tokens RS256,
 * un servidor HTTP real compatible con Firestore REST v1 y un mock HTTP real de Identity Toolkit):
 *  Z-01: Arranque de producción estricta SIN FIREBASE_SERVICE_ACCOUNT_JSON ni clave IAM privada
 *  Z-02: Verificación RS256 estricta (firma, iss, aud, proyecto, exp, alg) — rechazo de cookies y JWT HMAC propios
 *  Z-03: Control de acceso por rol, estado activo=false, revocación persistente (/sesiones_revocadas) y tokenValidAfter
 *  Z-04: Preservación de cuentas heredadas (uid y personaId) mediante /auth_links sin reseteo masivo; bloqueo 501 en alta anónima
 *  Z-05: Aviso v4 inmutable (SHA-256), flujo de alias con revisión ADMIN, proyecciones mínimas (directorio, ausencias U.S., matrículas, OCR)
 *  Z-06: Sellado HMAC-SHA256, verificación autenticada y rate-limit distribuido monotónico en /cuentas/{uid}/rate_limits
 *  Z-07: Respaldos y restauración ADMIN en Zero-IAM (backup emergencia pre-restauración, >1 MiB fragmentado, 0 DELETE físicos / archivado lógico, aislamiento U.G./U.S.)
 *  Z-08: Web Push VAPID (RFC 8291/8292, 0 €) con cifrado AES-256-GCM en /push_buzones, anti-SSRF y controles I-03 intactos
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as webpushModule from 'web-push';
import { createServerApp } from '../server';
import {
  createDefaultServerStore,
  computeBackupPayloadSha256,
} from '../server/firebaseAdminStore';
import { createZeroIamServerStore } from '../server/zeroIamServerStore';
import {
  getConfiguredFirebaseProjectId,
  getConfiguredFirebaseWebApiKey,
} from '../server/firebaseIdTokenVerifier';
import {
  FIREBASE_WEB_CLIENT_FALLBACK_CONFIG,
  resolveFirebaseWebClientConfig,
} from '../server/firebaseWebClientConfig';
import {
  encodeFirestoreFields as jsObjectToFirestoreFields,
  decodeFirestoreFields as firestoreFieldsToJsObject,
  decodeFirestoreValue as firestoreValueToJs,
  readConfiguredFirestoreDatabaseId,
} from '../server/firestoreRestClient';
import { signSessionToken as issueSessionToken } from '../server/securityConfig';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

const webpush: typeof webpushModule =
  (webpushModule as any).default && typeof (webpushModule as any).default.generateVAPIDKeys === 'function'
    ? (webpushModule as any).default
    : webpushModule;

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

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const TEST_PROJECT_ID = 'zero-iam-us-test-project';
const TEST_DB_ID = '(default)';
const TEST_KID = 'test-google-kid-2026';

// Par RSA-2048 real para emitir y verificar Firebase ID Tokens RS256 auténticos en test
const { publicKey: rsaPublicKey, privateKey: rsaPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const rsaPublicPem = rsaPublicKey.export({ type: 'spki', format: 'pem' }).toString();

function signTestFirebaseIdToken(params: {
  sub: string;
  email?: string;
  aud?: string;
  iss?: string;
  iat?: number;
  exp?: number;
  auth_time?: number;
  kid?: string;
  alg?: string;
  tamperSignature?: boolean;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = {
    alg: params.alg || 'RS256',
    kid: params.kid || TEST_KID,
    typ: 'JWT',
  };
  const payload = {
    iss: params.iss || `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    aud: params.aud || TEST_PROJECT_ID,
    auth_time: params.auth_time ?? nowSec - 10,
    user_id: params.sub,
    sub: params.sub,
    iat: params.iat ?? nowSec - 5,
    exp: params.exp ?? nowSec + 3600,
    email: params.email || `${params.sub}@grupo.local`,
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  let sig = signer.sign(rsaPrivateKey);
  if (params.tamperSignature) {
    sig = Buffer.from(sig);
    sig[0] ^= 0xff;
  }
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

/**
 * Servidor HTTP real compatible con Firestore REST API v1 en memoria para validar
 * cada llamada HTTP de ZeroIamServerStore (get, create, patch, commit, runQuery, transactions),
 * verificando que JAMÁS se realice ningún DELETE físico y que TODA llamada lleve Bearer token.
 */
interface MockFirestoreRestServer {
  baseUrl: string;
  docs: Map<string, Record<string, any>>;
  deleteCalls: string[];
  bearerHeadersSeen: string[];
  close(): Promise<void>;
}

async function startMockFirestoreRestServer(): Promise<MockFirestoreRestServer> {
  const docs = new Map<string, Record<string, any>>();
  const deleteCalls: string[] = [];
  const bearerHeadersSeen: string[] = [];
  const docPrefix = `/v1/projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents`;

  const formatDoc = (relPath: string, data: Record<string, any>) => ({
    name: `projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents/${relPath}`,
    fields: jsObjectToFirestoreFields(data),
    createTime: '2026-11-28T00:00:00.000Z',
    updateTime: '2026-11-28T00:00:00.000Z',
  });

  const evalFilter = (data: Record<string, any>, filter: any): boolean => {
    if (!filter) return true;
    if (filter.compositeFilter) {
      return (filter.compositeFilter.filters || []).every((f: any) => evalFilter(data, f));
    }
    if (filter.fieldFilter) {
      const fieldPath = String(filter.fieldFilter.field?.fieldPath || '');
      const op = String(filter.fieldFilter.op || 'EQUAL');
      const expected = firestoreValueToJs(filter.fieldFilter.value);
      const actual = fieldPath.split('.').reduce((acc: any, part) => (acc ? acc[part] : undefined), data);
      if (op === 'EQUAL') return actual === expected;
      if (op === 'NOT_EQUAL') return actual !== expected;
      if (op === 'IN' && Array.isArray(expected)) return expected.includes(actual);
      if (op === 'LESS_THAN_OR_EQUAL') return actual <= expected;
      if (op === 'GREATER_THAN_OR_EQUAL') return actual >= expected;
      return false;
    }
    return true;
  };

  const readJsonBody = (req: http.IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      });
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      if (!authHeader.startsWith('Bearer ')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 401, message: 'Missing Bearer token' } }));
        return;
      }
      bearerHeadersSeen.push(authHeader);

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(urlObj.pathname);

      // beginTransaction
      if (req.method === 'POST' && pathname === `${docPrefix}:beginTransaction`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ transaction: base64UrlEncode(`tx-${Date.now()}-${Math.random()}`) }));
        return;
      }

      // rollback
      if (req.method === 'POST' && pathname === `${docPrefix}:rollback`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      // commit
      if (req.method === 'POST' && pathname === `${docPrefix}:commit`) {
        const body = await readJsonBody(req);
        const writes = Array.isArray(body.writes) ? body.writes : [];
        for (const w of writes) {
          if (w.delete) {
            deleteCalls.push(String(w.delete));
            const rel = String(w.delete).replace(
              `projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents/`,
              ''
            );
            docs.delete(rel);
          } else if (w.update) {
            const rel = String(w.update.name || '').replace(
              `projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents/`,
              ''
            );
            const incoming = firestoreFieldsToJsObject(w.update.fields || {});
            const prev = docs.get(rel);
            if (w.currentDocument?.exists === false && prev) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 409, message: 'ALREADY_EXISTS' } }));
              return;
            }
            if (w.updateMask?.fieldPaths && prev) {
              const merged = { ...prev };
              for (const fp of w.updateMask.fieldPaths) {
                if (fp in incoming) merged[fp] = incoming[fp];
                else delete merged[fp];
              }
              docs.set(rel, merged);
            } else {
              docs.set(rel, incoming);
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ writeResults: writes.map(() => ({ updateTime: new Date().toISOString() })) }));
        return;
      }

      // runQuery
      if (req.method === 'POST' && pathname.endsWith(':runQuery')) {
        const parentRel = pathname
          .slice(docPrefix.length)
          .replace(/:runQuery$/, '')
          .replace(/^\/+/, '');
        const body = await readJsonBody(req);
        const sq = body.structuredQuery || {};
        const colId = sq.from?.[0]?.collectionId;
        const prefix = parentRel ? `${parentRel}/${colId}/` : `${colId}/`;
        const matches: any[] = [];
        for (const [k, v] of docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes('/')) continue;
          if (!evalFilter(v, sq.where)) continue;
          matches.push({ document: formatDoc(k, v) });
        }
        const limitVal = sq.limit ? Number(sq.limit) : matches.length;
        const limited = matches.slice(0, limitVal);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(limited.length > 0 ? limited : [{ readTime: new Date().toISOString() }]));
        return;
      }

      const relPath = pathname.slice(docPrefix.length).replace(/^\/+/, '');
      const segments = relPath.split('/').filter(Boolean);

      // GET collection list (odd segments)
      if (req.method === 'GET' && segments.length % 2 === 1) {
        const prefix = `${relPath}/`;
        const list: any[] = [];
        for (const [k, v] of docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          if (k.slice(prefix.length).includes('/')) continue;
          list.push(formatDoc(k, v));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ documents: list }));
        return;
      }

      // GET single doc (even segments)
      if (req.method === 'GET' && segments.length % 2 === 0) {
        const found = docs.get(relPath);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 404, message: 'NOT_FOUND' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(relPath, found)));
        return;
      }

      // POST create document in collection
      if (req.method === 'POST' && segments.length % 2 === 1) {
        const docId = urlObj.searchParams.get('documentId') || `auto-${Date.now()}`;
        const fullRel = `${relPath}/${docId}`;
        if (docs.has(fullRel)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 409, message: 'ALREADY_EXISTS' } }));
          return;
        }
        const body = await readJsonBody(req);
        const obj = firestoreFieldsToJsObject(body.fields || {});
        docs.set(fullRel, obj);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(fullRel, obj)));
        return;
      }

      // PATCH document
      if (req.method === 'PATCH' && segments.length % 2 === 0) {
        const body = await readJsonBody(req);
        const incoming = firestoreFieldsToJsObject(body.fields || {});
        const maskPaths = urlObj.searchParams.getAll('updateMask.fieldPaths');
        const prev = docs.get(relPath);
        if (maskPaths.length > 0 && prev) {
          const merged = { ...prev };
          for (const fp of maskPaths) {
            if (fp in incoming) merged[fp] = incoming[fp];
            else delete merged[fp];
          }
          docs.set(relPath, merged);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatDoc(relPath, merged)));
        } else {
          docs.set(relPath, incoming);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatDoc(relPath, incoming)));
        }
        return;
      }

      // DELETE document (en Zero-IAM nunca debe invocarse sobre colecciones protegidas)
      if (req.method === 'DELETE') {
        deleteCalls.push(relPath);
        docs.delete(relPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: `Unhandled ${req.method} ${pathname}` } }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Internal error' } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    docs,
    deleteCalls,
    bearerHeadersSeen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function runSuite() {
  console.log('\n====================================================================');
  console.log(' SUITE ZERO-IAM Y PRODUCCIÓN U.S. (0 € SIN CLAVE PRIVADA IAM)');
  console.log('====================================================================\n');

  const vapidKeys = webpush.generateVAPIDKeys();
  const TEST_AUTH_SECRET = 'zero-iam-prod-auth-secret-32-chars-minimum-ok-2026';
  const TEST_CSV_SECRET = 'zero-iam-prod-csv-hmac-secret-32-chars-minimum-2026';

  // -------------------------------------------------------------------------
  // Z-01: Arranque de producción estricta SIN FIREBASE_SERVICE_ACCOUNT_JSON
  // -------------------------------------------------------------------------
  await test('Z-01: Arranque en producción estricta SIN FIREBASE_SERVICE_ACCOUNT_JSON ni GOOGLE_APPLICATION_CREDENTIALS activa Zero-IAM y /api/health=200', async () => {
    await withEnv(
      {
        NODE_ENV: 'production',
        VERCEL_ENV: 'production',
        VERCEL_PROJECT_PRODUCTION_URL: 'us-app-prod.vercel.app',
        AUTH_SESSION_SECRET: TEST_AUTH_SECRET,
        CSV_HMAC_SECRET: TEST_CSV_SECRET,
        CORS_ALLOWED_ORIGINS: 'https://us-app-prod.vercel.app',
        FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
        FIREBASE_AUTH_MODE: undefined,
      },
      async () => {
        const defaultStore = await createDefaultServerStore();
        assert.equal(defaultStore.isZeroIamMode, true, 'Debe arrancar en modo Zero-IAM');
        assert.equal(defaultStore.storeMode, 'zero-iam-firestore-rest');
        assert.equal(defaultStore.isFirebaseAdminReady, false);

        const { app } = await createServerApp({ enableFrontendMiddleware: false });
        const srv = http.createServer(app);
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
        const port = (srv.address() as any).port;
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/health`);
          assert.equal(res.status, 200);
          const body = await res.json();
          assert.equal(body.status, 'ok');
          const serialized = JSON.stringify(body);
          assert.ok(!serialized.includes('AUTH_SESSION_SECRET'));
          assert.ok(!serialized.includes('FIREBASE_SERVICE_ACCOUNT_JSON'));
        } finally {
          srv.closeAllConnections?.();
          await new Promise<void>((resolve) => srv.close(() => resolve()));
        }
      }
    );
  });

  // Servidor Firestore REST v1 real para pruebas end-to-end Z-02..Z-08
  const mockFs = await startMockFirestoreRestServer();
  const capturedWebPushes: Array<{ endpoint: string; payload: any }> = [];

  await withEnv(
    {
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
      AUTH_SESSION_SECRET: TEST_AUTH_SECRET,
      CSV_HMAC_SECRET: TEST_CSV_SECRET,
      CORS_ALLOWED_ORIGINS: 'https://us-app-prod.vercel.app',
      FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
      FIREBASE_PROJECT_ID: TEST_PROJECT_ID,
      FIRESTORE_DATABASE_ID: TEST_DB_ID,
      FIREBASE_WEB_API_KEY: 'test-web-api-key',
      VAPID_PUBLIC_KEY: vapidKeys.publicKey,
      VAPID_PRIVATE_KEY: vapidKeys.privateKey,
      VAPID_SUBJECT: 'mailto:admin@us-prod.local',
    },
    async () => {
      // Seed inicial de datos históricos reales en Firestore REST (preservando UIDs y personaIds legados)
      const nowIso = new Date().toISOString();
      mockFs.docs.set('cuentas/admin-us-1', {
        id: 'admin-us-1',
        uid: 'admin-us-1',
        personaId: 'pers-admin-1',
        username: 'admin_us',
        email: 'admin_us@grupo.local',
        nombre: 'Admin Uno',
        alias: 'AdminUno',
        rol: 'ADMIN',
        tipoServicio: 'US',
        activo: true,
        fechaCreacion: nowIso,
      });
      mockFs.docs.set('cuentas/admin-us-2', {
        id: 'admin-us-2',
        uid: 'admin-us-2',
        personaId: 'pers-admin-2',
        username: 'admin_us_2',
        email: 'admin_us_2@grupo.local',
        nombre: 'Admin Dos',
        alias: 'AdminDos',
        rol: 'ADMIN',
        tipoServicio: 'US',
        activo: true,
        fechaCreacion: nowIso,
      });
      mockFs.docs.set('cuentas/user-legacy-us-001', {
        id: 'user-legacy-us-001',
        uid: 'user-legacy-us-001',
        personaId: 'pers-us-legacy-001',
        username: 'us_legacy_01',
        email: 'us_legacy_01@grupo.local',
        nombre: 'Integrante Heredado US',
        alias: 'HalconUS',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
        fechaCreacion: '2025-01-10T00:00:00.000Z',
      });
      mockFs.docs.set('cuentas/user-us-2', {
        id: 'user-us-2',
        uid: 'user-us-2',
        personaId: 'pers-us-2',
        username: 'us_comp_02',
        email: 'us_comp_02@grupo.local',
        nombre: 'Compañero US 2',
        alias: 'LinceUS',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: true,
        fechaCreacion: nowIso,
      });
      mockFs.docs.set('cuentas/user-ug-1', {
        id: 'user-ug-1',
        uid: 'user-ug-1',
        personaId: 'pers-ug-1',
        username: 'ug_oper_01',
        email: 'ug_oper_01@grupo.local',
        nombre: 'Operador UG 1',
        alias: 'BravoUG',
        rol: 'USUARIO',
        tipoServicio: 'GUARDIA',
        activo: true,
        fechaCreacion: nowIso,
      });
      mockFs.docs.set('cuentas/user-inactivo-1', {
        id: 'user-inactivo-1',
        uid: 'user-inactivo-1',
        personaId: 'pers-inactivo-1',
        username: 'us_baja',
        email: 'us_baja@grupo.local',
        nombre: 'Cuenta Baja',
        rol: 'USUARIO',
        tipoServicio: 'US',
        activo: false,
        fechaCreacion: nowIso,
      });

      mockFs.docs.set('personas/pers-us-legacy-001', {
        id: 'pers-us-legacy-001',
        nombre: 'Nombre Real Confidencial 1',
        alias: 'HalconUS',
        empleo: 'ROL 2',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        telefono: '600111222',
        email: 'confidencial@example.invalid',
        activo: true,
      });
      mockFs.docs.set('personas/pers-us-2', {
        id: 'pers-us-2',
        nombre: 'Nombre Real Confidencial 2',
        alias: 'LinceUS',
        empleo: 'ROL 2',
        grupo: 'US_SEGURIDAD',
        tipoServicio: 'US',
        telefono: '600333444',
        activo: true,
      });
      mockFs.docs.set('personas/pers-ug-1', {
        id: 'pers-ug-1',
        nombre: 'Nombre Real UG',
        alias: 'BravoUG',
        empleo: 'ROL 2',
        grupo: 'U.G.',
        tipoServicio: 'GUARDIA',
        telefono: '600555666',
        activo: true,
      });

      mockFs.docs.set('matriculas_autorizadas/1234ABC', {
        id: '1234ABC',
        matriculaNormalizada: '1234ABC',
        titular: 'Titular Privado Confidencial',
        activo: true,
      });
      mockFs.docs.set('ausencias_us/aus-us-cupo-1', {
        id: 'aus-us-cupo-1',
        personaId: 'pers-us-2',
        personaNombre: 'Nombre Real Confidencial 2',
        tipoAusencia: 'VACACIONES',
        fechaInicio: '2026-12-10',
        fechaFin: '2026-12-15',
        estado: 'APROBADA',
        motivo: 'Motivo confidencial personal',
      });
      mockFs.docs.set('cuadrantes/cuad-us-vigente', {
        id: 'cuad-us-vigente',
        nombre: 'Cuadrante US Actual',
        tipoServicio: 'US',
        grupo: 'US_SEGURIDAD',
        estado: 'PUBLICADO',
      });
      mockFs.docs.set('cuadrantes/cuad-ug-intocable', {
        id: 'cuad-ug-intocable',
        nombre: 'Cuadrante UG Intocable',
        tipoServicio: 'GUARDIA',
        grupo: 'U.G.',
        estado: 'PUBLICADO',
      });

      // Aceptaciones previas de Aviso v4 para admin-us-1, admin-us-2, user-us-2, user-ug-1
      const v4Hash = 'd8e02236cd0a4c1fc1ddfb7f8ffaccc412976bd618a40a093c5143f8c4859ab6';
      for (const [uid] of [
        ['admin-us-1'],
        ['admin-us-2'],
        ['user-us-2'],
        ['user-ug-1'],
      ] as const) {
        mockFs.docs.set(`aceptaciones_proteccion_datos/${uid}`, {
          uid,
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          textoSha256: v4Hash,
          estado: 'ACEPTADO',
          fechaHoraAceptacion: nowIso,
        });
      }

      const zeroIamStore = createZeroIamServerStore({
        projectId: TEST_PROJECT_ID,
        databaseId: TEST_DB_ID,
        emulatorHost: new URL(mockFs.baseUrl).host,
        webPushSendFn: async (sub, payload) => {
          capturedWebPushes.push({ endpoint: sub.endpoint, payload });
          return { statusCode: 201 };
        },
      });

      // Mock de Google Identity Toolkit REST para login / signUp / updatePassword
      const authRestFetchMock: typeof fetch = async (input, init) => {
        const urlStr = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (urlStr.includes('accounts:signInWithPassword')) {
          if (body.email === 'us_legacy_01@grupo.local' && body.password === 'ClaveRobustaLegacy#2026') {
            const idToken = signTestFirebaseIdToken({ sub: 'fb-auth-uid-legacy-999', email: body.email });
            return new Response(
              JSON.stringify({
                localId: 'fb-auth-uid-legacy-999',
                email: body.email,
                idToken,
                refreshToken: 'ref-tok-legacy-999',
                expiresIn: '3600',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (urlStr.includes('accounts:signUp')) {
          const newFbUid = `fb-provisioned-${crypto.randomBytes(4).toString('hex')}`;
          const idToken = signTestFirebaseIdToken({ sub: newFbUid, email: body.email });
          return new Response(
            JSON.stringify({
              localId: newFbUid,
              email: body.email,
              idToken,
              refreshToken: 'ref-new',
              expiresIn: '3600',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (urlStr.includes('accounts:update')) {
          const newToken = signTestFirebaseIdToken({ sub: 'fb-auth-uid-legacy-999' });
          return new Response(
            JSON.stringify({
              localId: 'fb-auth-uid-legacy-999',
              idToken: newToken,
              refreshToken: 'ref-updated',
              expiresIn: '3600',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ error: { message: 'UNKNOWN_ENDPOINT' } }), { status: 404 });
      };

      const { app } = await createServerApp({
        store: zeroIamStore,
        documentoVerifyMaxRequests: 2,
        enableFrontendMiddleware: false,
        zeroIamVerifyOptions: {
          projectId: TEST_PROJECT_ID,
          publicKeysOverride: { [TEST_KID]: rsaPublicPem },
        },
        authRestFetchImpl: authRestFetchMock,
      });

      const srv = http.createServer(app);
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      const apiBase = `http://127.0.0.1:${(srv.address() as any).port}`;

      const adminToken = signTestFirebaseIdToken({ sub: 'admin-us-1', email: 'admin_us@grupo.local' });
      const admin2Token = signTestFirebaseIdToken({ sub: 'admin-us-2', email: 'admin_us_2@grupo.local' });
      const us2Token = signTestFirebaseIdToken({ sub: 'user-us-2', email: 'us_comp_02@grupo.local' });
      const ugToken = signTestFirebaseIdToken({ sub: 'user-ug-1', email: 'ug_oper_01@grupo.local' });
      const inactiveToken = signTestFirebaseIdToken({ sub: 'user-inactivo-1', email: 'us_baja@grupo.local' });
      const orphanFbToken = signTestFirebaseIdToken({ sub: 'fb-sin-cuenta-en-db', email: 'ext@example.invalid' });
      const legacyFbToken = signTestFirebaseIdToken({ sub: 'fb-auth-uid-legacy-999', email: 'us_legacy_01@grupo.local' });

      try {
        // -------------------------------------------------------------------
        // Z-02: Verificación estricta RS256 (sin cookies ni HMAC sustitutos)
        // -------------------------------------------------------------------
        await test('Z-02: Verificación RS256 rechaza ausente, alterado, expirado, aud/iss ajeno, cookie y JWT HMAC propio; acepta RS256 válido', async () => {
          const rNoAuth = await fetch(`${apiBase}/api/auth/me`);
          assert.equal(rNoAuth.status, 401);

          const rCookieOnly = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Cookie: 'session=fake-admin-cookie; uid=admin-us-1' },
          });
          assert.equal(rCookieOnly.status, 401);

          // JWT HMAC propio (antiguo mecanismo de sesión) DEBE ser rechazado en Zero-IAM
          const hmacSession = issueSessionToken({
            uid: 'admin-us-1',
            rol: 'ADMIN',
            personaId: 'pers-admin-1',
            tipoServicio: 'US',
            nombre: 'Admin Uno',
            username: 'admin_us',
          });
          const rHmac = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${hmacSession.token}` },
          });
          assert.equal(rHmac.status, 401, 'Zero-IAM NO debe aceptar tokens HMAC propios como sustituto de Firebase ID Token');

          const tampered = signTestFirebaseIdToken({ sub: 'admin-us-1', tamperSignature: true });
          const rTampered = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${tampered}` },
          });
          assert.equal(rTampered.status, 401);

          const expired = signTestFirebaseIdToken({
            sub: 'admin-us-1',
            iat: Math.floor(Date.now() / 1000) - 7200,
            exp: Math.floor(Date.now() / 1000) - 3600,
          });
          const rExpired = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${expired}` },
          });
          assert.equal(rExpired.status, 401);
          const expBody = await rExpired.json();
          assert.equal(expBody.code, 'TOKEN_EXPIRED');

          const wrongProject = signTestFirebaseIdToken({
            sub: 'admin-us-1',
            aud: 'otro-proyecto-malicioso',
            iss: 'https://securetoken.google.com/otro-proyecto-malicioso',
          });
          const rWrongProj = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${wrongProject}` },
          });
          assert.equal(rWrongProj.status, 401);

          const rValid = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          assert.equal(rValid.status, 200);
          const validBody = await rValid.json();
          assert.equal(validBody.cuenta.uid, 'admin-us-1');
          assert.equal(validBody.cuenta.rol, 'ADMIN');
        });

        // -------------------------------------------------------------------
        // Z-03: Usuario inactivo, sin ficha, no-admin y revocación persistente
        // -------------------------------------------------------------------
        await test('Z-03: Usuario inactivo (403), usuario sin ficha (403), no-admin en rutas ADMIN (403) y logout revoca el Firebase ID Token (401)', async () => {
          const rInactive = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${inactiveToken}` },
          });
          assert.equal(rInactive.status, 403);
          assert.equal((await rInactive.json()).code, 'ACCOUNT_DISABLED');

          const rOrphan = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${orphanFbToken}` },
          });
          assert.equal(rOrphan.status, 403);
          assert.equal((await rOrphan.json()).code, 'ACCOUNT_NOT_AUTHORIZED');

          const rNonAdminLink = await fetch(`${apiBase}/api/admin/cuentas/vincular-firebase-auth`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${us2Token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ cuentaUid: 'user-legacy-us-001', firebaseUid: 'fb-hijack' }),
          });
          assert.equal(rNonAdminLink.status, 403);

          const rNonAdminSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${us2Token}` },
          });
          assert.equal(rNonAdminSync.status, 403);

          // Revocación persistente por logout
          const disposableToken = signTestFirebaseIdToken({
            sub: 'user-us-2',
            iat: Math.floor(Date.now() / 1000) - 2,
          });
          const rBeforeLogout = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${disposableToken}` },
          });
          assert.equal(rBeforeLogout.status, 200);

          const rLogout = await fetch(`${apiBase}/api/auth/logout`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${disposableToken}` },
          });
          assert.equal(rLogout.status, 200);

          const rAfterLogout = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${disposableToken}` },
          });
          assert.equal(rAfterLogout.status, 401);
          assert.equal((await rAfterLogout.json()).code, 'SESSION_REVOKED');
        });

        // -------------------------------------------------------------------
        // Z-04: Preservación de cuentas heredadas vía /auth_links + 501 en alta anónima
        // -------------------------------------------------------------------
        await test('Z-04: Vinculación ADMIN de cuenta heredada preserva uid y personaId históricos; alta anónima devuelve 501', async () => {
          // Antes de vincular, fb-auth-uid-legacy-999 no puede acceder
          const rBeforeLink = await fetch(`${apiBase}/api/auth/me`, {
            headers: { Authorization: `Bearer ${legacyFbToken}` },
          });
          assert.equal(rBeforeLink.status, 403);

          // ADMIN vincula cuenta heredada user-legacy-us-001 <-> fb-auth-uid-legacy-999
          const rLink = await fetch(`${apiBase}/api/admin/cuentas/vincular-firebase-auth`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              cuentaUid: 'user-legacy-us-001',
              firebaseUid: 'fb-auth-uid-legacy-999',
            }),
          });
          assert.equal(rLink.status, 200);
          const linkBody = await rLink.json();
          assert.equal(linkBody.cuentaUidPreservado, 'user-legacy-us-001');
          assert.equal(linkBody.personaIdPreservado, 'pers-us-legacy-001');

          // Rechazo explícito de envío legacy con contraseña sin Firebase ID Token
          const rLegacyPasswordOnly = await fetch(`${apiBase}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              identifier: 'us_legacy_01',
              password: 'ClaveRobustaLegacy#2026',
            }),
          });
          assert.equal(rLegacyPasswordOnly.status, 400);
          assert.equal((await rLegacyPasswordOnly.json()).code, 'CLIENT_ID_TOKEN_REQUIRED');

          // Login Zero-IAM con Firebase ID Token obtenido en navegador -> RS256 -> /auth_links -> cuenta heredada
          const rLogin = await fetch(`${apiBase}/api/auth/login`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${legacyFbToken}`,
            },
            body: JSON.stringify({
              firebaseIdToken: legacyFbToken,
            }),
          });
          assert.equal(rLogin.status, 200);
          const loginBody = await rLogin.json();
          assert.equal(loginBody.authMode, 'firebase-id-token');
          assert.equal(loginBody.cuenta.uid, 'user-legacy-us-001');
          assert.equal(loginBody.cuenta.personaId, 'pers-us-legacy-001');
          assert.equal(loginBody.proteccionDatos.aceptadoVigente, false);

          // Alta pública anónima debe bloquearse honestamente con 501 (no abrir /cuentas)
          const rInvite = await fetch(`${apiBase}/api/auth/invitaciones/completar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'abc.def', username: 'nuevo', password: 'PasswordRobusta#2026' }),
          });
          assert.equal(rInvite.status, 501);
          assert.equal((await rInvite.json()).code, 'ZERO_IAM_ADMIN_PROVISIONING_REQUIRED');
        });

        // -------------------------------------------------------------------
        // Z-05: Aviso v4, flujo alias, proyecciones mínimas, matrículas y OCR
        // -------------------------------------------------------------------
        await test('Z-05: Aviso v4 inmutable, flujo alias con revisión ADMIN, proyecciones mínimas, matrículas y control de unidad OCR', async () => {
          // Usuario heredado bloqueado con 451 hasta aceptar Aviso v4
          const rBlocked451 = await fetch(`${apiBase}/api/matriculas/comprobar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ matricula: '1234ABC' }),
          });
          assert.equal(rBlocked451.status, 451);

          // Aceptar Aviso v4
          const rAccept = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              aceptado: true,
              version: PROTECCION_DATOS_AVISO_VERSION,
              textoId: PROTECCION_DATOS_TEXTO_ID,
            }),
          });
          assert.equal(rAccept.status, 201);
          assert.equal(
            mockFs.docs.get('aceptaciones_proteccion_datos/user-legacy-us-001')?.textoSha256,
            'd8e02236cd0a4c1fc1ddfb7f8ffaccc412976bd618a40a093c5143f8c4859ab6',
            'El textoSha256 guardado debe coincidir exactamente con el hash fijado en firestore.rules'
          );

          // ADMIN sincroniza proyecciones Zero-IAM (/directorio_operativo, /matriculas_indice_verificacion, /ausencias_us_cupos)
          const rSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          assert.equal(rSync.status, 200);
          const syncBody = await rSync.json();
          assert.equal(syncBody.directorioCount, 3);
          assert.equal(syncBody.matriculasCount, 1);
          assert.equal(syncBody.ausenciasCuposCount, 1);

          // Verificar que /directorio_operativo NO contiene teléfonos ni emails ni nombres confidenciales
          const dirDoc = mockFs.docs.get('directorio_operativo/pers-us-legacy-001');
          assert.ok(dirDoc);
          assert.equal(dirDoc.telefono, undefined);
          assert.equal(dirDoc.email, undefined);

          // Directorio operativo U.S.: solo compañeros U.S., sin teléfonos ni U.G.
          const rDir = await fetch(`${apiBase}/api/personas/directorio-operativo`, {
            headers: { Authorization: `Bearer ${legacyFbToken}` },
          });
          assert.equal(rDir.status, 200);
          const dirBody = await rDir.json();
          assert.ok(dirBody.personas.every((p: any) => p.tipoServicio === 'US'));
          assert.ok(dirBody.personas.every((p: any) => !p.telefono));

          // Resumen ausencias U.S.: cupo de tercero sin motivo ni nombre real
          const rAus = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
            headers: { Authorization: `Bearer ${legacyFbToken}` },
          });
          assert.equal(rAus.status, 200);
          const ausBody = await rAus.json();
          assert.equal(ausBody.solicitudes.length, 1);
          assert.equal(ausBody.solicitudes[0].motivo, undefined);
          assert.ok(!JSON.stringify(ausBody).includes('Motivo confidencial personal'));

          // Matrículas: U.S. comprueba { registrado: true/false } por índice hash; U.G. bloqueado 403
          const rMatOk = await fetch(`${apiBase}/api/matriculas/comprobar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ matriculaNormalizada: '1234ABC' }),
          });
          assert.equal(rMatOk.status, 200);
          const matOkBody = await rMatOk.json();
          assert.deepEqual(Object.keys(matOkBody), ['registrado']);
          assert.equal(matOkBody.registrado, true);

          const rMatNo = await fetch(`${apiBase}/api/matriculas/comprobar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ matriculaNormalizada: '9999ZZZ' }),
          });
          assert.equal(rMatNo.status, 200);
          assert.equal((await rMatNo.json()).registrado, false);

          const rMatUg = await fetch(`${apiBase}/api/matriculas/comprobar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ugToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ matriculaNormalizada: '1234ABC' }),
          });
          assert.equal(rMatUg.status, 403);

          const rOcrUg = await fetch(`${apiBase}/api/matriculas/ocr-frame`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ugToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ imageBase64: 'data:image/jpeg;base64,/9j/4AAQ' }),
          });
          assert.equal(rOcrUg.status, 403);

          // Flujo de alias: propuesta en PENDIENTE_REVISION -> aprobación solo por ADMIN
          const rProp = await fetch(`${apiBase}/api/perfil/alias/propuesta`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ alias: 'CondorUS' }),
          });
          assert.equal(rProp.status, 202);
          const propBody = await rProp.json();
          assert.equal(propBody.estado, 'PENDIENTE_REVISION');
          const propId = propBody.propuestaPendiente.id;

          // Usuario ordinario no puede auto-aprobar
          const rUserApprove = await fetch(`${apiBase}/api/admin/alias/propuestas/${propId}/aprobar`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${legacyFbToken}` },
          });
          assert.equal(rUserApprove.status, 403);

          // ADMIN aprueba la propuesta -> actualiza cuenta, persona y directorio_operativo
          const rAdminApprove = await fetch(`${apiBase}/api/admin/alias/propuestas/${propId}/aprobar`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${admin2Token}` },
          });
          assert.equal(rAdminApprove.status, 200);
          assert.equal(mockFs.docs.get('cuentas/user-legacy-us-001')?.alias, 'CondorUS');
          assert.equal(mockFs.docs.get('directorio_operativo/pers-us-legacy-001')?.alias, 'CondorUS');
        });

        // -------------------------------------------------------------------
        // Z-06: Sellado HMAC-SHA256, verificación autenticada y rate-limit distribuido
        // -------------------------------------------------------------------
        await test('Z-06: Sellado HMAC-SHA256, GET verificación exige Bearer en Zero-IAM y aplica rate-limit distribuido (429)', async () => {
          const rSeal = await fetch(`${apiBase}/api/documentos/sellar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              documento: {
                id: 'DOC-Z06-001',
                solicitudId: 'SOL-Z06-001',
                tipoCambio: 'PERMUTA',
                fechaEmision: '2026-11-28T10:00:00.000Z',
                personaA: { id: 'pers-us-legacy-001', nombre: 'CondorUS' },
                personaB: { id: 'pers-us-2', nombre: 'LinceUS' },
              },
            }),
          });
          assert.equal(rSeal.status, 201);
          const sealed = (await rSeal.json()).documento;
          assert.ok(sealed.codigoVerificacion);
          assert.ok(sealed.selloHmac);

          // En Zero-IAM, GET /api/documentos/verificar/:codigo bloquea anónimos (401)
          const rAnon = await fetch(`${apiBase}/api/documentos/verificar/${sealed.codigoVerificacion}`);
          assert.equal(rAnon.status, 401);

          // 2 consultas autenticadas permitidas (max=2) y la 3ª bloqueada con 429 usando /cuentas/{uid}/rate_limits
          const r1 = await fetch(`${apiBase}/api/documentos/verificar/${sealed.codigoVerificacion}`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          assert.equal(r1.status, 200);
          assert.equal((await r1.json()).valido, true);

          const r2 = await fetch(`${apiBase}/api/documentos/verificar/${sealed.codigoVerificacion}`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          assert.equal(r2.status, 200);

          const r3 = await fetch(`${apiBase}/api/documentos/verificar/${sealed.codigoVerificacion}`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          assert.equal(r3.status, 429);

          // POST /api/documentos/verificar detecta manipulación
          const rTamperedDoc = await fetch(`${apiBase}/api/documentos/verificar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              documento: { ...sealed, tipoCambio: 'ALTERADO' },
            }),
          });
          assert.equal(rTamperedDoc.status, 200);
          assert.equal((await rTamperedDoc.json()).valido, false);
        });

        // -------------------------------------------------------------------
        // Z-07: Respaldos y restauración ADMIN en Zero-IAM (0 DELETE físicos, aislamiento U.G./U.S.)
        // -------------------------------------------------------------------
        await test('Z-07: Restauración ADMIN en Zero-IAM crea respaldo de emergencia, archiva lógicamente (0 DELETE físicos) y aísla U.G.', async () => {
          const restorePayload = {
            cuadrantes: [
              {
                id: 'cuad-us-restaurado',
                nombre: 'Cuadrante US Restaurado',
                tipoServicio: 'US',
                grupo: 'US_SEGURIDAD',
                estado: 'PUBLICADO',
              },
            ],
            serviciosPorCuadrante: {
              'cuad-us-restaurado': [{ id: 'srv-1', fecha: '2026-12-01', turno: 'M' }],
            },
            personas: [
              {
                id: 'pers-us-legacy-001',
                nombre: 'Nombre Real Confidencial 1',
                alias: 'CondorUS',
                empleo: 'ROL 2',
                grupo: 'US_SEGURIDAD',
                tipoServicio: 'US',
                activo: true,
              },
            ],
            ausenciasIncidencias: [],
            patrullas: [],
            solicitudesCambio: [],
            compensacionesImaginarias: [],
          };
          const checksum = computeBackupPayloadSha256(restorePayload);
          mockFs.docs.set('respaldos_sistema/bkp-us-zeroiam-001', {
            id: 'bkp-us-zeroiam-001',
            tipoServicio: 'US',
            tipo: 'MANUAL',
            almacenamiento: 'INLINE',
            checksumSha256: checksum,
            datos: restorePayload,
            fechaCreacion: nowIso,
          });

          const rRestore = await fetch(`${apiBase}/api/admin/respaldos/restaurar`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ backupId: 'bkp-us-zeroiam-001', tipoServicio: 'US' }),
          });
          assert.equal(rRestore.status, 200);
          const resBody = await rRestore.json();
          assert.equal(resBody.success, true);
          assert.ok(resBody.backupEmergenciaId);
          assert.equal(resBody.cuadrantesRestaurados, 1);

          // 0 DELETE físicos ejecutados (respeto absoluto a allow delete: if false)
          assert.equal(mockFs.deleteCalls.length, 0, 'Zero-IAM NO debe ejecutar DELETE físicos');

          // Cuadrante sobrante U.S. archivado lógicamente (eliminadoLogico: true, estado: 'ARCHIVADO')
          assert.equal(mockFs.docs.get('cuadrantes/cuad-us-vigente')?.eliminadoLogico, true);
          assert.equal(mockFs.docs.get('cuadrantes/cuad-us-vigente')?.estado, 'ARCHIVADO');

          // Cuadrante U.G. completamente intacto
          assert.equal(mockFs.docs.get('cuadrantes/cuad-ug-intocable')?.estado, 'PUBLICADO');
          assert.equal(mockFs.docs.get('cuadrantes/cuad-ug-intocable')?.eliminadoLogico, undefined);
        });

        // -------------------------------------------------------------------
        // Z-08: Web Push VAPID (0 €), cifrado AES-256-GCM, anti-SSRF y controles I-03
        // -------------------------------------------------------------------
        await test('Z-08: Web Push VAPID (0 €) cifra suscripciones AES-256-GCM, bloquea SSRF y preserva todos los controles I-03', async () => {
          const rVapidKey = await fetch(`${apiBase}/api/push/vapid-public-key`, {
            headers: { Authorization: `Bearer ${legacyFbToken}` },
          });
          assert.equal(rVapidKey.status, 200);
          const vkBody = await rVapidKey.json();
          assert.equal(vkBody.configured, true);
          assert.equal(vkBody.publicKey, vapidKeys.publicKey);

          // Anti-SSRF: rechazar endpoint HTTP o localhost
          const rSsrf = await fetch(`${apiBase}/api/push/subscribe`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${us2Token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              subscription: {
                endpoint: 'http://127.0.0.1:8080/internal-ssrf',
                keys: { p256dh: 'AAAAAAAAAAAAAAAAAAAAAA', auth: 'BBBBBBBBBBBBBBBB' },
              },
            }),
          });
          assert.equal(rSsrf.status, 400);

          // Suscripción válida HTTPS de user-us-2
          const secretEndpoint = 'https://fcm.googleapis.com/fcm/send/example-vapid-sub-us2-001';
          const secretP256dh = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
          const secretAuth = 'tBHItJI5svbpez7KI4CCXg';
          const rSub = await fetch(`${apiBase}/api/push/subscribe`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${us2Token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              subscription: {
                endpoint: secretEndpoint,
                keys: { p256dh: secretP256dh, auth: secretAuth },
              },
            }),
          });
          const rSubBody = await rSub.json();
          assert.equal(rSub.status, 201, `rSub fallo: ${JSON.stringify(rSubBody)}`);

          // Verificar que /push_buzones/user-us-2 almacena la suscripción CIFRADA (nunca en claro)
          const mailboxDoc = mockFs.docs.get('push_buzones/user-us-2');
          assert.ok(mailboxDoc);
          const rawMailboxJson = JSON.stringify(mailboxDoc);
          assert.ok(!rawMailboxJson.includes(secretEndpoint), 'El endpoint push NO debe quedar en claro en Firestore');
          assert.ok(!rawMailboxJson.includes(secretP256dh), 'p256dh NO debe quedar en claro en Firestore');
          assert.ok(!rawMailboxJson.includes(secretAuth), 'auth NO debe quedar en claro en Firestore');

          // Usuario U.S. envía notificación a su compañero U.S. (permitido -> entregado vía Web Push VAPID)
          const rSendOk = await fetch(`${apiBase}/api/push/send`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              destinatarioPersonaId: 'pers-us-2',
              payload: {
                titulo: 'Cambio de servicio U.S.',
                mensaje: 'Tienes una nueva propuesta operativa.',
                linkTab: 'solicitudes',
                tipo: 'NUEVA_SOLICITUD_CAMBIO',
              },
            }),
          });
          assert.equal(rSendOk.status, 200);
          const sendOkBody = await rSendOk.json();
          assert.equal(sendOkBody.mode, 'web-push-vapid');
          assert.equal(sendOkBody.sentCount, 1);
          assert.equal(capturedWebPushes.length, 1);
          assert.equal(capturedWebPushes[0].endpoint, secretEndpoint);

          // I-03: Usuario ordinario bloqueado al intentar inyectar tokens/subscriptions (403)
          const rInject = await fetch(`${apiBase}/api/push/send`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              subscriptions: [{ endpoint: secretEndpoint, keys: { p256dh: secretP256dh, auth: secretAuth } }],
              payload: { titulo: 'Spoof', mensaje: 'Spoof' },
            }),
          });
          assert.equal(rInject.status, 403);

          // I-03: Usuario ordinario U.S. bloqueado al enviar a U.G. con respuesta homogénea 403
          mockFs.docs.set('push_buzones/user-ug-1', {
            uid: 'user-ug-1',
            personaId: 'pers-ug-1',
            rol: 'USUARIO',
            tipoServicio: 'GUARDIA',
            activo: true,
            subscriptionsMap: {},
          });
          const rCrossUnit = await fetch(`${apiBase}/api/push/send`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${legacyFbToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              destinatarioUid: 'user-ug-1',
              payload: { titulo: 'Aviso', mensaje: 'Cross unit' },
            }),
          });
          assert.equal(rCrossUnit.status, 403);
          assert.equal((await rCrossUnit.json()).code, 'PUSH_TARGET_UNAVAILABLE_OR_FORBIDDEN');

          // Retirada de chat: bloqueado 410
          const rChat = await fetch(`${apiBase}/api/push/send`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              esParaTodos: true,
              payload: { titulo: 'Chat', mensaje: 'Hola', linkTab: 'chat', tipo: 'MENSAJE_CHAT' },
            }),
          });
          assert.equal(rChat.status, 410);
        });
      } finally {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  );

  await test(
    'Z-09 Producción Vercel con ÚNICAMENTE las 4 variables confirmadas (sin FIREBASE_WEB_API_KEY ni IAM) + CORS producción + U.G. y U.S. end-to-end',
    async () => {
      const appletCfg = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8')
      );
      const vercelCfg = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8')
      );
      assert.equal(
        vercelCfg.functions?.['api/**/*.ts']?.includeFiles,
        'firebase-applet-config.json',
        'vercel.json debe incluir firebase-applet-config.json en api/**/*.ts'
      );
      assert.equal(FIREBASE_WEB_CLIENT_FALLBACK_CONFIG.apiKey, appletCfg.apiKey);
      assert.equal(FIREBASE_WEB_CLIENT_FALLBACK_CONFIG.projectId, appletCfg.projectId);
      assert.equal(
        FIREBASE_WEB_CLIENT_FALLBACK_CONFIG.firestoreDatabaseId,
        appletCfg.firestoreDatabaseId
      );

      await withEnv(
        {
          NODE_ENV: 'production',
          VERCEL: '1',
          VERCEL_ENV: 'production',
          AUTH_SESSION_SECRET: 'prod-vercel-auth-secret-72419-only-4-vars-valid-len-64',
          CSV_HMAC_SECRET: 'prod-vercel-csv-secret-72419-only-4-vars-valid-len-64',
          FIRESTORE_DATABASE_ID: appletCfg.firestoreDatabaseId,
          CORS_ALLOWED_ORIGINS: 'https://copia-ug-y-us.vercel.app',
          FIREBASE_WEB_API_KEY: undefined,
          VITE_FIREBASE_API_KEY: undefined,
          FIREBASE_PROJECT_ID: undefined,
          VITE_FIREBASE_PROJECT_ID: undefined,
          GOOGLE_CLOUD_PROJECT: undefined,
          GCLOUD_PROJECT: undefined,
          FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          FIRESTORE_EMULATOR_HOST: undefined,
        },
        async () => {
          assert.equal(getConfiguredFirebaseWebApiKey(), appletCfg.apiKey);
          assert.equal(getConfiguredFirebaseProjectId(), appletCfg.projectId);
          assert.equal(readConfiguredFirestoreDatabaseId(), appletCfg.firestoreDatabaseId);
          assert.equal(resolveFirebaseWebClientConfig().apiKey, appletCfg.apiKey);

          // Preparar usuario U.G. Rol 1 (pendiente de Aviso v4) y U.G. Rol 2 (con Aviso v4)
          mockFs.docs.set('cuentas/user-ug-rol1', {
            id: 'user-ug-rol1',
            uid: 'user-ug-rol1',
            username: 'ugrol1',
            email: 'ugrol1@grupo.local',
            nombre: 'Responsable U.G. Rol 1',
            alias: 'AguilaUG',
            rol: 'USUARIO',
            tipoServicio: 'GUARDIA',
            personaId: 'pers-ug-rol1',
            activo: true,
          });
          mockFs.docs.set('personas/pers-ug-rol1', {
            id: 'pers-ug-rol1',
            nombre: 'Responsable U.G. Rol 1',
            alias: 'AguilaUG',
            empleo: 'ROL 1',
            grupo: 'U.G.',
            tipoServicio: 'GUARDIA',
            activo: true,
            telefono: '600999888',
          });
          mockFs.docs.set('directorio_operativo/pers-ug-rol1', {
            id: 'pers-ug-rol1',
            alias: 'AguilaUG',
            aliasVisible: 'AguilaUG',
            nombre: 'AguilaUG',
            empleo: 'ROL 1',
            grupo: 'U.G.',
            tipoServicio: 'GUARDIA',
            activo: true,
          });
          mockFs.docs.set('cuentas/user-ug-rol2', {
            id: 'user-ug-rol2',
            uid: 'user-ug-rol2',
            username: 'ugrol2',
            email: 'ugrol2@grupo.local',
            nombre: 'Componente U.G. Rol 2',
            alias: 'HalconUG',
            rol: 'USUARIO',
            tipoServicio: 'GUARDIA',
            personaId: 'pers-ug-rol2',
            activo: true,
          });
          mockFs.docs.set('directorio_operativo/pers-ug-rol2', {
            id: 'pers-ug-rol2',
            alias: 'HalconUG',
            aliasVisible: 'HalconUG',
            nombre: 'HalconUG',
            empleo: 'ROL 2',
            grupo: 'U.G.',
            tipoServicio: 'GUARDIA',
            activo: true,
          });
          mockFs.docs.set('aceptaciones_proteccion_datos/user-ug-rol2', {
            uid: 'user-ug-rol2',
            version: PROTECCION_DATOS_AVISO_VERSION,
            textoId: PROTECCION_DATOS_TEXTO_ID,
            estado: 'ACEPTADO',
            fechaHoraAceptacion: new Date().toISOString(),
          });

          const ugRol1Token = signTestFirebaseIdToken({ sub: 'user-ug-rol1', email: 'ugrol1@grupo.local' });
          const ugRol2Token = signTestFirebaseIdToken({ sub: 'user-ug-rol2', email: 'ugrol2@grupo.local' });
          const usUserToken = signTestFirebaseIdToken({ sub: 'fb-auth-uid-legacy-999', email: 'us_legacy_01@grupo.local' });
          const adminToken = signTestFirebaseIdToken({ sub: 'admin-us-1', email: 'admin_us@grupo.local' });
          const z09VerifyOpts = {
            projectId: TEST_PROJECT_ID,
            publicKeysOverride: { [TEST_KID]: rsaPublicPem },
          };

          const store = createZeroIamServerStore({
            projectId: TEST_PROJECT_ID,
            databaseId: TEST_DB_ID,
            emulatorHost: new URL(mockFs.baseUrl).host,
            idTokenVerifyOptions: z09VerifyOpts,
          });
          const { app } = await createServerApp({
            store,
            enableFrontendMiddleware: false,
            disableRateLimit: false,
            zeroIamVerifyOptions: z09VerifyOpts,
          });
          const srv = http.createServer(app);
          await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
          const apiBase = `http://127.0.0.1:${(srv.address() as any).port}`;

          try {
            // 1. CORS producción: origen oficial permitido (200), origen no autorizado bloqueado (403)
            const rCorsOk = await fetch(`${apiBase}/api/health`, {
              headers: { Origin: 'https://copia-ug-y-us.vercel.app' },
            });
            assert.equal(rCorsOk.status, 200);
            assert.equal(
              rCorsOk.headers.get('access-control-allow-origin'),
              'https://copia-ug-y-us.vercel.app'
            );

            const rCorsDenied = await fetch(`${apiBase}/api/health`, {
              headers: { Origin: 'https://atacante.example.com' },
            });
            assert.equal(rCorsDenied.status, 403);

            // 2. Onboarding U.G. Rol 1 (antes de aceptar Aviso v4): /api/auth/me, /api/perfil y /api/perfil/alias/decision funcionan
            const rMePreDp = await fetch(`${apiBase}/api/auth/me`, {
              headers: { Authorization: `Bearer ${ugRol1Token}` },
            });
            assert.equal(rMePreDp.status, 200);
            const mePreBody = await rMePreDp.json();
            assert.equal(mePreBody.proteccionDatos.aceptadoVigente, false);

            const rPerfilPreDp = await fetch(`${apiBase}/api/perfil`, {
              headers: { Authorization: `Bearer ${ugRol1Token}` },
            });
            assert.equal(rPerfilPreDp.status, 200);

            const rAliasDecisionPreDp = await fetch(`${apiBase}/api/perfil/alias/decision`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${ugRol1Token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ decision: 'MANTENER', origen: 'CONSENTIMIENTO_ACCESO' }),
            });
            assert.equal(rAliasDecisionPreDp.status, 201);

            const rAcceptDpUg = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${ugRol1Token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                aceptado: true,
                version: PROTECCION_DATOS_AVISO_VERSION,
                textoId: PROTECCION_DATOS_TEXTO_ID,
              }),
            });
            assert.equal(rAcceptDpUg.status, 201);

            // 3. Aislamiento estricto U.G. vs U.S. en directorio operativo, ausencias U.S. y matrículas
            const rDirUg = await fetch(`${apiBase}/api/personas/directorio-operativo`, {
              headers: { Authorization: `Bearer ${ugRol2Token}` },
            });
            assert.equal(rDirUg.status, 200);
            const dirUgBody = await rDirUg.json();
            assert.ok(dirUgBody.personas.length >= 2);
            assert.ok(dirUgBody.personas.every((p: any) => p.tipoServicio === 'GUARDIA'));
            assert.ok(dirUgBody.personas.every((p: any) => !p.telefono));

            // U.G. bloqueado en endpoints exclusivos U.S. (matrículas y resumen ausencias U.S.)
            const rUgMat = await fetch(`${apiBase}/api/matriculas/comprobar`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${ugRol2Token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ matriculaNormalizada: '1234BCD' }),
            });
            assert.equal(rUgMat.status, 403);

            const rUgAusUs = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
              headers: { Authorization: `Bearer ${ugRol2Token}` },
            });
            assert.equal(rUgAusUs.status, 403);

            // U.S. accede a su directorio, resumen operativo y matrículas (sin ver U.G.)
            const rDirUs = await fetch(`${apiBase}/api/personas/directorio-operativo`, {
              headers: { Authorization: `Bearer ${usUserToken}` },
            });
            assert.equal(rDirUs.status, 200);
            const dirUsBody = await rDirUs.json();
            assert.ok(dirUsBody.personas.every((p: any) => p.tipoServicio === 'US'));

            // 4. Usuarios ordinarios U.G. y U.S. bloqueados 403 en rutas ADMIN críticas
            for (const [label, tok] of [
              ['UG-Rol1', ugRol1Token],
              ['UG-Rol2', ugRol2Token],
              ['US-User', usUserToken],
            ] as const) {
              const rAdminSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${tok}` },
              });
              assert.equal(rAdminSync.status, 403, `${label} debe recibir 403 en /api/admin/indices/sincronizar`);

              const rAdminRestore = await fetch(`${apiBase}/api/admin/respaldos/restaurar`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${tok}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ backupId: 'bkp-any' }),
              });
              assert.equal(rAdminRestore.status, 403, `${label} debe recibir 403 en restaurar`);

              const rAdminLink = await fetch(`${apiBase}/api/admin/cuentas/vincular-firebase-auth`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${tok}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ firebaseUid: 'fb-x', cuentaUid: 'user-ug-rol2' }),
              });
              assert.equal(rAdminLink.status, 403, `${label} debe recibir 403 en vincular-firebase-auth`);
            }

            // 5. Esquema exacto de rate_limits (`bucketKey`) al verificar CSV y sesiones_revocadas (`tokenHash`) al hacer logout
            const rVerifCsv = await fetch(`${apiBase}/api/documentos/verificar/CSV-INEXISTENTE-72419`, {
              headers: { Authorization: `Bearer ${ugRol2Token}` },
            });
            assert.equal(rVerifCsv.status, 404);
            const rlEntries = Array.from(mockFs.docs.entries()).filter(([k]) =>
              k.startsWith('cuentas/user-ug-rol2/rate_limits/')
            );
            assert.ok(rlEntries.length >= 1, 'Debe persistirse rate_limit en /cuentas/user-ug-rol2/rate_limits');
            const [rlPath, rlDoc] = rlEntries[0];
            const rlDocId = rlPath.split('/').pop();
            assert.equal(rlDoc.bucketKey, rlDocId, 'rate_limits debe incluir bucketKey igual al docId');

            const rLogoutUg = await fetch(`${apiBase}/api/auth/logout`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${ugRol1Token}` },
            });
            assert.equal(rLogoutUg.status, 200);
            const revEntries = Array.from(mockFs.docs.entries()).filter(([k]) =>
              k.startsWith('cuentas/user-ug-rol1/sesiones_revocadas/')
            );
            assert.ok(revEntries.length >= 1, 'Logout debe persistir revocación en sesiones_revocadas');
            const [revPath, revDoc] = revEntries[0];
            const revDocId = revPath.split('/').pop();
            assert.equal(revDoc.tokenHash, revDocId, 'sesiones_revocadas debe incluir tokenHash igual al docId');

            // 6. Restauración administrativa U.G. en Zero-IAM (patrullas + incidencias + cuadrantes sin tocar U.S.)
            const ugBackupDatos = {
              tipoServicio: 'GUARDIA',
              cuadrantes: [{ id: 'cuad-ug-2026-12', nombre: 'Diciembre U.G.', tipoServicio: 'GUARDIA', grupo: 'U.G.' }],
              serviciosPorCuadrante: {
                'cuad-ug-2026-12': [{ id: 'srv-ug-dec-01', fecha: '2026-12-01', rol1_1: 'pers-ug-rol1' }],
              },
              personas: [mockFs.docs.get('personas/pers-ug-rol1')],
              patrullas: [{ id: 'pat-ug-dec-01', numeroSecuencial: 1, fecha: '2026-12-01', personaId: 'pers-ug-rol1' }],
              ausenciasIncidencias: [
                {
                  id: 'inc-ug-dec-01',
                  titularPersonaId: 'pers-ug-rol1',
                  tipoAusencia: 'AUSENCIA_SOBREVENIDA',
                  estado: 'COMUNICADA_PENDIENTE_COBERTURA',
                },
              ],
              solicitudesCambio: [],
            };
            mockFs.docs.set('respaldos_sistema/bkp-ug-72419', {
              id: 'bkp-ug-72419',
              tipoServicio: 'GUARDIA',
              tipo: 'MANUAL',
              almacenamiento: 'INLINE',
              checksumSha256: computeBackupPayloadSha256(ugBackupDatos),
              datos: ugBackupDatos,
            });
            const rRestoreUg = await fetch(`${apiBase}/api/admin/respaldos/restaurar`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${adminToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ backupId: 'bkp-ug-72419' }),
            });
            assert.equal(rRestoreUg.status, 200);
            const restoreUgBody = await rRestoreUg.json();
            assert.equal(restoreUgBody.success, true);
            assert.equal(restoreUgBody.tipoServicio, 'GUARDIA');
            assert.equal(restoreUgBody.patrullasRestauradas, 1);
            assert.equal(restoreUgBody.ausenciasIncidenciasRestauradas, 1);
            assert.ok(mockFs.docs.has('patrullas/pat-ug-dec-01'));
            assert.ok(mockFs.docs.has('incidencias_ausencia/inc-ug-dec-01'));
          } finally {
            srv.closeAllConnections?.();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
          }
        }
      );
    }
  );

  await test(
    'Z-10: POST /api/proteccion-datos/aceptar resiliente ante fallo de listado historial, idempotencia 409 y diagnóstico seguro',
    async () => {
      await withEnv(
        {
          NODE_ENV: 'production',
          FIREBASE_PROJECT_ID: TEST_PROJECT_ID,
          FIRESTORE_DATABASE_ID: TEST_DB_ID,
          AUTH_SESSION_SECRET: 'z10-session-secret-64-chars-0123456789abcdef0123456789abcdef0123',
          CSV_HMAC_SECRET: 'z10-csv-secret-64-chars-0123456789abcdef0123456789abcdef01234567',
          FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
        },
        async () => {
          const z10VerifyOpts = {
            projectId: TEST_PROJECT_ID,
            publicKeysOverride: { [TEST_KID]: rsaPublicPem },
          };
          mockFs.docs.set('cuentas/dp-resilient-1', {
            id: 'dp-resilient-1',
            uid: 'dp-resilient-1',
            email: 'dp_resilient@grupo.local',
            rol: 'ADMIN',
            tipoServicio: 'GUARDIA',
            activo: true,
            alias: 'ADMIN RESILIENTE',
          });
          mockFs.docs.set('auth_links/fb-dp-resilient-1', {
            firebaseUid: 'fb-dp-resilient-1',
            cuentaUid: 'dp-resilient-1',
          });
          mockFs.docs.delete('aceptaciones_proteccion_datos/dp-resilient-1');
          mockFs.docs.delete(
            `aceptaciones_proteccion_datos/dp-resilient-1/historial/${PROTECCION_DATOS_AVISO_VERSION}`
          );

          let blockHistorialList = true;
          let failCreateRootWith403 = false;
          let simulateConcurrent409OnRootCreate = false;

          const customFetch: typeof fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            const method = (init?.method || 'GET').toUpperCase();

            // 1. Simular 403 en listado/query de subcolección historial
            if (
              blockHistorialList &&
              ((method === 'GET' && url.includes('/aceptaciones_proteccion_datos/dp-resilient-1/historial?')) ||
                (method === 'POST' && url.includes('/aceptaciones_proteccion_datos/dp-resilient-1:runQuery')))
            ) {
              return new Response(
                JSON.stringify({
                  error: { code: 403, status: 'PERMISSION_DENIED', message: 'Denied list historial' },
                }),
                { status: 403, headers: { 'Content-Type': 'application/json' } }
              );
            }

            // 2. Simular 403 real en escritura raíz o 409 concurrente
            if (method === 'POST' && url.endsWith('/documents:commit') && typeof init?.body === 'string') {
              const parsed = JSON.parse(init.body);
              const firstWrite = parsed?.writes?.[0];
              const targetName = String(firstWrite?.update?.name || '');
              const isRootCreate =
                targetName.endsWith('/aceptaciones_proteccion_datos/dp-resilient-1') &&
                firstWrite?.currentDocument?.exists === false;

              if (isRootCreate && failCreateRootWith403) {
                return new Response(
                  JSON.stringify({
                    error: {
                      code: 403,
                      status: 'PERMISSION_DENIED',
                      message: 'Missing or insufficient permissions for dp_resilient@grupo.local',
                    },
                  }),
                  { status: 403, headers: { 'Content-Type': 'application/json' } }
                );
              }

              if (isRootCreate && simulateConcurrent409OnRootCreate) {
                simulateConcurrent409OnRootCreate = false;
                // Simular que otra petición concurrente ya escribió la constancia vigente
                mockFs.docs.set('aceptaciones_proteccion_datos/dp-resilient-1', {
                  uid: 'dp-resilient-1',
                  version: PROTECCION_DATOS_AVISO_VERSION,
                  textoId: PROTECCION_DATOS_TEXTO_ID,
                  estado: 'ACEPTADO',
                  fechaHoraAceptacion: new Date().toISOString(),
                });
                return new Response(
                  JSON.stringify({
                    error: { code: 409, status: 'ALREADY_EXISTS', message: 'Document already exists' },
                  }),
                  { status: 409, headers: { 'Content-Type': 'application/json' } }
                );
              }
            }

            return fetch(input, init);
          };

          const store = createZeroIamServerStore({
            projectId: TEST_PROJECT_ID,
            databaseId: TEST_DB_ID,
            emulatorHost: new URL(mockFs.baseUrl).host,
            fetchImpl: customFetch,
            idTokenVerifyOptions: z10VerifyOpts,
          });
          const { app } = await createServerApp({
            store,
            enableFrontendMiddleware: false,
            zeroIamVerifyOptions: z10VerifyOpts,
          });
          const srv = http.createServer(app);
          await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
          const apiBase = `http://127.0.0.1:${(srv.address() as any).port}`;

          try {
            const token = signTestFirebaseIdToken({
              sub: 'fb-dp-resilient-1',
              email: 'dp_resilient@grupo.local',
            });

            // A. Fallo real 403 en create_root -> HTTP 500 con diagnóstico estructurado seguro (sin email/PII)
            failCreateRootWith403 = true;
            const rDenied = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                aceptado: true,
                version: PROTECCION_DATOS_AVISO_VERSION,
                textoId: PROTECCION_DATOS_TEXTO_ID,
              }),
            });
            assert.equal(rDenied.status, 500);
            const deniedBody = await rDenied.json();
            assert.equal(deniedBody.success, false);
            assert.equal(deniedBody.code, 'DP_ACCEPT_PERMISSION_DENIED');
            assert.equal(deniedBody.stage, 'create_root');
            assert.equal(deniedBody.firestoreCode, 'PERMISSION_DENIED');
            assert.equal(deniedBody.error, 'No se pudo registrar la constancia de aceptación.');
            assert.ok(!JSON.stringify(deniedBody).includes('dp_resilient@grupo.local'));

            // B. Carrera concurrente 409 en create_root + 403 en listDataProtectionHistory -> 201 OK resiliente
            failCreateRootWith403 = false;
            simulateConcurrent409OnRootCreate = true;
            blockHistorialList = true;
            const rOk = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                aceptado: true,
                version: PROTECCION_DATOS_AVISO_VERSION,
                textoId: PROTECCION_DATOS_TEXTO_ID,
              }),
            });
            assert.equal(rOk.status, 201);
            const okBody = await rOk.json();
            assert.equal(okBody.success, true);
            assert.equal(okBody.proteccionDatos?.aceptadoVigente, true);
            assert.equal(okBody.proteccionDatos?.historialAceptaciones?.length, 1);

            // C. GET /api/proteccion-datos/estado también resiliente cuando listDataProtectionHistory falla
            const rEstado = await fetch(`${apiBase}/api/proteccion-datos/estado`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            assert.equal(rEstado.status, 200);
            const estadoBody = await rEstado.json();
            assert.equal(estadoBody.success, true);
            assert.equal(estadoBody.aceptadoVigente, true);
            assert.equal(estadoBody.historialAceptaciones?.length, 1);
          } finally {
            srv.closeAllConnections?.();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
          }
        }
      );
    }
  );

  await mockFs.close();

  console.log('\n====================================================================');
  console.log(` RESULTADO SUITE ZERO-IAM: ${passed} PASS / ${failed} FAIL`);
  console.log('====================================================================\n');

  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error('Error fatal en suite Zero-IAM:', err);
  process.exit(1);
});

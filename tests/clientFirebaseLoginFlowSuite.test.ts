// Huella de reglas actualizada tras restringir la cola de sincronización U.S. a ADMIN.
/**
 * SUITE DE AUTENTICACIÓN CLIENTE FIREBASE AUTH + VERIFICACIÓN RS256 ZERO-IAM
 *
 * Verifica de extremo a extremo el flujo corregido sin contraseñas al servidor:
 *  L-01: Browser signInWithEmailAndPassword -> Firebase ID Token -> POST /api/auth/login
 *        (RS256) -> resolución de ADMIN 1 vía /auth_links -> Aviso v4 -> protección de rutas
 *        ADMIN / U.G. / U.S. (sin enviar jamás la contraseña al servidor propio).
 *  L-02: Rechazo estricto en servidor ante payload solo con contraseña (400), token inválido
 *        o manipulado (401 TOKEN_INVALID), token expirado (401 TOKEN_EXPIRED), token revocado
 *        (401 TOKEN_EXPIRED) y cuenta sin vínculo en /auth_links (403 ACCOUNT_NOT_LINKED con
 *        signOut automático en cliente).
 *  L-03: Mensajes diferenciados sin fuga de secretos para las 6 categorías obligatorias:
 *        proveedor deshabilitado, credenciales incorrectas, dominio no autorizado,
 *        configuración/API key, token inválido/expirado y cuenta sin vinculación.
 *  L-04: Normalización de identificadores históricos (ARQUERO -> arquero@grupo.local vs correo
 *        completo) sin duplicar cuentas ni modificar auth_links, e integridad SHA-256 de
 *        firestore.rules y src/constants/proteccionDatosAviso.ts.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../server';
import { createZeroIamServerStore } from './helpers/legacyZeroIamStore';
import { mapIdentityToolkitError } from '../server/firebaseAuthRestClient';
import { computeTotpCode, generateTotpSecret } from '../server/securityConfig';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
  decodeFirestoreValue,
} from '../server/firestoreRestClient';
import {
  loginViaServer,
  loginWithGoogleViaServer,
  changePasswordViaServer,
  mapFirebaseClientAuthError,
  resolveTechnicalAuthIdentifier,
  getAuthSessionToken,
  setAuthSessionToken,
} from '../src/services/authClientService';
import { validateStrongPassword } from '../src/utils/passwordPolicy';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';
import { BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO } from '../src/constants/featureFlags';

const TEST_PROJECT_ID = 'startup-sanctuary-sln7n';
const TEST_DB_ID = 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13';
const TEST_KID = 'client-login-flow-kid-2026';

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

function base64UrlEncode(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const { privateKey: rsaPrivateKey, publicKey: rsaPublicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const { privateKey: foreignPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const rsaPublicPem = rsaPublicKey.export({ type: 'spki', format: 'pem' }).toString();

function signTestFirebaseIdToken(params: {
  sub: string;
  email?: string;
  signInProvider?: string;
  iat?: number;
  exp?: number;
  auth_time?: number;
  aud?: string;
  iss?: string;
  privateKey?: crypto.KeyObject;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: TEST_KID, typ: 'JWT' };
  const payload = {
    iss: params.iss ?? `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    aud: params.aud ?? TEST_PROJECT_ID,
    auth_time: params.auth_time ?? nowSec - 10,
    user_id: params.sub,
    sub: params.sub,
    iat: params.iat ?? nowSec - 5,
    exp: params.exp ?? nowSec + 3600,
    email: params.email || `${params.sub}@grupo.local`,
    email_verified: true,
    firebase: { sign_in_provider: params.signInProvider || 'password' },
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(params.privateKey ?? rsaPrivateKey);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

async function startMockFirestoreRest() {
  const docs = new Map<string, Record<string, any>>();
  const requests: string[] = [];
  const docPrefix = `/v1/projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents`;

  const formatDoc = (relPath: string, data: Record<string, any>) => ({
    name: `projects/${TEST_PROJECT_ID}/databases/${TEST_DB_ID}/documents/${relPath}`,
    fields: encodeFirestoreFields(data),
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
      const expected = decodeFirestoreValue(filter.fieldFilter.value);
      const actual = fieldPath
        .split('.')
        .reduce((acc: any, part) => (acc ? acc[part] : undefined), data);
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
    requests.push(`${req.method} ${req.url}`);
    try {
      const authHeader = String(req.headers.authorization || '');
      if (!authHeader.startsWith('Bearer ')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 401, message: 'Missing Bearer token' } }));
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(urlObj.pathname);

      if (req.method === 'POST' && pathname === `${docPrefix}:beginTransaction`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ transaction: base64UrlEncode(`tx-${Date.now()}-${Math.random()}`) })
        );
        return;
      }

      if (req.method === 'POST' && pathname === `${docPrefix}:rollback`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      if (req.method === 'POST' && pathname === `${docPrefix}:commit`) {
        const body = await readJsonBody(req);
        const writes = Array.isArray(body.writes) ? body.writes : [];
        for (const w of writes) {
          if (w.delete) {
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
            const incoming = decodeFirestoreFields(w.update.fields || {});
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
        res.end(
          JSON.stringify({
            writeResults: writes.map(() => ({ updateTime: new Date().toISOString() })),
          })
        );
        return;
      }

      if (req.method === 'POST' && pathname.endsWith(':runQuery')) {
        const parentRel = pathname
          .slice(docPrefix.length)
          .replace(/:runQuery$/, '')
          .replace(/^\/+/, '');
        const body = await readJsonBody(req);
        const sq = body?.structuredQuery || {};
        const colId = sq.from?.[0]?.collectionId;
        const limit = typeof sq.limit === 'number' ? sq.limit : 1000;
        const prefix = parentRel ? `${parentRel}/${colId}/` : `${colId}/`;
        let matches: Array<{ relPath: string; data: Record<string, any> }> = [];
        for (const [k, v] of docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          if (k.slice(prefix.length).includes('/')) continue;
          if (evalFilter(v, sq.where)) {
            matches.push({ relPath: k, data: v });
          }
        }
        matches = matches.slice(0, limit);
        const payload = matches.length
          ? matches.map((m) => ({ document: formatDoc(m.relPath, m.data) }))
          : [{ readTime: '2026-11-28T00:00:00.000Z' }];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }

      if (!pathname.startsWith(`${docPrefix}/`)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'Not found' } }));
        return;
      }

      const relPath = pathname.slice(docPrefix.length + 1);
      const segs = relPath.split('/').filter(Boolean);

      if (req.method === 'GET' && segs.length % 2 === 1) {
        const prefix = `${relPath}/`;
        const documents: any[] = [];
        for (const [k, v] of docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          if (k.slice(prefix.length).includes('/')) continue;
          documents.push(formatDoc(k, v));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ documents }));
        return;
      }

      if (req.method === 'GET' && segs.length % 2 === 0) {
        const existing = docs.get(relPath);
        if (!existing) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 404, message: 'Document not found' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(relPath, existing)));
        return;
      }

      if (req.method === 'PATCH' && segs.length % 2 === 0) {
        const body = await readJsonBody(req);
        const decoded = decodeFirestoreFields(body?.fields || {});
        const maskPaths = urlObj.searchParams.getAll('updateMask.fieldPaths');
        const prev = docs.get(relPath) || {};
        const next = maskPaths.length > 0 ? { ...prev } : { ...decoded };
        if (maskPaths.length > 0) {
          for (const f of maskPaths) {
            if (f in decoded) next[f] = decoded[f];
          }
        }
        docs.set(relPath, next);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(relPath, next)));
        return;
      }

      if (req.method === 'POST' && segs.length % 2 === 1) {
        const body = await readJsonBody(req);
        const decoded = decodeFirestoreFields(body?.fields || {});
        const docId =
          urlObj.searchParams.get('documentId') ||
          `auto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const fullKey = `${relPath}/${docId}`;
        docs.set(fullKey, decoded);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(fullKey, decoded)));
        return;
      }

      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 405, message: 'Method not allowed' } }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Mock error' } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    docs,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function run() {
  console.log('\n====================================================================');
  console.log(' SUITE AUTENTICACIÓN CLIENTE FIREBASE AUTH + RS256 ZERO-IAM');
  console.log('====================================================================\n');

  const mockFs = await startMockFirestoreRest();

  // Sembrar cuentas heredadas exactas y sus vínculos /auth_links (sin modificar datos)
  mockFs.docs.set('cuentas/admin-1-uid', {
    id: 'admin-1-uid',
    uid: 'admin-1-uid',
    personaId: 'pers-admin-1',
    username: 'arquero',
    email: 'admin1.real@ejemplo.es',
    nombre: 'ADMIN 1',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: '2026-01-10T09:00:00.000Z',
  });
  mockFs.docs.set('auth_links/fb-admin-1-prod-uid', {
    cuentaUid: 'admin-1-uid',
    firebaseUid: 'fb-admin-1-prod-uid',
    rol: 'ADMIN',
    activo: true,
  });

  mockFs.docs.set('cuentas/legacy-ug-01', {
    id: 'legacy-ug-01',
    uid: 'legacy-ug-01',
    personaId: 'pers-ug-01',
    username: 'agente_ug_1',
    email: 'agente_ug_1@grupo.local',
    nombre: 'Agente U.G. 1',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: '2026-01-11T09:00:00.000Z',
  });
  mockFs.docs.set('auth_links/fb-ug-01-uid', {
    cuentaUid: 'legacy-ug-01',
    firebaseUid: 'fb-ug-01-uid',
    rol: 'USUARIO',
    activo: true,
  });

  mockFs.docs.set('cuentas/legacy-us-01', {
    id: 'legacy-us-01',
    uid: 'legacy-us-01',
    personaId: 'pers-us-01',
    username: 'agente_us_1',
    email: 'agente_us_1@grupo.local',
    nombre: 'Agente U.S. 1',
    rol: 'USUARIO',
    tipoServicio: 'US',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: '2026-01-12T09:00:00.000Z',
  });
  mockFs.docs.set('auth_links/fb-us-01-uid', {
    cuentaUid: 'legacy-us-01',
    firebaseUid: 'fb-us-01-uid',
    rol: 'USUARIO',
    activo: true,
  });

  mockFs.docs.set('personas/pers-us-01', {
    id: 'pers-us-01',
    nombre: 'Agente U.S. 1',
    tipoServicio: 'US',
    rol: 'ROL1',
    activo: true,
    matriculaVehiculo: '4321BCD',
  });
  mockFs.docs.set('matriculas_autorizadas/4321BCD', {
    matriculaNormalizada: '4321BCD',
    matriculaOriginal: '4321 BCD',
    activo: true,
  });

  const zeroIamVerifyOptions = {
    projectId: TEST_PROJECT_ID,
    publicKeysOverride: { [TEST_KID]: rsaPublicPem },
  };

  const zeroIamStore = createZeroIamServerStore({
    projectId: TEST_PROJECT_ID,
    databaseId: TEST_DB_ID,
    emulatorHost: new URL(mockFs.baseUrl).host,
    idTokenVerifyOptions: zeroIamVerifyOptions,
  });

  const { app } = await createServerApp({
    enableFrontendMiddleware: false,
    disableRateLimit: true,
    store: zeroIamStore,
    zeroIamVerifyOptions,
  });

  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiAddr = apiServer.address() as any;
  const apiBase = `http://127.0.0.1:${apiAddr.port}`;

  try {
    // ---------------------------------------------------------------------
    // L-01: Flujo completo cliente -> ID Token -> RS256 -> auth_links ADMIN 1 -> rutas
    // ---------------------------------------------------------------------
    await test('L-01: loginViaServer autentica en cliente sin enviar contraseña al servidor, resuelve ADMIN 1 vía auth_links, exige Aviso v4 y protege rutas ADMIN/U.G./U.S.', async () => {
      const capturedBodies: Array<Record<string, any>> = [];
      const capturedHeaders: Array<Record<string, string>> = [];
      const secretPassword = 'SuperSecretAdminPassword#2026!';
      let sdkCalledEmail = '';
      let sdkCalledPassword = '';

      const adminToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        email: 'admin1@grupo.local',
      });

      const loginResult = await loginViaServer({
        identifier: 'Admin1',
        password: secretPassword,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            sdkCalledEmail = technicalId;
            sdkCalledPassword = pwd;
            return { getIdToken: async () => adminToken };
          },
          signOut: async () => {},
          fetchImpl: (async (url: any, init?: any) => {
            capturedBodies.push(JSON.parse(String(init?.body || '{}')));
            capturedHeaders.push(Object.fromEntries(Object.entries(init?.headers || {})) as any);
            const target = String(url).startsWith('http') ? String(url) : `${apiBase}${url}`;
            return fetch(target, init);
          }) as typeof fetch,
        },
      });

      assert.equal(sdkCalledEmail, 'admin1@grupo.local');
      assert.equal(sdkCalledPassword, secretPassword);
      assert.equal(loginResult.success, true);
      assert.equal(loginResult.authMode, 'firebase-id-token');
      assert.equal(loginResult.cuenta?.uid, 'admin-1-uid');
      assert.equal(loginResult.cuenta?.rol, 'ADMIN');
      assert.equal(loginResult.proteccionDatos?.aceptadoVigente, false);
      assert.equal(getAuthSessionToken(), adminToken);

      // Comprobación crítica: la contraseña NUNCA se envió al servidor
      assert.equal(capturedBodies.length, 1);
      assert.equal('password' in capturedBodies[0], false);
      assert.equal(JSON.stringify(capturedBodies[0]).includes(secretPassword), false);
      assert.equal(JSON.stringify(capturedHeaders[0]).includes(secretPassword), false);
      assert.equal(capturedBodies[0].firebaseIdToken, adminToken);

      // Sin Aviso v4 aceptado, las rutas operativas/admin responden 451 (solo con interruptor activo)
      // REVERSIÓN TEMPORAL (orden expresa): sin bloqueo; la aceptación posterior se registra igualmente.
      const rSyncBeforeV4 = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO) {
        assert.equal(rSyncBeforeV4.status, 451);
      } else {
        assert.notEqual(rSyncBeforeV4.status, 451, 'Reversión temporal: no debe bloquear con 451');
      }

      // Aceptar Aviso v4 con ADMIN 1
      const rAcceptAdmin = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          aceptado: true,
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
        }),
      });
      assert.equal(rAcceptAdmin.status, 201);

      // Tras aceptar Aviso v4, ADMIN 1 accede a rutas ADMIN
      const rSyncAfterV4 = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(rSyncAfterV4.status, 200);

      // Login cliente para usuario U.G. y usuario U.S. -> comprobar aislamiento de rutas
      const ugToken = signTestFirebaseIdToken({
        sub: 'fb-ug-01-uid',
        email: 'agente_ug_1@grupo.local',
      });
      const usToken = signTestFirebaseIdToken({
        sub: 'fb-us-01-uid',
        email: 'agente_us_1@grupo.local',
      });

      const ugLogin = await loginViaServer({
        identifier: 'agente_ug_1',
        password: 'ClaveUgUsuario#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (email) => {
            assert.equal(email, 'agente_ug_1@grupo.local');
            return { getIdToken: async () => ugToken };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(ugLogin.success, true);
      assert.equal(ugLogin.cuenta?.uid, 'legacy-ug-01');
      assert.equal(ugLogin.cuenta?.tipoServicio, 'GUARDIA');

      const usLogin = await loginViaServer({
        identifier: 'agente_us_1@grupo.local',
        password: 'ClaveUsUsuario#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => usToken }),
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(usLogin.success, true);
      assert.equal(usLogin.cuenta?.uid, 'legacy-us-01');
      assert.equal(usLogin.cuenta?.tipoServicio, 'US');

      // Ambos aceptan Aviso v4
      for (const tok of [ugToken, usToken]) {
        const rAcc = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tok}`,
          },
          body: JSON.stringify({
            aceptado: true,
            version: PROTECCION_DATOS_AVISO_VERSION,
            textoId: PROTECCION_DATOS_TEXTO_ID,
          }),
        });
        assert.equal(rAcc.status, 201);
      }

      // U.G. bloqueado en ruta ADMIN (403) y en ruta exclusiva U.S. (403)
      const rUgAdmin = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ugToken}` },
      });
      assert.equal(rUgAdmin.status, 403);

      const rUgUsOnly = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
        headers: { Authorization: `Bearer ${ugToken}` },
      });
      assert.equal(rUgUsOnly.status, 403);

      // U.S. bloqueado en ruta ADMIN (403) pero permitido en su operativa U.S. (200)
      const rUsAdmin = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${usToken}` },
      });
      assert.equal(rUsAdmin.status, 403);

      const rUsAus = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
        headers: { Authorization: `Bearer ${usToken}` },
      });
      assert.equal(rUsAus.status, 200);

      // Endpoints de matrículas retirados -> HTTP 404
      const rUsMat = await fetch(`${apiBase}/api/matriculas/comprobar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${usToken}`,
        },
        body: JSON.stringify({ matriculaNormalizada: '4321BCD' }),
      });
      assert.equal(rUsMat.status, 404);
    });

    // ---------------------------------------------------------------------
    // L-02: Rechazo estricto en servidor (sin token, firma inválida, expirado, revocado, sin vínculo)
    // ---------------------------------------------------------------------
    await test('L-02: El servidor rechaza envío con contraseña sin token (400), token inválido/expirado/revocado (401) y cuenta sin vínculo (403 con signOut cliente)', async () => {
      // 1) Payload legacy solo con usuario+contraseña -> 400 CLIENT_ID_TOKEN_REQUIRED
      const rNoToken = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'arquero', password: 'NoDebeAceptarse#2026' }),
      });
      assert.equal(rNoToken.status, 400);
      assert.equal((await rNoToken.json()).code, 'CLIENT_ID_TOKEN_REQUIRED');

      // 2) Token firmado con clave ajena -> 401 TOKEN_INVALID
      const forgedToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        privateKey: foreignPrivateKey,
      });
      const rForged = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: forgedToken }),
      });
      assert.equal(rForged.status, 401);
      assert.equal((await rForged.json()).code, 'TOKEN_INVALID');

      // 3) Token con audiencia de otro proyecto -> 401 TOKEN_INVALID
      const wrongAudToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        aud: 'otro-proyecto-firebase',
      });
      const rWrongAud = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: wrongAudToken }),
      });
      assert.equal(rWrongAud.status, 401);
      assert.equal((await rWrongAud.json()).code, 'TOKEN_INVALID');

      // 4) Token expirado -> 401 TOKEN_EXPIRED
      const nowSec = Math.floor(Date.now() / 1000);
      const expiredToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        iat: nowSec - 7200,
        auth_time: nowSec - 7200,
        exp: nowSec - 60,
      });
      const rExpired = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: expiredToken }),
      });
      assert.equal(rExpired.status, 401);
      assert.equal((await rExpired.json()).code, 'TOKEN_EXPIRED');

      // 5) Token revocado vía /api/auth/logout -> 401 TOKEN_EXPIRED en login y en /api/auth/me
      const revocableToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        email: 'admin1.real@ejemplo.es',
        iat: nowSec - 2,
      });
      const rLogout = await fetch(`${apiBase}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${revocableToken}` },
      });
      assert.equal(rLogout.status, 200);

      const rLoginRevoked = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: revocableToken }),
      });
      assert.equal(rLoginRevoked.status, 401);
      assert.equal((await rLoginRevoked.json()).code, 'TOKEN_EXPIRED');

      const rMeRevoked = await fetch(`${apiBase}/api/auth/me`, {
        headers: { Authorization: `Bearer ${revocableToken}` },
      });
      assert.equal(rMeRevoked.status, 401);

      // 6) Usuario autenticado en Firebase Auth SIN vínculo en /cuentas ni /auth_links -> 403 ACCOUNT_NOT_LINKED + signOut automático
      const unlinkedToken = signTestFirebaseIdToken({
        sub: 'fb-unlinked-uid-999',
        email: 'externo@ejemplo.es',
      });
      let clientSignedOut = false;
      setAuthSessionToken('stale-token-before-unlinked');

      const unlinkedRes = await loginViaServer({
        identifier: 'externo@ejemplo.es',
        password: 'ClaveValidaNoVinculada#2026',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => unlinkedToken }),
          signOut: async () => {
            clientSignedOut = true;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(unlinkedRes.success, false);
      assert.equal(unlinkedRes.code, 'ACCOUNT_NOT_LINKED');
      assert.equal(clientSignedOut, true);
      assert.equal(getAuthSessionToken(), null);
    });

    // ---------------------------------------------------------------------
    // L-03: Mensajes diferenciados (6 categorías) sin exposición de secretos
    // ---------------------------------------------------------------------
    await test('L-03: Mensajes diferenciados sin fuga de secretos para las 6 categorías obligatorias', async () => {
      const scenarios: Array<{
        label: string;
        sdkErrorCode: string;
        expectedCode: string;
      }> = [
        {
          label: 'proveedor deshabilitado',
          sdkErrorCode: 'auth/operation-not-allowed',
          expectedCode: 'AUTH_PROVIDER_DISABLED',
        },
        {
          label: 'credenciales incorrectas',
          sdkErrorCode: 'auth/invalid-credential',
          expectedCode: 'INVALID_CREDENTIALS',
        },
        {
          label: 'dominio no autorizado',
          sdkErrorCode: 'auth/unauthorized-domain',
          expectedCode: 'UNAUTHORIZED_DOMAIN',
        },
        {
          label: 'error de configuración o API key',
          sdkErrorCode: 'auth/invalid-api-key',
          expectedCode: 'AUTH_CONFIG_ERROR',
        },
        {
          label: 'token expirado',
          sdkErrorCode: 'auth/id-token-expired',
          expectedCode: 'TOKEN_EXPIRED',
        },
      ];

      const seenMessages = new Set<string>();
      for (const sc of scenarios) {
        let serverFetchCalled = false;
        const res = await loginViaServer({
          identifier: 'Admin1',
          password: 'PasswordPrueba#2026',
          clientAuthAdapter: {
            signInWithEmailAndPassword: async () => {
              const err: any = new Error(`Firebase: Error (${sc.sdkErrorCode}) AIzaSecretFakeKey123`);
              err.code = sc.sdkErrorCode;
              throw err;
            },
            signOut: async () => {},
            fetchImpl: (async () => {
              serverFetchCalled = true;
              throw new Error('No debe llamarse al servidor si falla Firebase Client Auth');
            }) as typeof fetch,
          },
        });
        assert.equal(serverFetchCalled, false, `No debe llamarse al backend en ${sc.label}`);
        assert.equal(res.success, false);
        assert.equal(res.code, sc.expectedCode);
        assert.ok(res.error && res.error.length > 10);
        assert.equal(res.error!.includes('AIza'), false, 'No debe filtrar la API key');
        assert.equal(
          /correo|email|@grupo\.local|restablec/i.test(res.error!),
          false,
          `Los mensajes de error no deben mencionar correo, @grupo.local ni recuperación por email (${res.error})`
        );
        assert.equal(
          res.error!.includes('No se pudo completar la operación con Firebase Auth.'),
          false,
          'No debe devolver el mensaje genérico antiguo'
        );
        seenMessages.add(res.error!);
      }

      // Añadir token inválido y cuenta sin vinculación para comprobar 6+ categorías diferenciadas
      const invalidTokenMapped = mapFirebaseClientAuthError({ code: 'TOKEN_INVALID' });
      const unlinkedMapped = mapFirebaseClientAuthError({ code: 'ACCOUNT_NOT_LINKED' });
      assert.equal(invalidTokenMapped.code, 'TOKEN_INVALID');
      assert.equal(unlinkedMapped.code, 'ACCOUNT_NOT_LINKED');
      seenMessages.add(invalidTokenMapped.message);
      seenMessages.add(unlinkedMapped.message);
      assert.equal(seenMessages.size, 7, 'Cada categoría debe tener su mensaje diferenciado propio');

      // Verificar también diferenciación en mapIdentityToolkitError del servidor (sin mencionar correo)
      for (const [code, status, expected] of [
        ['OPERATION_NOT_ALLOWED', 400, 'AUTH_PROVIDER_DISABLED'],
        ['CONFIGURATION_NOT_FOUND', 400, 'AUTH_PROVIDER_DISABLED'],
        ['UNAUTHORIZED_DOMAIN', 403, 'UNAUTHORIZED_DOMAIN'],
        ['API_KEY_HTTP_REFERRER_BLOCKED', 403, 'AUTH_CONFIG_ERROR'],
        ['INVALID_LOGIN_CREDENTIALS', 400, 'INVALID_CREDENTIALS'],
        ['TOKEN_EXPIRED', 400, 'TOKEN_EXPIRED'],
        ['INVALID_ID_TOKEN', 400, 'TOKEN_INVALID'],
      ] as const) {
        const mapped = mapIdentityToolkitError(code, status);
        assert.equal(mapped.code, expected);
        assert.equal(/correo|email/i.test(mapped.message), false);
      }
    });

    // ---------------------------------------------------------------------
    // L-04: Eliminación total de recuperación por correo + identificador técnico oculto + integridad
    // ---------------------------------------------------------------------
    await test('L-04: LoginPage y authClientService eliminan por completo la recuperación por correo, ocultan el identificador técnico y preservan firestore.rules y Aviso v4', async () => {
      const loginPageSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/pages/LoginPage.tsx'),
        'utf8'
      );
      assert.equal(/restablecer/i.test(loginPageSrc), false, 'LoginPage no debe ofrecer restablecimiento por email');
      assert.equal(/sendPasswordResetEmail|requestPasswordResetViaClient/i.test(loginPageSrc), false);
      assert.equal(/type="email"|autoComplete="email"/i.test(loginPageSrc), false);
      assert.equal(/correo electr[oó]nico|@grupo\.local/i.test(loginPageSrc), false);

      const authClientSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/authClientService.ts'),
        'utf8'
      );
      assert.equal(/sendPasswordResetEmail|requestPasswordResetViaClient/.test(authClientSrc), false);

      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      assert.ok(
        appSrc.includes('requiresInitialCredentialChange(currentCuenta)') &&
          appSrc.includes('forcedInitialAccount'),
        'App.tsx debe aplicar la política de acceso inicial según el rol'
      );

      const resolvedAdmin = resolveTechnicalAuthIdentifier('Admin1');
      assert.equal(resolvedAdmin.valid, true);
      assert.equal(resolvedAdmin.normalizedUsername, 'admin1');
      assert.equal(resolvedAdmin.technicalId, 'admin1@grupo.local');

      const resolvedLegacy = resolveTechnicalAuthIdentifier('ARQUERO');
      assert.equal(resolvedLegacy.valid, true);
      assert.equal(resolvedLegacy.normalizedUsername, 'arquero');
      assert.equal(resolvedLegacy.technicalId, 'arquero@grupo.local');

      const docsCountBefore = mockFs.docs.size;
      const adminLinkBefore = JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid'));

      const wrongCreds = await loginViaServer({
        identifier: 'Admin1',
        password: 'ClaveErronea#2026',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId) => {
            assert.equal(technicalId, 'admin1@grupo.local');
            const err: any = new Error('auth/invalid-credential');
            err.code = 'auth/invalid-credential';
            throw err;
          },
          signOut: async () => {},
          fetchImpl: (async () => {
            throw new Error('No debe llamar al servidor tras credenciales inválidas');
          }) as typeof fetch,
        },
      });
      assert.equal(wrongCreds.success, false);
      assert.equal(wrongCreds.code, 'INVALID_CREDENTIALS');
      assert.equal(wrongCreds.error, 'Usuario o contraseña incorrectos.');
      assert.equal(mockFs.docs.size, docsCountBefore, 'No debe crear cuentas ni documentos duplicados');
      assert.equal(
        JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid')),
        adminLinkBefore,
        'No debe modificar auth_links existentes'
      );

      // Integridad intacta de firestore.rules y src/constants/proteccionDatosAviso.ts
      const rulesSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules')))
        .digest('hex');
      // 2026-12-02: baseline rotada deliberadamente (Opción B, incidencia «aplicación vacía»):
      // la reversión del Aviso v4 dejó firestore.rules exigiendo una constancia que ya no era
      // registrable; la corrección retira ÚNICAMENTE esa exigencia (suspensión, aislamiento
      // U.G./U.S., bloqueo de matrículas y demás controles INTACTOS — ver
      // docs/correccion-reglas-reversion-aviso-v4-2026-12-02.md y RG-05).
      assert.equal(
        rulesSha,
        'e27e2da97e862fea57e09a5c6131baca83187b7b957e12e084f253950cdad138',
        'firestore.rules no debe haber sido modificado'
      );

      const avisoSha = crypto
        .createHash('sha256')
        .update(
          fs.readFileSync(path.resolve(process.cwd(), 'src/constants/proteccionDatosAviso.ts'))
        )
        .digest('hex');
      assert.equal(
        avisoSha,
        '09868a8a1dd5f5d7274f422b2a5862e578119d8c504a7d769ba90ffd432dd666',
        'src/constants/proteccionDatosAviso.ts no debe haber sido modificado'
      );
    });

    // ---------------------------------------------------------------------
    // L-05: ADMIN conserva acceso inicial como en la versión histórica y puede cambiar su clave
    // ---------------------------------------------------------------------
    await test('L-05: ADMIN accede con credenciales iniciales, puede cambiarlas y conserva vínculos y cuentas', async () => {
      const cuentasBefore = [...mockFs.docs.keys()].filter((k) => k.startsWith('cuentas/')).length;
      const authLinksBefore = [...mockFs.docs.keys()].filter((k) => k.startsWith('auth_links/')).length;
      const linkBefore = JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid'));

      // Preparar estado de primer acceso en cuentas/admin-1-uid (con MFA TOTP activo y sin contraseñas en Firestore)
      const mfaSecret = generateTotpSecret();
      const prevAdminDoc = mockFs.docs.get('cuentas/admin-1-uid')!;
      mockFs.docs.set('cuentas/admin-1-uid', {
        ...prevAdminDoc,
        username: 'Admin1',
        requiereCambioCredenciales: true,
        mfaEnabled: true,
        mfaSecret,
      });

      // Simulador en memoria del proveedor Firebase Auth (identificador técnico oculto: admin1@grupo.local)
      let firebaseAuthStoredPassword = ['Admin', '1'].join('');
      const initialPassword = ['Admin', '1'].join('');
      const newStrongPassword = 'NuevaClaveAdminRobusta#2026!';
      let currentSignedInTechnicalId: string | null = null;
      let tokenEpochOffset = 0;

      const makeFreshTokenForAdmin = (offsetSec: number) => {
        const baseNow = Math.floor(Date.now() / 1000) + offsetSec;
        return signTestFirebaseIdToken({
          sub: 'fb-admin-1-prod-uid',
          email: 'admin1@grupo.local',
          iat: baseNow,
          auth_time: baseNow,
          exp: baseNow + 3600,
        });
      };

      const buildMockLoginAdapter = () => ({
        signInWithEmailAndPassword: async (technicalId: string, pwd: string) => {
          if (technicalId !== 'admin1@grupo.local' || pwd !== firebaseAuthStoredPassword) {
            const err: any = new Error('auth/invalid-credential');
            err.code = 'auth/invalid-credential';
            throw err;
          }
          currentSignedInTechnicalId = technicalId;
          const issued = makeFreshTokenForAdmin(tokenEpochOffset);
          return { getIdToken: async () => issued };
        },
        signOut: async () => {
          currentSignedInTechnicalId = null;
        },
        fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
      });

      // 1) Primer acceso con usuario "Admin1" y contraseña inicial "Admin1" (incluyendo MFA TOTP)
      const firstLoginNoTotp = await loginViaServer({
        identifier: 'Admin1',
        password: initialPassword,
        clientAuthAdapter: buildMockLoginAdapter(),
      });
      assert.equal(firstLoginNoTotp.success, false);
      assert.equal(firstLoginNoTotp.mfaRequired, true);

      const firstLoginOk = await loginViaServer({
        identifier: 'Admin1',
        password: initialPassword,
        totpCode: computeTotpCode(mfaSecret),
        clientAuthAdapter: buildMockLoginAdapter(),
      });
      assert.equal(firstLoginOk.success, true);
      assert.equal(firstLoginOk.passwordChangeRequired, false);
      assert.equal(firstLoginOk.cuenta?.uid, 'admin-1-uid');
      assert.equal(firstLoginOk.cuenta?.rol, 'ADMIN');
      assert.equal(firstLoginOk.cuenta?.requiereCambioCredenciales, true);
      const initialSessionToken = firstLoginOk.sessionToken!;
      assert.ok(initialSessionToken);

      // 2) El ADMIN histórico puede consultar rutas operativas antes del cambio.
      // El indicador original se conserva: no se cambia ninguna cuenta al leer.
      const rPerfil = await fetch(`${apiBase}/api/perfil`, {
        headers: { Authorization: `Bearer ${initialSessionToken}` },
      });
      assert.equal(rPerfil.status, 200);
      const rUs = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
        headers: { Authorization: `Bearer ${initialSessionToken}` },
      });
      assert.equal(rUs.status, 200);
      assert.equal(mockFs.docs.get('cuentas/admin-1-uid')?.requiereCambioCredenciales, true);

      // 3) La política de contraseñas impide mantener "Admin1" o cualquier clave que contenga el usuario
      assert.equal(
        validateStrongPassword(initialPassword, { username: 'Admin1', nombre: 'ADMIN 1' }).valid,
        false
      );
      assert.equal(
        validateStrongPassword('Admin1SuperFuerte#2026!', { username: 'Admin1', nombre: 'ADMIN 1' }).valid,
        false
      );
      assert.equal(
        validateStrongPassword(newStrongPassword, { username: 'Admin1', nombre: 'ADMIN 1' }).valid,
        true
      );

      // 4) Cambio voluntario mediante Firebase Client SDK (cero contraseñas al servidor)
      const changeBodiesSentToServer: Array<Record<string, any>> = [];
      tokenEpochOffset = 10;
      const changeRes = await changePasswordViaServer({
        newPassword: newStrongPassword,
        clientPasswordAdapter: {
          getCurrentUserIdentifier: () => currentSignedInTechnicalId,
          updatePasswordAndRefreshToken: async (nextPwd: string) => {
            firebaseAuthStoredPassword = nextPwd;
            return makeFreshTokenForAdmin(tokenEpochOffset);
          },
          fetchImpl: (async (url: any, init?: any) => {
            changeBodiesSentToServer.push(JSON.parse(String(init?.body || '{}')));
            return fetch(`${apiBase}${url}`, init);
          }) as typeof fetch,
        },
      });
      assert.equal(changeRes.success, true);
      assert.equal(changeRes.cuenta?.uid, 'admin-1-uid');
      assert.equal(changeRes.cuenta?.requiereCambioCredenciales, false);
      assert.equal(changeBodiesSentToServer.length, 1);
      assert.equal(changeBodiesSentToServer[0].passwordUpdatedInClient, true);
      assert.equal('newPassword' in changeBodiesSentToServer[0], false);
      assert.equal('currentPassword' in changeBodiesSentToServer[0], false);
      assert.equal(
        JSON.stringify(changeBodiesSentToServer[0]).includes(newStrongPassword),
        false,
        'La nueva contraseña nunca debe enviarse al servidor propio'
      );

      // 5) La contraseña inicial deja de funcionar y el token inicial queda invalidado por tokenValidAfter
      const oldPasswordAttempt = await loginViaServer({
        identifier: 'Admin1',
        password: initialPassword,
        totpCode: computeTotpCode(mfaSecret),
        clientAuthAdapter: buildMockLoginAdapter(),
      });
      assert.equal(oldPasswordAttempt.success, false);
      assert.equal(oldPasswordAttempt.code, 'INVALID_CREDENTIALS');

      const rStaleMe = await fetch(`${apiBase}/api/auth/me`, {
        headers: { Authorization: `Bearer ${initialSessionToken}` },
      });
      assert.equal(rStaleMe.status, 401);
      assert.equal((await rStaleMe.json()).code, 'SESSION_STALE');

      const rStaleLogin = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: initialSessionToken }),
      });
      assert.equal(rStaleLogin.status, 401);
      assert.equal((await rStaleLogin.json()).code, 'TOKEN_EXPIRED');

      // 6) Acceso posterior con usuario "Admin1" y la nueva contraseña + MFA -> acceso completo a ADMIN
      tokenEpochOffset = 15;
      const postChangeLogin = await loginViaServer({
        identifier: 'Admin1',
        password: newStrongPassword,
        totpCode: computeTotpCode(mfaSecret),
        clientAuthAdapter: buildMockLoginAdapter(),
      });
      assert.equal(postChangeLogin.success, true);
      assert.equal(postChangeLogin.passwordChangeRequired, false);
      assert.equal(postChangeLogin.cuenta?.uid, 'admin-1-uid');
      assert.equal(postChangeLogin.cuenta?.rol, 'ADMIN');
      assert.equal(postChangeLogin.cuenta?.personaId, 'pers-admin-1');
      assert.equal(postChangeLogin.proteccionDatos?.aceptadoVigente, true);

      const rAdminAllowed = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${postChangeLogin.sessionToken}` },
      });
      assert.equal(rAdminAllowed.status, 200);

      // 7) Conservación íntegra de auth_links, cuentas existentes (U.G. y U.S.) y cero contraseñas en Firestore
      const cuentasAfter = [...mockFs.docs.keys()].filter((k) => k.startsWith('cuentas/')).length;
      const authLinksAfter = [...mockFs.docs.keys()].filter((k) => k.startsWith('auth_links/')).length;
      assert.equal(cuentasAfter, cuentasBefore, 'No debe duplicar cuentas');
      assert.equal(authLinksAfter, authLinksBefore, 'No debe alterar ni duplicar auth_links');
      assert.equal(
        JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid')),
        linkBefore
      );
      assert.equal('password' in (mockFs.docs.get('cuentas/admin-1-uid') || {}), false);

      // Las cuentas existentes U.G. y U.S. siguen accediendo normalmente mediante nombre de usuario
      const ugTokenAgain = signTestFirebaseIdToken({
        sub: 'fb-ug-01-uid',
        email: 'agente_ug_1@grupo.local',
      });
      const ugLoginAgain = await loginViaServer({
        identifier: 'agente_ug_1',
        password: 'ClaveUgUsuario#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId) => {
            assert.equal(technicalId, 'agente_ug_1@grupo.local');
            return { getIdToken: async () => ugTokenAgain };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(ugLoginAgain.success, true);
      assert.equal(ugLoginAgain.cuenta?.uid, 'legacy-ug-01');
      assert.equal(ugLoginAgain.passwordChangeRequired, false);
    });

    // ---------------------------------------------------------------------
    // L-06: Acceso con Google -> Firebase ID Token -> POST /api/auth/login -> auth_links
    // ---------------------------------------------------------------------
    await test('L-06: Acceso Google autentica vía POST /api/auth/login y auth_links, permite ADMIN 1 vinculado, deniega cuentas no vinculadas/desactivadas con signOut y nunca crea cuentas ni usa linkWithCredential', async () => {
      const cuentasBefore = [...mockFs.docs.keys()].filter((k) => k.startsWith('cuentas/')).length;
      const authLinksBefore = [...mockFs.docs.keys()].filter((k) => k.startsWith('auth_links/')).length;
      const adminLinkBefore = JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid'));
      const adminDocBefore = mockFs.docs.get('cuentas/admin-1-uid')!;
      const adminMfaSecret = String(adminDocBefore.mfaSecret || '');
      const baseNow = Math.floor(Date.now() / 1000) + 15;

      // 1) ADMIN 1 vinculado en /auth_links (con sign_in_provider: 'google.com' y MFA activo)
      const adminGoogleToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        email: 'identidad.vinculada@example.test',
        signInProvider: 'google.com',
        iat: baseNow,
        auth_time: baseNow,
        exp: baseNow + 3600,
      });

      let adminPopupCalls = 0;
      let adminSignOutCalls = 0;
      const googleMfaStep1 = await loginWithGoogleViaServer({
        clientGoogleAuthAdapter: {
          signInWithGooglePopup: async () => {
            adminPopupCalls += 1;
            return { getIdToken: async () => adminGoogleToken };
          },
          signOut: async () => {
            adminSignOutCalls += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(adminPopupCalls, 1);
      assert.equal(adminSignOutCalls, 0);
      assert.equal(googleMfaStep1.success, false);
      assert.equal(googleMfaStep1.mfaRequired, true);
      assert.equal(googleMfaStep1.firebaseIdToken, adminGoogleToken);
      assert.equal(getAuthSessionToken(), null, 'No debe guardar sesión antes de verificar TOTP');

      // Paso 2 MFA reutilizando el token verificado (sin repetir popup)
      const googleMfaStep2 = await loginWithGoogleViaServer({
        existingIdToken: googleMfaStep1.firebaseIdToken!,
        totpCode: computeTotpCode(adminMfaSecret),
        clientGoogleAuthAdapter: {
          signInWithGooglePopup: async () => {
            throw new Error('No debe volver a abrir el popup de Google al completar TOTP');
          },
          signOut: async () => {
            adminSignOutCalls += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(googleMfaStep2.success, true);
      assert.equal(googleMfaStep2.cuenta?.uid, 'admin-1-uid');
      assert.equal(googleMfaStep2.cuenta?.rol, 'ADMIN');
      assert.equal(googleMfaStep2.cuenta?.personaId, 'pers-admin-1');
      assert.equal(getAuthSessionToken(), adminGoogleToken);

      const rAdminSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${googleMfaStep2.sessionToken}` },
      });
      assert.equal(rAdminSync.status, 200, 'ADMIN 1 autenticado con Google vinculado debe acceder a rutas ADMIN');

      // 2) Cuenta Google NO vinculada -> 403 ACCOUNT_NOT_LINKED + signOut obligatorio + cero altas
      const unlinkedGoogleToken = signTestFirebaseIdToken({
        sub: 'fb-google-no-vinculado-999',
        email: 'admin1@gmail.com',
        signInProvider: 'google.com',
        iat: baseNow,
        auth_time: baseNow,
        exp: baseNow + 3600,
      });
      let unlinkedSignOutCalls = 0;
      const unlinkedRes = await loginWithGoogleViaServer({
        clientGoogleAuthAdapter: {
          signInWithGooglePopup: async () => ({ getIdToken: async () => unlinkedGoogleToken }),
          signOut: async () => {
            unlinkedSignOutCalls += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(unlinkedRes.success, false);
      assert.equal(unlinkedRes.code, 'ACCOUNT_NOT_LINKED');
      assert.equal(unlinkedSignOutCalls, 1, 'Debe cerrar sesión en Firebase Auth si la cuenta Google no está vinculada');
      assert.equal(getAuthSessionToken(), null, 'Debe limpiar el token de sesión al denegar acceso');
      assert.equal(
        mockFs.docs.has('cuentas/fb-google-no-vinculado-999'),
        false,
        'No debe crear cuentas automáticamente'
      );
      assert.equal(
        mockFs.docs.has('auth_links/fb-google-no-vinculado-999'),
        false,
        'No debe crear auth_links automáticamente'
      );

      // 3) Cuenta Google vinculada a usuario de rol USUARIO (NO ADMIN) -> nunca eleva a ADMIN
      const userGoogleToken = signTestFirebaseIdToken({
        sub: 'fb-ug-01-uid',
        email: 'agente.google@example.test',
        signInProvider: 'google.com',
        iat: baseNow,
        auth_time: baseNow,
        exp: baseNow + 3600,
      });
      const userGoogleRes = await loginWithGoogleViaServer({
        clientGoogleAuthAdapter: {
          signInWithGooglePopup: async () => ({ getIdToken: async () => userGoogleToken }),
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(userGoogleRes.success, true);
      assert.equal(userGoogleRes.cuenta?.uid, 'legacy-ug-01');
      assert.equal(userGoogleRes.cuenta?.rol, 'USUARIO');

      const rUserToAdmin = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userGoogleRes.sessionToken}` },
      });
      assert.equal(rUserToAdmin.status, 403, 'Una cuenta Google vinculada como USUARIO no puede acceder a rutas ADMIN');

      // 4) Cuenta Google vinculada a cuenta desactivada -> 403 ACCOUNT_DISABLED + signOut
      mockFs.docs.set('cuentas/disabled-admin-test', {
        uid: 'disabled-admin-test',
        username: 'admin_disabled',
        nombre: 'ADMIN INACTIVO',
        rol: 'ADMIN',
        activo: false,
        tipoServicio: 'GUARDIA',
        personaId: null,
        requiereCambioCredenciales: false,
      });
      mockFs.docs.set('auth_links/fb-disabled-google-uid', {
        cuentaUid: 'disabled-admin-test',
        activo: true,
      });
      const disabledGoogleToken = signTestFirebaseIdToken({
        sub: 'fb-disabled-google-uid',
        email: 'inactivo@example.test',
        signInProvider: 'google.com',
        iat: baseNow,
        auth_time: baseNow,
        exp: baseNow + 3600,
      });
      let disabledSignOutCalls = 0;
      const disabledRes = await loginWithGoogleViaServer({
        clientGoogleAuthAdapter: {
          signInWithGooglePopup: async () => ({ getIdToken: async () => disabledGoogleToken }),
          signOut: async () => {
            disabledSignOutCalls += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(disabledRes.success, false);
      assert.equal(disabledRes.code, 'ACCOUNT_DISABLED');
      assert.equal(disabledSignOutCalls, 1);
      assert.equal(getAuthSessionToken(), null);
      mockFs.docs.delete('cuentas/disabled-admin-test');
      mockFs.docs.delete('auth_links/fb-disabled-google-uid');

      // 5) Errores de popup Google mapeados sin llamar al backend ni filtrar secretos ni mencionar correos
      for (const [sdkCode, expectedCode] of [
        ['auth/popup-closed-by-user', 'POPUP_CLOSED'],
        ['auth/popup-blocked', 'POPUP_BLOCKED'],
      ] as const) {
        let calledServer = false;
        const errRes = await loginWithGoogleViaServer({
          clientGoogleAuthAdapter: {
            signInWithGooglePopup: async () => {
              const e: any = new Error(`Firebase: (${sdkCode}) AIzaFakeSecret999`);
              e.code = sdkCode;
              throw e;
            },
            signOut: async () => {},
            fetchImpl: (async () => {
              calledServer = true;
              throw new Error('No debe contactar el backend cuando falla el popup');
            }) as typeof fetch,
          },
        });
        assert.equal(calledServer, false);
        assert.equal(errRes.success, false);
        assert.equal(errRes.code, expectedCode);
        assert.equal(errRes.error?.includes('AIza'), false);
        assert.equal(/correo|email|@grupo\.local/i.test(errRes.error || ''), false);
      }

      // 6) Invariantes: cero linkWithCredential, cero cambios en auth_links/cuentas y UI intacta
      const cuentasAfter = [...mockFs.docs.keys()].filter((k) => k.startsWith('cuentas/')).length;
      const authLinksAfter = [...mockFs.docs.keys()].filter((k) => k.startsWith('auth_links/')).length;
      assert.equal(cuentasAfter, cuentasBefore);
      assert.equal(authLinksAfter, authLinksBefore);
      assert.equal(
        JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid')),
        adminLinkBefore
      );

      const loginPageSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/pages/LoginPage.tsx'),
        'utf8'
      );
      const authClientSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/authClientService.ts'),
        'utf8'
      );
      const authContextSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/firebase/context.tsx'),
        'utf8'
      );
      assert.equal(loginPageSrc.includes('btn-login-google'), false, 'LoginPage NO debe incluir botón visible de acceso Google');
      assert.ok(loginPageSrc.includes('btn-login-submit'), 'LoginPage debe conservar el formulario usuario y contraseña');
      assert.equal(loginPageSrc.includes('loginWithGoogleViaServer'), false, 'LoginPage NO debe exponer handler público de Google');
      assert.equal(/linkWithCredential|updateEmail|verifyBeforeUpdateEmail/.test(loginPageSrc), false);
      assert.equal(/linkWithCredential|updateEmail|verifyBeforeUpdateEmail/.test(authClientSrc), false);
      assert.equal(/linkWithCredential|updateEmail|verifyBeforeUpdateEmail/.test(authContextSrc), false);
      assert.equal(
        authContextSrc.includes('c.email.toLowerCase() === fallbackEmail.toLowerCase()'),
        false,
        'AuthContext no debe emparejar cuentas Google por correo electrónico'
      );
    });
    await test('L-07: mantenimiento verifica UID Firebase y ADMIN, rechaza otro ADMIN, usuario, anónimo y tokens falsos', async () => {
      const prevMode = process.env.MAINTENANCE_MODE;
      const prevOwner = process.env.MAINTENANCE_OWNER_FIREBASE_UID;
      const now = Math.floor(Date.now() / 1000) + 30;
      const ownerToken = signTestFirebaseIdToken({ sub: 'fb-admin-1-prod-uid', email: 'admin1@grupo.local', iat: now, auth_time: now, exp: now + 3600 });
      const otherToken = signTestFirebaseIdToken({ sub: 'fb-other-admin', email: 'otro@grupo.local' });
      const userToken = signTestFirebaseIdToken({ sub: 'fb-ug-01-uid', email: 'agente_ug_1@grupo.local' });
      const forged = signTestFirebaseIdToken({ sub: 'fb-admin-1-prod-uid', privateKey: foreignPrivateKey });
      mockFs.docs.set('cuentas/other-admin', { uid: 'other-admin', rol: 'ADMIN', activo: true, username: 'otro', nombre: 'TEST', tipoServicio: 'GUARDIA' });
      mockFs.docs.set('auth_links/fb-other-admin', { firebaseUid: 'fb-other-admin', cuentaUid: 'other-admin', activo: true, rol: 'ADMIN' });
      const callLogin = (token: string, totpCode?: string) => fetch(`${apiBase}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firebaseIdToken: token, totpCode }),
      });
      try {
        process.env.MAINTENANCE_MODE = 'true';
        delete process.env.MAINTENANCE_OWNER_FIREBASE_UID;
        assert.equal((await callLogin(ownerToken)).status, 503);
        process.env.MAINTENANCE_OWNER_FIREBASE_UID = 'fb-admin-1-prod-uid';
        assert.equal((await callLogin(forged)).status, 401);
        const docsBefore = JSON.stringify([...mockFs.docs.entries()]);
        assert.equal((await callLogin(otherToken)).status, 403);
        assert.equal((await callLogin(userToken)).status, 403);
        const readsBefore = mockFs.requests.length;
        assert.equal((await fetch(`${apiBase}/api/perfil`, { headers: { Authorization: `Bearer ${otherToken}` } })).status, 403);
        assert.equal((await fetch(`${apiBase}/api/perfil`, { headers: { Authorization: `Bearer ${userToken}` } })).status, 403);
        assert.equal(mockFs.requests.length, readsBefore, 'UID ajeno se rechaza antes de consultar Firestore');
        assert.equal((await fetch(`${apiBase}/api/perfil`, { headers: { Authorization: `Bearer ${forged}` } })).status, 401);
        assert.equal((await fetch(`${apiBase}/api/perfil`)).status, 401);
        assert.equal((await fetch(`${apiBase}/api/auth/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 503);
        assert.equal(JSON.stringify([...mockFs.docs.entries()]), docsBefore, 'Las denegaciones no modifican cuentas ni vínculos');
        const admin = mockFs.docs.get('cuentas/admin-1-uid')!;
        assert.equal((await callLogin(ownerToken, computeTotpCode(String(admin.mfaSecret)))).status, 200);
        assert.equal((await fetch(`${apiBase}/api/perfil`, { headers: { Authorization: `Bearer ${ownerToken}` } })).status, 200);
        const priorAcceptance = JSON.stringify(mockFs.docs.get('aceptaciones_proteccion_datos/admin-1-uid') ?? null);
        const attempt = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
          method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ aceptado: true, version: '2026-11-27-v4', textoId: 'aviso-proteccion-datos-ug-us-2026-11-27-v4' }),
        });
        assert.equal(attempt.status, 409);
        assert.equal((await attempt.json() as any).code, 'MAINTENANCE_ACCEPTANCE_PAUSED');
        assert.equal(JSON.stringify(mockFs.docs.get('aceptaciones_proteccion_datos/admin-1-uid') ?? null), priorAcceptance);
        process.env.MAINTENANCE_OWNER_FIREBASE_UID = 'fb-ug-01-uid';
        assert.equal((await callLogin(userToken)).status, 403, 'El UID propietario también debe vincularse a ADMIN');
        assert.equal((await fetch(`${apiBase}/api/perfil`, { headers: { Authorization: `Bearer ${userToken}` } })).status, 403);
      } finally {
        if (prevMode === undefined) delete process.env.MAINTENANCE_MODE; else process.env.MAINTENANCE_MODE = prevMode;
        if (prevOwner === undefined) delete process.env.MAINTENANCE_OWNER_FIREBASE_UID; else process.env.MAINTENANCE_OWNER_FIREBASE_UID = prevOwner;
        mockFs.docs.delete('cuentas/other-admin');
        mockFs.docs.delete('auth_links/fb-other-admin');
      }
    });
  } finally {
    setAuthSessionToken(null);
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await mockFs.close();
  }

  console.log('\n====================================================================');
  console.log(` RESULTADO SUITE LOGIN CLIENTE FIREBASE AUTH: ${passed} PASS / ${failed} FAIL`);
  console.log('====================================================================\n');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

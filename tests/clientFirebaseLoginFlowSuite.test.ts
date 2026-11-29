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
import { createZeroIamServerStore } from '../server/zeroIamServerStore';
import { mapIdentityToolkitError } from '../server/firebaseAuthRestClient';
import { computeTotpCode, generateTotpSecret } from '../server/securityConfig';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
  decodeFirestoreValue,
} from '../server/firestoreRestClient';
import {
  loginViaServer,
  requestPasswordResetViaClient,
  mapFirebaseClientAuthError,
  normalizeLoginIdentifierToEmail,
  getAuthSessionToken,
  setAuthSessionToken,
} from '../src/services/authClientService';
import { validateStrongPassword } from '../src/utils/passwordPolicy';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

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
    firebase: { sign_in_provider: 'password' },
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
        email: 'admin1.real@ejemplo.es',
      });

      const loginResult = await loginViaServer({
        identifier: 'admin1.real@ejemplo.es',
        password: secretPassword,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (email, pwd) => {
            sdkCalledEmail = email;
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

      assert.equal(sdkCalledEmail, 'admin1.real@ejemplo.es');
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

      // Sin Aviso v4 aceptado, las rutas operativas/admin responden 451
      const rSyncBeforeV4 = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(rSyncBeforeV4.status, 451);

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

      const rUsMat = await fetch(`${apiBase}/api/matriculas/comprobar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${usToken}`,
        },
        body: JSON.stringify({ matriculaNormalizada: '4321BCD' }),
      });
      assert.equal(rUsMat.status, 200);
      assert.deepEqual(await rUsMat.json(), { registrado: true });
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
          identifier: 'admin1.real@ejemplo.es',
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

      // Verificar también diferenciación en mapIdentityToolkitError del servidor
      assert.equal(mapIdentityToolkitError('OPERATION_NOT_ALLOWED', 400).code, 'AUTH_PROVIDER_DISABLED');
      assert.equal(mapIdentityToolkitError('CONFIGURATION_NOT_FOUND', 400).code, 'AUTH_PROVIDER_DISABLED');
      assert.equal(mapIdentityToolkitError('UNAUTHORIZED_DOMAIN', 403).code, 'UNAUTHORIZED_DOMAIN');
      assert.equal(mapIdentityToolkitError('API_KEY_HTTP_REFERRER_BLOCKED', 403).code, 'AUTH_CONFIG_ERROR');
      assert.equal(mapIdentityToolkitError('INVALID_LOGIN_CREDENTIALS', 400).code, 'INVALID_CREDENTIALS');
      assert.equal(mapIdentityToolkitError('TOKEN_EXPIRED', 400).code, 'TOKEN_EXPIRED');
      assert.equal(mapIdentityToolkitError('INVALID_ID_TOKEN', 400).code, 'TOKEN_INVALID');
    });

    // ---------------------------------------------------------------------
    // L-04: Identificadores históricos (ARQUERO) + integridad reglas y Aviso v4
    // ---------------------------------------------------------------------
    await test('L-04: Normalización histórica ARQUERO sin duplicar cuentas ni alterar auth_links + integridad firestore.rules y Aviso v4', async () => {
      const legacyId = normalizeLoginIdentifierToEmail('ARQUERO');
      assert.equal(legacyId.valid, true);
      assert.equal(legacyId.email, 'arquero@grupo.local');
      assert.equal(legacyId.usedLegacyDomain, true);

      const fullEmail = normalizeLoginIdentifierToEmail('Admin1.Real@Ejemplo.es');
      assert.equal(fullEmail.valid, true);
      assert.equal(fullEmail.email, 'admin1.real@ejemplo.es');
      assert.equal(fullEmail.usedLegacyDomain, false);

      const docsCountBefore = mockFs.docs.size;
      const adminLinkBefore = JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid'));

      const arqueroMismatch = await loginViaServer({
        identifier: 'ARQUERO',
        password: 'ClaveIncorrectaParaArquero#2026',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (email) => {
            assert.equal(email, 'arquero@grupo.local');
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
      assert.equal(arqueroMismatch.success, false);
      assert.equal(arqueroMismatch.code, 'INVALID_CREDENTIALS');
      assert.ok(
        arqueroMismatch.error?.includes('correo electrónico completo'),
        'Debe orientar al usuario a introducir su correo completo si la cuenta vinculada usa otro correo'
      );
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
      assert.equal(
        rulesSha,
        '36b9b9879acce66d64e908b5d1c005695dcd187763d3c7278923add7bc736b8a',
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
    // L-05: Acceso inicial ADMIN 1 mediante restablecimiento por correo + MFA + auth_links
    // ---------------------------------------------------------------------
    await test('L-05: Restablecimiento de contraseña por Firebase Client SDK, bloqueo de correo como clave, MFA de ADMIN 1 y preservación íntegra de admin-1-uid y auth_links', async () => {
      const adminEmail = 'admin1.real@ejemplo.es';
      const cuentasBeforeReset = [...mockFs.docs.keys()].filter((k) => k.startsWith('cuentas/')).length;
      const authLinksBeforeReset = [...mockFs.docs.keys()].filter((k) => k.startsWith('auth_links/')).length;
      const linkBeforeReset = JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid'));

      // 1) Rechaza identificador sin correo válido
      const invalidReset = await requestPasswordResetViaClient({
        email: 'ARQUERO',
        clientAuthAdapter: {
          sendPasswordResetEmail: async () => {
            throw new Error('No debe invocarse Firebase Auth con correo inválido');
          },
        },
      });
      assert.equal(invalidReset.success, false);
      assert.equal(invalidReset.code, 'INVALID_EMAIL');

      // 2) Solicitud válida envía enlace únicamente por Firebase Client SDK
      let resetRequestedFor = '';
      const resetOk = await requestPasswordResetViaClient({
        email: '  Admin1.Real@Ejemplo.es  ',
        clientAuthAdapter: {
          sendPasswordResetEmail: async (email) => {
            resetRequestedFor = email;
          },
        },
      });
      assert.equal(resetOk.success, true);
      assert.equal(resetOk.code, 'PASSWORD_RESET_SENT');
      assert.equal(resetRequestedFor, adminEmail);

      // 3) No filtra existencia de cuenta ante auth/user-not-found, y sí diferencia fallos de configuración
      const notFoundRes = await requestPasswordResetViaClient({
        email: 'otro@ejemplo.es',
        clientAuthAdapter: {
          sendPasswordResetEmail: async () => {
            const err: any = new Error('auth/user-not-found');
            err.code = 'auth/user-not-found';
            throw err;
          },
        },
      });
      assert.equal(notFoundRes.success, true);
      assert.equal(notFoundRes.code, 'PASSWORD_RESET_SENT');

      for (const [sdkCode, expectedCode] of [
        ['auth/operation-not-allowed', 'AUTH_PROVIDER_DISABLED'],
        ['auth/unauthorized-domain', 'UNAUTHORIZED_DOMAIN'],
        ['auth/invalid-api-key', 'AUTH_CONFIG_ERROR'],
        ['auth/too-many-requests', 'TOO_MANY_REQUESTS'],
      ]) {
        const errRes = await requestPasswordResetViaClient({
          email: adminEmail,
          clientAuthAdapter: {
            sendPasswordResetEmail: async () => {
              const err: any = new Error(`Firebase (${sdkCode}) AIzaSecretFakeKey999`);
              err.code = sdkCode;
              throw err;
            },
          },
        });
        assert.equal(errRes.success, false);
        assert.equal(errRes.code, expectedCode);
        assert.equal(errRes.error?.includes('AIza'), false);
      }

      // 4) Política de contraseñas prohíbe usar el correo como contraseña inicial
      const emailAsPwd = validateStrongPassword('Admin1.Real@Ejemplo.es1!', {
        username: 'arquero',
        email: adminEmail,
      });
      assert.equal(emailAsPwd.valid, false);
      assert.ok(
        emailAsPwd.errors.some((msg) => msg.toLowerCase().includes('correo')),
        'Debe rechazar expresamente usar el correo electrónico como contraseña'
      );

      const strongIndependentPwd = validateStrongPassword('ClaveFuerteIndependiente#2026!', {
        username: 'arquero',
        email: adminEmail,
      });
      assert.equal(strongIndependentPwd.valid, true);

      // 5) Activar MFA TOTP sobre admin-1-uid (simulando ADMIN 1 con MFA activo) y verificar acceso completo
      const mfaSecret = generateTotpSecret();
      const prevAdminDoc = mockFs.docs.get('cuentas/admin-1-uid')!;
      mockFs.docs.set('cuentas/admin-1-uid', {
        ...prevAdminDoc,
        mfaEnabled: true,
        mfaSecret,
      });

      const freshAdminToken = signTestFirebaseIdToken({
        sub: 'fb-admin-1-prod-uid',
        email: adminEmail,
      });
      let mfaSignOutCount = 0;

      // Paso A: Sin código TOTP -> mfaRequired: true (no cierra sesión cliente)
      const stepNoTotp = await loginViaServer({
        identifier: adminEmail,
        password: 'ClaveFuerteIndependiente#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => freshAdminToken }),
          signOut: async () => {
            mfaSignOutCount += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(stepNoTotp.success, false);
      assert.equal(stepNoTotp.mfaRequired, true);
      assert.equal(mfaSignOutCount, 0);

      // Paso B: Con TOTP incorrecto -> rechazado
      const stepWrongTotp = await loginViaServer({
        identifier: adminEmail,
        password: 'ClaveFuerteIndependiente#2026!',
        totpCode: '000000',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => freshAdminToken }),
          signOut: async () => {
            mfaSignOutCount += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(stepWrongTotp.success, false);
      assert.equal(stepWrongTotp.mfaRequired, true);

      // Paso C: Con TOTP válido -> acceso concedido resolviendo admin-1-uid con permisos, Aviso v4 y auth_links intacto
      const validTotp = computeTotpCode(mfaSecret);
      const stepOkTotp = await loginViaServer({
        identifier: adminEmail,
        password: 'ClaveFuerteIndependiente#2026!',
        totpCode: validTotp,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => freshAdminToken }),
          signOut: async () => {
            mfaSignOutCount += 1;
          },
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(stepOkTotp.success, true);
      assert.equal(stepOkTotp.cuenta?.uid, 'admin-1-uid');
      assert.equal(stepOkTotp.cuenta?.rol, 'ADMIN');
      assert.equal(stepOkTotp.cuenta?.personaId, 'pers-admin-1');
      assert.equal(stepOkTotp.proteccionDatos?.aceptadoVigente, true);
      assert.equal('mfaSecret' in (stepOkTotp.cuenta || {}), false);
      assert.equal('password' in (stepOkTotp.cuenta || {}), false);

      // Verificar que no se crearon cuentas duplicadas ni se modificó auth_links ni se guardaron contraseñas
      const cuentasAfterReset = [...mockFs.docs.keys()].filter((k) => k.startsWith('cuentas/')).length;
      const authLinksAfterReset = [...mockFs.docs.keys()].filter((k) => k.startsWith('auth_links/')).length;
      assert.equal(cuentasAfterReset, cuentasBeforeReset, 'No debe duplicar cuentas');
      assert.equal(authLinksAfterReset, authLinksBeforeReset, 'No debe alterar ni duplicar auth_links');
      assert.equal(
        JSON.stringify(mockFs.docs.get('auth_links/fb-admin-1-prod-uid')),
        linkBeforeReset
      );
      assert.equal('password' in (mockFs.docs.get('cuentas/admin-1-uid') || {}), false);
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

/**
 * SUITE DE COMPATIBILIDAD DE TRANSICIÓN A PRODUCCIÓN ZERO-IAM (ORDEN ARENA 72421)
 *
 * Acredita de extremo a extremo la viabilidad y seguridad de la secuencia de transición
 * desde la versión actualmente desplegada (origin/main) hacia Zero-IAM (U.G. + U.S., 0 €):
 *
 *  T-01: Auditoría de reglas y destino nombrado (cero permisos abiertos provisionales,
 *        exclusividad DB nombrada en firebase.json) + detección determinista 503
 *        RULES_TRANSITION_PENDING si las reglas antiguas siguen activas durante el corte.
 *  T-02: Bootstrap sin deadlock de cuenta ADMIN heredada pre-vinculada vía /auth_links
 *        (Etapa 0) + normalización no destructiva en POST /api/admin/indices/sincronizar
 *        de cuentas y cuadrantes históricos de origin/main sin campo tipoServicio.
 *  T-03: Vinculación de cuenta heredada U.S. sin tipoServicio + onboarding completo
 *        (cambio contraseña -> decisión alias -> Aviso v4) + aislamiento bilateral
 *        estricto U.G. (Rol 1 y Rol 2) <-> U.S. + bloqueo 403 en operaciones ADMIN.
 *  T-04: Integridad SHA-256 para respaldos y bloqueo sin escrituras de la
 *        restauración REST no aislada (U.G. y U.S.).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../server';
import { computeBackupPayloadSha256, validateInlineBackupIntegrity } from '../server/firebaseAdminStore';
import { createZeroIamServerStore } from '../server/zeroIamServerStore';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
  decodeFirestoreValue,
} from '../server/firestoreRestClient';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

const TEST_PROJECT_ID = 'startup-sanctuary-sln7n';
const TEST_DB_ID = 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13';
const TEST_KID = 'transition-test-kid-2026';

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
const rsaPublicPem = rsaPublicKey.export({ type: 'spki', format: 'pem' }).toString();

function signTestFirebaseIdToken(params: {
  sub: string;
  email?: string;
  iat?: number;
  exp?: number;
  auth_time?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: TEST_KID, typ: 'JWT' };
  const payload = {
    iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    aud: TEST_PROJECT_ID,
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
  const sig = signer.sign(rsaPrivateKey);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

interface TransitionMockFirestore {
  baseUrl: string;
  docs: Map<string, Record<string, any>>;
  deleteCalls: string[];
  simulateLegacyMainRules: boolean;
  close(): Promise<void>;
}

const ZERO_IAM_NEW_COLLECTIONS = new Set([
  'auth_links',
  'aceptaciones_proteccion_datos',
  'decisiones_alias',
  'propuestas_alias',
  'directorio_operativo',
  'matriculas_indice_verificacion',
  'ausencias_us_cupos',
  'push_buzones',
  'imaginarias_activadas_us',
]);

async function startTransitionMockFirestore(): Promise<TransitionMockFirestore> {
  const docs = new Map<string, Record<string, any>>();
  const deleteCalls: string[] = [];
  const state = { simulateLegacyMainRules: false };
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
            const rootCol = rel.split('/')[0];
            if (state.simulateLegacyMainRules && ZERO_IAM_NEW_COLLECTIONS.has(rootCol)) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 403, message: 'PERMISSION_DENIED' } }));
              return;
            }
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
        const sq = body.structuredQuery || {};
        const colId = sq.from?.[0]?.collectionId;
        if (state.simulateLegacyMainRules && ZERO_IAM_NEW_COLLECTIONS.has(String(colId || ''))) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, message: 'PERMISSION_DENIED' } }));
          return;
        }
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
        res.end(
          JSON.stringify(limited.length > 0 ? limited : [{ readTime: new Date().toISOString() }])
        );
        return;
      }

      const relPath = pathname.slice(docPrefix.length).replace(/^\/+/, '');
      const segments = relPath.split('/').filter(Boolean);
      const rootCol = segments[0] || '';

      // Simulación fiel de origin/main:firestore.rules: match /{document=**} { allow read, write: if false; }
      if (state.simulateLegacyMainRules && ZERO_IAM_NEW_COLLECTIONS.has(rootCol)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, message: 'PERMISSION_DENIED' } }));
        return;
      }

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

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'Unhandled route' } }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Internal error' } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    docs,
    deleteCalls,
    get simulateLegacyMainRules() {
      return state.simulateLegacyMainRules;
    },
    set simulateLegacyMainRules(val: boolean) {
      state.simulateLegacyMainRules = val;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function run() {
  console.log('\n=== SUITE DE COMPATIBILIDAD DE TRANSICIÓN A PRODUCCIÓN ZERO-IAM (72421) ===');

  const prevEnv = { ...process.env };
  const mockFs = await startTransitionMockFirestore();

  try {
    // Entorno estricto idéntico a Vercel Production (SOLO las 4 variables confirmadas; 0 IAM keys)
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.AUTH_SESSION_SECRET = 'prod-transition-auth-secret-minimum-32-chars-ok';
    process.env.CSV_HMAC_SECRET = 'prod-transition-csv-hmac-secret-minimum-32-chars-ok';
    process.env.FIRESTORE_DATABASE_ID = TEST_DB_ID;
    process.env.CORS_ALLOWED_ORIGINS = 'https://copia-ug-y-us.vercel.app';
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.FIREBASE_WEB_API_KEY;
    delete process.env.FIREBASE_PROJECT_ID;

    // Sembrar datos históricos reales con la estructura exacta que producía origin/main (6c17fe0)
    // 1. Cuenta ADMIN heredada pre-vinculada en Etapa 0 (/auth_links)
    mockFs.docs.set('cuentas/admin-1-uid', {
      id: 'admin-1-uid',
      uid: 'admin-1-uid',
      personaId: null,
      username: 'admin1',
      email: 'admin1@grupo.local',
      nombre: 'Administrador 1',
      rol: 'ADMIN',
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: '2026-01-01T09:00:00.000Z',
    });
    mockFs.docs.set('auth_links/fb-admin-1-uid', {
      firebaseUid: 'fb-admin-1-uid',
      cuentaUid: 'admin-1-uid',
      personaId: null,
      fechaVinculacion: '2026-11-28T00:00:00.000Z',
    });

    // 2. Personas históricas U.S. y U.G. (Rol 1 y Rol 2)
    mockFs.docs.set('personas/pers-us-hist-1', {
      id: 'pers-us-hist-1',
      nombre: 'García U.S.',
      alias: 'GAR-US-1',
      empleo: 'ROL 2',
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      activo: true,
    });
    mockFs.docs.set('personas/pers-us-hist-2', {
      id: 'pers-us-hist-2',
      nombre: 'Martín U.S.',
      alias: 'MAR-US-2',
      empleo: 'ROL 2',
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      activo: true,
    });
    mockFs.docs.set('personas/pers-ug-rol1-hist', {
      id: 'pers-ug-rol1-hist',
      nombre: 'López Rol1 U.G.',
      alias: 'LOP-UG-1',
      empleo: 'ROL 1',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set('personas/pers-ug-rol2-hist', {
      id: 'pers-ug-rol2-hist',
      nombre: 'Sánchez Rol2 U.G.',
      alias: 'SAN-UG-2',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });

    // 3. Cuentas heredadas creadas por origin/main SIN el campo tipoServicio
    mockFs.docs.set('cuentas/legacy-us-no-unit', {
      id: 'legacy-us-no-unit',
      uid: 'legacy-us-no-unit',
      personaId: 'pers-us-hist-1',
      username: 'garciaus',
      email: 'garciaus@grupo.local',
      nombre: 'García U.S.',
      rol: 'USUARIO',
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: '2026-02-01T10:00:00.000Z',
    });
    mockFs.docs.set('cuentas/legacy-us-onboard', {
      id: 'legacy-us-onboard',
      uid: 'legacy-us-onboard',
      personaId: 'pers-us-hist-2',
      username: 'martinus',
      email: 'martinus@grupo.local',
      nombre: 'Martín U.S.',
      rol: 'USUARIO',
      activo: true,
      requiereCambioCredenciales: true,
      fechaCreacion: '2026-02-02T10:00:00.000Z',
    });
    mockFs.docs.set('cuentas/legacy-ug-rol1', {
      id: 'legacy-ug-rol1',
      uid: 'legacy-ug-rol1',
      personaId: 'pers-ug-rol1-hist',
      username: 'lopezrol1',
      email: 'lopezrol1@grupo.local',
      nombre: 'López Rol1 U.G.',
      rol: 'USUARIO',
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: '2026-02-03T10:00:00.000Z',
    });
    mockFs.docs.set('cuentas/legacy-ug-rol2', {
      id: 'legacy-ug-rol2',
      uid: 'legacy-ug-rol2',
      personaId: 'pers-ug-rol2-hist',
      username: 'sanchezrol2',
      email: 'sanchezrol2@grupo.local',
      nombre: 'Sánchez Rol2 U.G.',
      rol: 'USUARIO',
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: '2026-02-04T10:00:00.000Z',
    });

    // 4. Cuadrantes históricos de origin/main SIN tipoServicio (U.S. con configuracionUS y U.G. sin tipoServicio)
    mockFs.docs.set('cuadrantes/cuad-hist-us-2026', {
      id: 'cuad-hist-us-2026',
      nombre: 'Cuadrante US Histórico',
      fechaInicio: '2026-01-01',
      fechaFin: '2026-01-31',
      configuracionUS: { cupoMaxAusencias: 2 },
    });
    mockFs.docs.set('cuadrantes/cuad-hist-ug-2026', {
      id: 'cuad-hist-ug-2026',
      nombre: 'Cuadrante UG Histórico',
      fechaInicio: '2026-01-01',
      fechaFin: '2026-01-31',
    });

    // 5. Matrícula autorizada U.S. y ausencia U.S. históricas
    mockFs.docs.set('matriculas_autorizadas/5544KLM', {
      matriculaNormalizada: '5544KLM',
      matriculaOriginal: '5544 KLM',
      activo: true,
    });
    mockFs.docs.set('ausencias_us/aus-hist-1', {
      id: 'aus-hist-1',
      personaId: 'pers-us-hist-1',
      fechaInicio: '2026-12-01',
      fechaFin: '2026-12-02',
      estado: 'APROBADA',
      tipoAusencia: 'VACACIONES',
    });
    mockFs.docs.set('patrullas/pat-ug-hist-1', {
      id: 'pat-ug-hist-1',
      numeroSecuencial: 1,
      fecha: '2026-11-28',
      personaId: 'pers-ug-rol2-hist',
      tipoServicio: 'GUARDIA',
    });

    const fbUsersByEmail = new Map<string, { localId: string; password: string }>([
      ['admin1@grupo.local', { localId: 'fb-admin-1-uid', password: 'AdminTransition#2026!' }],
      ['martinus@grupo.local', { localId: 'fb-us-onboard-uid', password: 'OldPassTransition#2026!' }],
      ['lopezrol1@grupo.local', { localId: 'fb-ug-rol1-uid', password: 'UgRol1Pass#2026!' }],
      ['sanchezrol2@grupo.local', { localId: 'fb-ug-rol2-uid', password: 'UgRol2Pass#2026!' }],
    ]);

    const authRestFetchImpl: typeof fetch = async (input: any, init?: any) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes('accounts:signInWithPassword')) {
        const email = String(body.email || '').toLowerCase();
        const found = fbUsersByEmail.get(email);
        if (!found || found.password !== body.password) {
          return new Response(JSON.stringify({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }), {
            status: 400,
          });
        }
        const idToken = signTestFirebaseIdToken({ sub: found.localId, email });
        return new Response(
          JSON.stringify({
            localId: found.localId,
            email,
            idToken,
            refreshToken: 'mock-refresh-token',
            expiresIn: '3600',
          }),
          { status: 200 }
        );
      }
      if (url.includes('accounts:update')) {
        const idToken = String(body.idToken || '');
        const payload = JSON.parse(
          Buffer.from(idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(
            'utf8'
          )
        );
        const email = String(payload.email || '').toLowerCase();
        const found = fbUsersByEmail.get(email);
        if (!found) {
          return new Response(JSON.stringify({ error: { message: 'USER_NOT_FOUND' } }), {
            status: 400,
          });
        }
        found.password = String(body.password || found.password);
        const nowSec = Math.floor(Date.now() / 1000) + 2;
        const freshToken = signTestFirebaseIdToken({
          sub: found.localId,
          email,
          iat: nowSec,
          auth_time: nowSec,
        });
        return new Response(
          JSON.stringify({
            localId: found.localId,
            email,
            idToken: freshToken,
            refreshToken: 'mock-refresh-token-2',
            expiresIn: '3600',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: { message: 'UNHANDLED' } }), { status: 400 });
    };

    const zeroIamVerifyOptions = {
      projectId: TEST_PROJECT_ID,
      publicKeysOverride: { [TEST_KID]: rsaPublicPem },
    };

    const store = createZeroIamServerStore({
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DB_ID,
      emulatorHost: new URL(mockFs.baseUrl).host,
      idTokenVerifyOptions: zeroIamVerifyOptions,
    });

    const { app } = await createServerApp({
      enableFrontendMiddleware: false,
      store,
      zeroIamVerifyOptions,
      authRestFetchImpl,
    });

    const apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
    const apiPort = (apiServer.address() as any).port;
    const apiBase = `http://127.0.0.1:${apiPort}`;

    try {
      // ---------------------------------------------------------------------
      // T-01: Auditoría de reglas sin permisos abiertos + 503 durante ventana sin reglas nuevas
      // ---------------------------------------------------------------------
      await test('T-01: Cero permisos abiertos en firestore.rules, DB nombrada exclusiva y 503 RULES_TRANSITION_PENDING si reglas legacy siguen activas', async () => {
        const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
        const rulesSrc = fs.readFileSync(rulesPath, 'utf8');
        // Ningún permiso abierto provisional ni acceso anónimo en firestore.rules
        assert.equal(/allow\s+(read|write|get|list|create|update|delete)(\s*,\s*(read|write|get|list|create|update|delete))*\s*:\s*if\s+true\s*;/.test(rulesSrc), false);
        assert.equal(rulesSrc.includes('request.auth == null'), false);
        assert.equal(rulesSrc.includes("('configuracionUS' in data && data.configuracionUS != null)"), true);
        assert.equal(rulesSrc.includes("('destinatarioGrupo' in data"), true);

        // firebase.json apunta exclusivamente a la base nombrada (nunca default)
        const fbJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'firebase.json'), 'utf8'));
        const firestoreTargets = Array.isArray(fbJson.firestore)
          ? fbJson.firestore
          : fbJson.firestore
            ? [fbJson.firestore]
            : [];
        assert.equal(firestoreTargets.length, 1);
        assert.equal(firestoreTargets[0].database, TEST_DB_ID);
        assert.equal(firestoreTargets[0].rules, 'firestore.rules');
        assert.notEqual(firestoreTargets[0].database, '(default)');

        // Simular que las reglas antiguas (origin/main) todavía están desplegadas (403 en auth_links)
        mockFs.simulateLegacyMainRules = true;
        const adminTokenDuringLegacy = signTestFirebaseIdToken({
          sub: 'fb-admin-1-uid',
          email: 'admin1@grupo.local',
        });
        const rLoginLegacyRules = await fetch(`${apiBase}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminTokenDuringLegacy}`,
          },
          body: JSON.stringify({
            firebaseIdToken: adminTokenDuringLegacy,
          }),
        });
        assert.equal(rLoginLegacyRules.status, 503);
        const loginLegacyBody = await rLoginLegacyRules.json();
        assert.equal(loginLegacyBody.code, 'RULES_TRANSITION_PENDING');

        const rMeLegacyRules = await fetch(`${apiBase}/api/auth/me`, {
          headers: { Authorization: `Bearer ${adminTokenDuringLegacy}` },
        });
        assert.equal(rMeLegacyRules.status, 503);
        assert.equal((await rMeLegacyRules.json()).code, 'RULES_TRANSITION_PENDING');

        // Publicar/activar las reglas Zero-IAM -> transición completa
        mockFs.simulateLegacyMainRules = false;
      });

      // ---------------------------------------------------------------------
      // T-02: Bootstrap ADMIN heredado (Etapa 0 /auth_links) + normalización no destructiva
      // ---------------------------------------------------------------------
      let adminToken = '';
      await test('T-02: Bootstrap ADMIN heredado (/auth_links) + Aviso v4 + sincronización/normalización no destructiva de cuentas y cuadrantes históricos', async () => {
        const adminClientToken = signTestFirebaseIdToken({
          sub: 'fb-admin-1-uid',
          email: 'admin1@grupo.local',
        });
        const rAdminLogin = await fetch(`${apiBase}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminClientToken}`,
          },
          body: JSON.stringify({
            firebaseIdToken: adminClientToken,
          }),
        });
        assert.equal(rAdminLogin.status, 200);
        const adminLoginBody = await rAdminLogin.json();
        assert.equal(adminLoginBody.success, true);
        assert.equal(adminLoginBody.cuenta.uid, 'admin-1-uid');
        assert.equal(adminLoginBody.cuenta.rol, 'ADMIN');
        adminToken = adminLoginBody.firebaseIdToken;

        // Aceptar Aviso v4 con ADMIN heredado
        const rAdminAccept = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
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
        assert.equal(rAdminAccept.status, 201);

        // Ejecutar POST /api/admin/indices/sincronizar -> construye proyecciones y normaliza tipoServicio faltante
        const rSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(rSync.status, 200);
        const syncBody = await rSync.json();
        assert.equal(syncBody.success, true);
        assert.equal(syncBody.directorioCount, 4);
        assert.equal(syncBody.ausenciasCuposCount, 1);
        assert.equal(syncBody.cuentasNormalizadasCount, 4);
        assert.equal(syncBody.cuadrantesNormalizadosCount, 2);

        // Verificar preservación total de campos históricos y unidad correcta inferida
        const usAccount = mockFs.docs.get('cuentas/legacy-us-no-unit');
        assert.equal(usAccount?.tipoServicio, 'US');
        assert.equal(usAccount?.uid, 'legacy-us-no-unit');
        assert.equal(usAccount?.personaId, 'pers-us-hist-1');
        assert.equal(usAccount?.username, 'garciaus');

        const ugRol1Account = mockFs.docs.get('cuentas/legacy-ug-rol1');
        assert.equal(ugRol1Account?.tipoServicio, 'GUARDIA');
        assert.equal(ugRol1Account?.personaId, 'pers-ug-rol1-hist');

        const cuadUs = mockFs.docs.get('cuadrantes/cuad-hist-us-2026');
        assert.equal(cuadUs?.tipoServicio, 'US');
        assert.equal(cuadUs?.nombre, 'Cuadrante US Histórico');

        const cuadUg = mockFs.docs.get('cuadrantes/cuad-hist-ug-2026');
        assert.equal(cuadUg?.tipoServicio, 'GUARDIA');
        assert.equal(cuadUg?.nombre, 'Cuadrante UG Histórico');
      });

      // ---------------------------------------------------------------------
      // T-03: Vinculación cuenta heredada sin tipoServicio + onboarding + aislamiento U.G. <-> U.S. + bloqueo ADMIN
      // ---------------------------------------------------------------------
      await test('T-03: Vinculación de cuenta heredada sin tipoServicio, onboarding completo sin deadlock, aislamiento U.G.<->U.S. y bloqueo ADMIN', async () => {
        // Simular otra cuenta U.S. creada sin tipoServicio justo antes de vincularla
        mockFs.docs.set('cuentas/legacy-us-onboard', {
          id: 'legacy-us-onboard',
          uid: 'legacy-us-onboard',
          personaId: 'pers-us-hist-2',
          username: 'martinus',
          email: 'martinus@grupo.local',
          nombre: 'Martín U.S.',
          rol: 'USUARIO',
          activo: true,
          requiereCambioCredenciales: true,
          fechaCreacion: '2026-02-02T10:00:00.000Z',
        });

        // ADMIN vincula cuenta heredada U.S. -> auto-normaliza tipoServicio='US' conservando uid/personaId
        const rLinkUs = await fetch(`${apiBase}/api/admin/cuentas/vincular-firebase-auth`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            cuentaUid: 'legacy-us-onboard',
            firebaseUid: 'fb-us-onboard-uid',
          }),
        });
        assert.equal(rLinkUs.status, 200);
        assert.equal(mockFs.docs.get('cuentas/legacy-us-onboard')?.tipoServicio, 'US');
        assert.equal(mockFs.docs.get('cuentas/legacy-us-onboard')?.personaId, 'pers-us-hist-2');

        // Vincular también U.G. Rol 1 y U.G. Rol 2
        for (const [cuentaUid, firebaseUid] of [
          ['legacy-ug-rol1', 'fb-ug-rol1-uid'],
          ['legacy-ug-rol2', 'fb-ug-rol2-uid'],
        ]) {
          const rLinkUg = await fetch(`${apiBase}/api/admin/cuentas/vincular-firebase-auth`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${adminToken}`,
            },
            body: JSON.stringify({ cuentaUid, firebaseUid }),
          });
          assert.equal(rLinkUg.status, 200);
        }

        // Onboarding completo del usuario U.S. heredado:
        // 1) Login Zero-IAM con Firebase ID Token emitido en cliente -> requiereCambioCredenciales=true
        const usInitialToken = signTestFirebaseIdToken({
          sub: 'fb-us-onboard-uid',
          email: 'martinus@grupo.local',
        });
        const rUsLogin = await fetch(`${apiBase}/api/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${usInitialToken}`,
          },
          body: JSON.stringify({
            firebaseIdToken: usInitialToken,
          }),
        });
        assert.equal(rUsLogin.status, 200);
        const usLoginBody = await rUsLogin.json();
        assert.equal(usLoginBody.cuenta.uid, 'legacy-us-onboard');
        assert.equal(usLoginBody.cuenta.personaId, 'pers-us-hist-2');
        assert.equal(usLoginBody.cuenta.requiereCambioCredenciales, true);
        let usToken = usLoginBody.firebaseIdToken;

        // 2) Cambio obligatorio de contraseña (pre-Aviso v4)
        const rUsPass = await fetch(`${apiBase}/api/auth/change-password`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${usToken}`,
          },
          body: JSON.stringify({
            currentPassword: 'OldPassTransition#2026!',
            newPassword: 'NewStrongUsPass#2026!',
          }),
        });
        assert.equal(rUsPass.status, 200);
        const passBody = await rUsPass.json();
        usToken = passBody.firebaseIdToken || signTestFirebaseIdToken({
          sub: 'fb-us-onboard-uid',
          email: 'martinus@grupo.local',
          iat: Math.floor(Date.now() / 1000) + 5,
          auth_time: Math.floor(Date.now() / 1000) + 5,
        });

        // 3) Decisión sobre alias (pre-Aviso v4, igual que AvisoProteccionDatosModal.tsx)
        const rUsAlias = await fetch(`${apiBase}/api/perfil/alias/decision`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${usToken}`,
          },
          body: JSON.stringify({ decision: 'MANTENER', origen: 'CONSENTIMIENTO_ACCESO' }),
        });
        assert.equal(rUsAlias.status, 201);

        // 4) Aceptación Aviso v4
        const rUsAccept = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${usToken}`,
          },
          body: JSON.stringify({
            aceptado: true,
            version: PROTECCION_DATOS_AVISO_VERSION,
            textoId: PROTECCION_DATOS_TEXTO_ID,
          }),
        });
        assert.equal(rUsAccept.status, 201);

        // 5) Operativa U.S. verificada: cupo ausencias U.S. (y matrículas retiradas -> 404)
        const rMatUs = await fetch(`${apiBase}/api/matriculas/comprobar`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${usToken}`,
          },
          body: JSON.stringify({ matriculaNormalizada: '5544KLM' }),
        });
        assert.equal(rMatUs.status, 404);

        const rAusUs = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
          headers: { Authorization: `Bearer ${usToken}` },
        });
        assert.equal(rAusUs.status, 200);

        // 6) Usuarios U.G. Rol 1 y Rol 2 aceptan Aviso v4 y comprueban aislamiento estricto frente a U.S. y ADMIN
        for (const [fbUid, email] of [
          ['fb-ug-rol1-uid', 'lopezrol1@grupo.local'],
          ['fb-ug-rol2-uid', 'sanchezrol2@grupo.local'],
        ]) {
          const ugClientToken = signTestFirebaseIdToken({ sub: fbUid, email });
          const rUgLogin = await fetch(`${apiBase}/api/auth/login`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${ugClientToken}`,
            },
            body: JSON.stringify({ firebaseIdToken: ugClientToken }),
          });
          assert.equal(rUgLogin.status, 200);
          const ugToken = (await rUgLogin.json()).firebaseIdToken;

          const rUgAccept = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${ugToken}`,
            },
            body: JSON.stringify({
              aceptado: true,
              version: PROTECCION_DATOS_AVISO_VERSION,
              textoId: PROTECCION_DATOS_TEXTO_ID,
            }),
          });
          assert.equal(rUgAccept.status, 201);

          // U.G. bloqueado 403 en endpoints exclusivos de U.S. (y matrículas retiradas -> 404)
          const rUgMat = await fetch(`${apiBase}/api/matriculas/comprobar`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${ugToken}`,
            },
            body: JSON.stringify({ matriculaNormalizada: '5544KLM' }),
          });
          assert.equal(rUgMat.status, 404);

          const rUgAusUs = await fetch(`${apiBase}/api/ausencias-us/resumen-operativo`, {
            headers: { Authorization: `Bearer ${ugToken}` },
          });
          assert.equal(rUgAusUs.status, 403);

          // U.G. bloqueado 403 en rutas ADMIN
          const rUgAdminSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ugToken}` },
          });
          assert.equal(rUgAdminSync.status, 403);
        }

        // 7) U.S. también bloqueado 403 en rutas ADMIN
        const rUsAdminSync = await fetch(`${apiBase}/api/admin/indices/sincronizar`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${usToken}` },
        });
        assert.equal(rUsAdminSync.status, 403);

        const rUsAdminLink = await fetch(`${apiBase}/api/admin/cuentas/vincular-firebase-auth`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${usToken}`,
          },
          body: JSON.stringify({ cuentaUid: 'admin-1-uid', firebaseUid: 'fb-hijack' }),
        });
        assert.equal(rUsAdminLink.status, 403);
      });

      // ---------------------------------------------------------------------
      // T-04: Integridad SHA-256 obligatoria en respaldos y restauraciones (U.G. y U.S.)
      // ---------------------------------------------------------------------
      await test('T-04: Integridad SHA-256 y restauración REST pausada sin escrituras', async () => {
        const datosUS = {
          cuadrantes: [
            {
              id: 'cuad-us-restored-1',
              nombre: 'Cuadrante US Restaurado',
              tipoServicio: 'US',
              fechaInicio: '2026-12-01',
              fechaFin: '2026-12-31',
              servicios: [],
            },
          ],
          ausenciasIncidencias: [
            {
              id: 'aus-us-restored-1',
              personaId: 'pers-us-hist-1',
              estado: 'APROBADA',
              fechaInicio: '2026-12-10',
              fechaFin: '2026-12-11',
            },
          ],
          patrullas: [],
          solicitudesCambio: [],
          compensacionesImaginarias: [],
          personas: [
            {
              id: 'pers-us-hist-1',
              nombre: 'García U.S.',
              alias: 'GAR-US-1',
              empleo: 'ROL 2',
              grupo: 'US_SEGURIDAD',
              tipoServicio: 'US',
              activo: true,
            },
          ],
        };
        const shaUS = computeBackupPayloadSha256(datosUS);
        mockFs.docs.set('respaldos_sistema/bkp-transition-us-ok', {
          id: 'bkp-transition-us-ok',
          tipoServicio: 'US',
          tipo: 'MANUAL',
          almacenamiento: 'INLINE',
          fechaCreacion: '2026-11-28T01:00:00.000Z',
          checksumSha256: shaUS,
          datos: datosUS,
        });

        // La integridad es válida, pero REST no restaura sin aislamiento distribuido.
        const rRestoreUs = await fetch(`${apiBase}/api/admin/respaldos/restaurar`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            backupId: 'bkp-transition-us-ok',
            tipoServicio: 'US',
          }),
        });
        assert.deepEqual(validateInlineBackupIntegrity('bkp-transition-us-ok', { datos: datosUS, checksumSha256: shaUS }), datosUS);
        assert.equal(rRestoreUs.status, 503);
        assert.equal((await rRestoreUs.json()).code, 'RESTAURACION_NO_DISPONIBLE');
        assert.equal(mockFs.deleteCalls.length, 0);
        assert.ok(mockFs.docs.get('patrullas/pat-ug-hist-1'));
        assert.equal(mockFs.docs.has('cuadrantes/cuad-us-restored-1'), false);

        // Se comprueba la misma política para U.G.
        const datosUG = {
          cuadrantes: [
            {
              id: 'cuad-ug-restored-1',
              nombre: 'Cuadrante UG Restaurado',
              tipoServicio: 'GUARDIA',
              fechaInicio: '2026-12-01',
              fechaFin: '2026-12-31',
              servicios: [],
            },
          ],
          ausenciasIncidencias: [],
          patrullas: [
            {
              id: 'pat-ug-restored-1',
              numeroSecuencial: 2,
              fecha: '2026-12-05',
              personaId: 'pers-ug-rol2-hist',
              tipoServicio: 'GUARDIA',
            },
          ],
          solicitudesCambio: [],
          compensacionesImaginarias: [],
          personas: [
            {
              id: 'pers-ug-rol2-hist',
              nombre: 'Sánchez Rol2 U.G.',
              alias: 'SAN-UG-2',
              empleo: 'ROL 2',
              grupo: 'U.G.',
              tipoServicio: 'GUARDIA',
              activo: true,
            },
          ],
        };
        const shaUG = computeBackupPayloadSha256(datosUG);
        mockFs.docs.set('respaldos_sistema/bkp-transition-ug-ok', {
          id: 'bkp-transition-ug-ok',
          tipoServicio: 'GUARDIA',
          tipo: 'MANUAL',
          almacenamiento: 'INLINE',
          fechaCreacion: '2026-11-28T01:02:00.000Z',
          checksumSha256: shaUG,
          datos: datosUG,
        });

        const rRestoreUg = await fetch(`${apiBase}/api/admin/respaldos/restaurar`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            backupId: 'bkp-transition-ug-ok',
            tipoServicio: 'GUARDIA',
          }),
        });
        assert.deepEqual(validateInlineBackupIntegrity('bkp-transition-ug-ok', { datos: datosUG, checksumSha256: shaUG }), datosUG);
        assert.equal(rRestoreUg.status, 503);
        assert.equal((await rRestoreUg.json()).code, 'RESTAURACION_NO_DISPONIBLE');
        assert.equal(mockFs.deleteCalls.length, 0);
        assert.equal(mockFs.docs.has('patrullas/pat-ug-restored-1'), false);

        // El verificador detecta la manipulación; la restauración sigue pausada.
        const datosTampered = {
          ...datosUS,
          cuadrantes: [
            {
              id: 'cuad-us-tampered-999',
              nombre: 'Alterado',
              tipoServicio: 'US',
              fechaInicio: '2026-12-01',
              fechaFin: '2026-12-31',
              servicios: [],
            },
          ],
        };
        mockFs.docs.set('respaldos_sistema/bkp-transition-tampered', {
          id: 'bkp-transition-tampered',
          tipoServicio: 'US',
          tipo: 'MANUAL',
          almacenamiento: 'INLINE',
          fechaCreacion: '2026-11-28T01:05:00.000Z',
          checksumSha256: shaUS, // Hash del payload original != payload manipulado
          datos: datosTampered,
        });

        const rTampered = await fetch(`${apiBase}/api/admin/respaldos/restaurar`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            backupId: 'bkp-transition-tampered',
            tipoServicio: 'US',
          }),
        });
        assert.throws(() => validateInlineBackupIntegrity('bkp-transition-tampered', { datos: datosTampered, checksumSha256: shaUS }));
        assert.equal(rTampered.status, 503);
        assert.equal((await rTampered.json()).code, 'RESTAURACION_NO_DISPONIBLE');
        assert.equal(mockFs.docs.has('cuadrantes/cuad-us-tampered-999'), false);
        assert.equal(mockFs.deleteCalls.length, 0);
      });
    } finally {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  } finally {
    await mockFs.close();
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
  }

  console.log(`\nResultado Suite Transición 72421: ${passed} PASS, ${failed} FAIL.`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Error fatal en transitionCompatibilitySuite:', err);
  process.exit(1);
});

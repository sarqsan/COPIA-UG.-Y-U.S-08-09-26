// Huella de reglas actualizada tras restringir la cola de sincronización U.S. a ADMIN.
/**
 * Suite integral Fase 2 (Opción A — 100% Zero-IAM / Firebase Spark 0 €)
 *
 * Verifica de forma independiente los 3 colectivos obligatorios y todos los casos límite:
 *  - BLOQUE A: Grupo ADMIN (ADMIN 1 con sesión Google -> fix falso positivo -> activación ordinaria -> re-login;
 *              ADMIN 2 histórico -> activación temporal -> cambio obligatorio -> re-login -> permisos ADMIN).
 *  - BLOQUE B: Grupo ROL 1 (U.G. y U.S., sin Google: activación, primer login con cambio obligatorio,
 *              re-login con clave personal, permisos exactos, clave incorrecta, cuenta desactivada).
 *  - BLOQUE C: Grupo ROL 2 (U.G. y U.S., cuentas independientes sin Google: activación en lote controlado
 *              con aislamiento de incidentes, primer login independiente, cambio obligatorio, re-login,
 *              aislamiento entre cuentas/unidades y alta nueva operativa Zero-IAM).
 *  - BLOQUE D: Casos límite y protección de temporales (EMAIL_EXISTS sin auto-borrado, vinculación con clave
 *              conocida, conflicto de vínculo a otra cuenta, usuario no vinculado, olvido de contraseña,
 *              bloqueo de cambio silencioso de username, unificación @grupo.local, 0 temporales persistidas
 *              ni en logs/URLs, integridad intacta de firestore.rules y Aviso v4).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { createServerApp } from '../server';
import {
  decodeFirestoreFields,
  decodeFirestoreValue,
  encodeFirestoreFields,
} from '../server/firestoreRestClient';
import { createZeroIamServerStore } from './helpers/legacyZeroIamStore';
import {
  activarAccesoCuentaAdmin,
  activarAccesoLoteAdmin,
  changePasswordViaServer,
  loginViaServer,
  obtenerEstadoAuthCuentasAdmin,
  provisionarCuentaZeroIamAdmin,
  setAuthSessionToken,
  type FirebaseClientAuthAdapter,
  type FirebaseClientPasswordChangeAdapter,
} from '../src/services/authClientService';
import {
  buildCanonicalTechnicalEmail,
  buildCanonicalTechnicalEmailForAccount,
  CANONICAL_TECHNICAL_AUTH_DOMAIN,
  hasLegacyTechnicalEmailFormat,
  isCanonicalTechnicalEmailForAccount,
  isExternalOrGoogleAuthSession,
  normalizeAccountUsername,
  resolveHistoricalAccountUsername,
  resolveLoginTechnicalIdentifier,
} from '../src/utils/authIdentifierHelper';
import { getCredencialesParaPersona } from '../src/utils/credencialesHelper';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso';

const TEST_PROJECT_ID = 'startup-sanctuary-sln7n';
const TEST_DB_ID = 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13';
const TEST_KID = 'phase2-zero-iam-kid';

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

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const { privateKey: rsaPrivateKey, publicKey: rsaPublicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const rsaPublicPem = rsaPublicKey.export({ type: 'spki', format: 'pem' }).toString();

function signTestFirebaseIdToken(params: {
  sub: string;
  email: string;
  signInProvider?: string;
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
    email: params.email,
    email_verified: true,
    firebase: { sign_in_provider: params.signInProvider || 'password' },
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

// ---------------------------------------------------------------------------
// Simulador fiel de Firebase Auth (Identity Toolkit REST + Firebase Client SDK)
// ---------------------------------------------------------------------------
interface FakeFirebaseAuthUser {
  localId: string;
  email: string;
  password?: string;
  provider: 'password' | 'google.com';
  disabled?: boolean;
}

class FakeFirebaseAuthDirectory {
  usersByEmail = new Map<string, FakeFirebaseAuthUser>();
  usersByUid = new Map<string, FakeFirebaseAuthUser>();
  private seq = 1;

  currentSession: { uid: string; email: string; provider: 'password' | 'google.com' } | null = null;
  updatePasswordCalls: Array<{ uid: string; email: string; provider: string }> = [];
  signOutCalls = 0;

  seedUser(user: FakeFirebaseAuthUser): FakeFirebaseAuthUser {
    const key = user.email.trim().toLowerCase();
    const record: FakeFirebaseAuthUser = { ...user, email: key };
    this.usersByEmail.set(key, record);
    this.usersByUid.set(record.localId, record);
    return record;
  }

  signUpEmailPassword(
    email: string,
    password: string
  ): { localId: string; email: string; idToken: string } {
    const key = email.trim().toLowerCase();
    if (this.usersByEmail.has(key)) {
      const err: any = new Error('EMAIL_EXISTS');
      err.code = 'EMAIL_EXISTS';
      throw err;
    }
    const localId = `fb-pwd-created-${this.seq++}`;
    const record: FakeFirebaseAuthUser = {
      localId,
      email: key,
      password,
      provider: 'password',
    };
    this.usersByEmail.set(key, record);
    this.usersByUid.set(localId, record);
    return { localId, email: key, idToken: this.issueTokenForUser(record) };
  }

  signInEmailPassword(
    email: string,
    password: string
  ): { localId: string; email: string; idToken: string } {
    const key = email.trim().toLowerCase();
    const rec = this.usersByEmail.get(key);
    if (!rec || rec.provider !== 'password' || rec.password !== password) {
      const err: any = new Error('INVALID_LOGIN_CREDENTIALS');
      err.code = 'INVALID_LOGIN_CREDENTIALS';
      throw err;
    }
    if (rec.disabled) {
      const err: any = new Error('USER_DISABLED');
      err.code = 'USER_DISABLED';
      throw err;
    }
    return { localId: rec.localId, email: rec.email, idToken: this.issueTokenForUser(rec, 2) };
  }

  issueTokenForUser(rec: FakeFirebaseAuthUser, offsetSec = 0): string {
    const nowSec = Math.floor(Date.now() / 1000) + offsetSec;
    return signTestFirebaseIdToken({
      sub: rec.localId,
      email: rec.email,
      signInProvider: rec.provider,
      iat: nowSec,
      auth_time: nowSec,
      exp: nowSec + 3600,
    });
  }

  buildClientAuthAdapter(): FirebaseClientAuthAdapter {
    return {
      signInWithEmailAndPassword: async (technicalId: string, password: string) => {
        try {
          const res = this.signInEmailPassword(technicalId, password);
          this.currentSession = { uid: res.localId, email: res.email, provider: 'password' };
          return {
            getIdToken: async () => res.idToken,
          };
        } catch (err: any) {
          const clientErr: any = new Error(err?.message || 'auth/invalid-credential');
          clientErr.code =
            err?.code === 'USER_DISABLED' ? 'auth/user-disabled' : 'auth/invalid-credential';
          throw clientErr;
        }
      },
      signOut: async () => {
        this.signOutCalls += 1;
        this.currentSession = null;
      },
    };
  }

  buildPasswordChangeAdapter(): FirebaseClientPasswordChangeAdapter {
    return {
      getCurrentUserIdentifier: () => this.currentSession?.email || null,
      getCurrentSignInProvider: () => this.currentSession?.provider || null,
      reauthenticate: async (currentPassword: string) => {
        if (!this.currentSession) {
          const err: any = new Error('No current user');
          err.code = 'auth/no-current-user';
          throw err;
        }
        const rec = this.usersByUid.get(this.currentSession.uid);
        if (!rec || rec.provider !== 'password' || rec.password !== currentPassword) {
          const err: any = new Error('auth/wrong-password');
          err.code = 'auth/wrong-password';
          throw err;
        }
      },
      updatePasswordAndRefreshToken: async (newPassword: string) => {
        if (!this.currentSession) {
          const err: any = new Error('No current user');
          err.code = 'auth/no-current-user';
          throw err;
        }
        const rec = this.usersByUid.get(this.currentSession.uid);
        if (!rec) {
          const err: any = new Error('User not found');
          err.code = 'auth/user-not-found';
          throw err;
        }
        this.updatePasswordCalls.push({
          uid: rec.localId,
          email: rec.email,
          provider: rec.provider,
        });
        rec.password = newPassword;
        return this.issueTokenForUser(rec, 2);
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Simulador fiel de Firestore REST v1
// ---------------------------------------------------------------------------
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
        res.end(JSON.stringify({ transaction: base64UrlEncode(`tx-${Date.now()}`) }));
        return;
      }

      if (req.method === 'POST' && pathname === `${docPrefix}:rollback`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }

      if (req.method === 'POST' && pathname === `${docPrefix}:commit`) {
        const body = await readJsonBody(req);
        for (const w of Array.isArray(body.writes) ? body.writes : []) {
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
        res.end(JSON.stringify({ writeResults: [] }));
        return;
      }

      if (req.method === 'POST' && pathname.endsWith(':runQuery')) {
        const body = await readJsonBody(req);
        const sq = body.structuredQuery || {};
        const collectionId = sq.from?.[0]?.collectionId;
        const parentRel = pathname
          .slice(docPrefix.length)
          .replace(/:runQuery$/, '')
          .replace(/^\/+/, '');
        const results: any[] = [];
        for (const [rel, data] of docs.entries()) {
          const parts = rel.split('/');
          const docCol = parts.slice(0, -1).join('/');
          const expectedCol = parentRel ? `${parentRel}/${collectionId}` : collectionId;
          if (docCol !== expectedCol) continue;
          if (!evalFilter(data, sq.where)) continue;
          results.push({ document: formatDoc(rel, data) });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(results));
        return;
      }

      if (!pathname.startsWith(`${docPrefix}/`)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'NOT_FOUND' } }));
        return;
      }

      const relPath = pathname.slice(docPrefix.length + 1);
      const segments = relPath.split('/').filter(Boolean);

      if (req.method === 'GET') {
        if (segments.length % 2 === 1) {
          const prefix = `${relPath}/`;
          const list: any[] = [];
          for (const [k, v] of docs.entries()) {
            if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
              list.push(formatDoc(k, v));
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ documents: list }));
          return;
        }
        const doc = docs.get(relPath);
        if (!doc) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(relPath, doc)));
        return;
      }

      if (req.method === 'POST' && segments.length % 2 === 1) {
        const docId = urlObj.searchParams.get('documentId') || `auto-${Date.now()}`;
        const fullRel = `${relPath}/${docId}`;
        if (docs.has(fullRel)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS', message: 'Exists' } }));
          return;
        }
        const body = await readJsonBody(req);
        const data = decodeFirestoreFields(body.fields || {});
        docs.set(fullRel, data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(fullRel, data)));
        return;
      }

      if (req.method === 'PATCH' && segments.length % 2 === 0) {
        const body = await readJsonBody(req);
        const incoming = decodeFirestoreFields(body.fields || {});
        const existsParam = urlObj.searchParams.get('currentDocument.exists');
        const prev = docs.get(relPath);
        if (existsParam === 'false' && prev) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 409, status: 'ALREADY_EXISTS', message: 'Exists' } }));
          return;
        }
        if (existsParam === 'true' && !prev) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }));
          return;
        }
        const fieldPaths = urlObj.searchParams.getAll('updateMask.fieldPaths');
        if (fieldPaths.length > 0 && prev) {
          const merged = { ...prev };
          for (const fp of fieldPaths) {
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

      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 405, message: 'Method not allowed' } }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Error' } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  return {
    docs,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function assertNoSecretInFirestoreOrLogs(
  secret: string,
  docs: Map<string, Record<string, any>>,
  capturedLogs: string[]
) {
  assert.ok(secret && secret.length >= 12, 'La clave temporal debe tener alta entropía');
  for (const [docPath, data] of docs.entries()) {
    const serialized = JSON.stringify(data);
    assert.equal(
      serialized.includes(secret),
      false,
      `FUGA CRÍTICA: contraseña temporal encontrada en Firestore (${docPath})`
    );
  }
  for (const line of capturedLogs) {
    assert.equal(
      line.includes(secret),
      false,
      'FUGA CRÍTICA: contraseña temporal encontrada en logs del servidor'
    );
  }
}

async function run() {
  console.log('\n============================================================================');
  console.log(' SUITE INTEGRAL FASE 2 (OPCIÓN A — ZERO-IAM / FIREBASE SPARK 0 €)');
  console.log(' Grupos independientes: ADMIN (1 y 2), ROL 1, ROL 2 + Casos límite');
  console.log('============================================================================\n');

  const prevNodeEnv = process.env.NODE_ENV;
  const prevApiKey = process.env.FIREBASE_WEB_API_KEY;
  process.env.NODE_ENV = 'test';
  process.env.FIREBASE_WEB_API_KEY = 'fake-web-api-key-phase2';

  const mockFs = await startMockFirestoreRest();
  const fakeAuth = new FakeFirebaseAuthDirectory();
  const capturedLogs: string[] = [];

  const origConsoleLog = console.log;
  const origConsoleWarn = console.warn;
  const origConsoleError = console.error;

  const startCapture = () => {
    capturedLogs.length = 0;
    console.log = (...args: any[]) => {
      capturedLogs.push(args.map((a) => String(a)).join(' '));
      origConsoleLog(...args);
    };
    console.warn = (...args: any[]) => {
      capturedLogs.push(args.map((a) => String(a)).join(' '));
      origConsoleWarn(...args);
    };
    console.error = (...args: any[]) => {
      capturedLogs.push(args.map((a) => String(a)).join(' '));
      origConsoleError(...args);
    };
  };
  const stopCapture = () => {
    console.log = origConsoleLog;
    console.warn = origConsoleWarn;
    console.error = origConsoleError;
  };

  const realFetch = globalThis.fetch.bind(globalThis);
  let appBaseUrl = '';

  const customFetch: typeof globalThis.fetch = async (input: any, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input?.url || String(input);

    if (rawUrl.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:signUp')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      try {
        const created = fakeAuth.signUpEmailPassword(body.email, body.password);
        return new Response(
          JSON.stringify({
            idToken: created.idToken,
            refreshToken: `refresh-${created.localId}`,
            expiresIn: '3600',
            localId: created.localId,
            email: created.email,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      } catch (err: any) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: err?.code || 'EMAIL_EXISTS' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    if (rawUrl.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      try {
        const signed = fakeAuth.signInEmailPassword(body.email, body.password);
        return new Response(
          JSON.stringify({
            idToken: signed.idToken,
            refreshToken: `refresh-${signed.localId}`,
            expiresIn: '3600',
            localId: signed.localId,
            email: signed.email,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      } catch (err: any) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: err?.code || 'INVALID_LOGIN_CREDENTIALS' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    if (rawUrl.startsWith('/')) {
      return realFetch(`${appBaseUrl}${rawUrl}`, init);
    }

    return realFetch(input, init);
  };

  (globalThis as any).fetch = customFetch;

  const seedHistoricalState = () => {
    mockFs.docs.clear();
    fakeAuth.usersByEmail.clear();
    fakeAuth.usersByUid.clear();
    fakeAuth.currentSession = null;
    fakeAuth.updatePasswordCalls = [];
    fakeAuth.signOutCalls = 0;

    const acceptV4 = (uid: string) => {
      mockFs.docs.set(`aceptaciones_proteccion_datos/${uid}`, {
        uid,
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-11-28T09:00:00.000Z',
      });
    };

    // --- ADMIN 1 (solo Google vinculado inicialmente; sin identidad admin1@grupo.local todavía) ---
    mockFs.docs.set('cuentas/admin-1-uid', {
      uid: 'admin-1-uid',
      username: 'Admin1',
      email: 'admin1@grupo.local',
      rol: 'ADMIN',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'ADMIN 1',
    });
    const admin1Google = fakeAuth.seedUser({
      localId: 'fb-google-admin-1',
      email: 'admin1.personal@gmail.com',
      provider: 'google.com',
    });
    mockFs.docs.set(`auth_links/${admin1Google.localId}`, {
      firebaseUid: admin1Google.localId,
      cuentaUid: 'admin-1-uid',
      email: admin1Google.email,
      authMethod: 'GOOGLE_RECOVERY',
    });
    acceptV4('admin-1-uid');

    // --- ADMIN 2 histórico (pendiente de activación ordinaria, dominio legacy) ---
    mockFs.docs.set('cuentas/admin-2-uid', {
      uid: 'admin-2-uid',
      username: 'Admin2',
      email: 'admin2@portal.local',
      rol: 'ADMIN',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'ADMIN 2',
    });
    acceptV4('admin-2-uid');

    // --- ROL 1 U.G. histórico (username con punto y dominio legacy) ---
    mockFs.docs.set('personas/per-rol1-ug', {
      id: 'per-rol1-ug',
      nombre: 'ROL 1 U.G. TEST',
      alias: 'ROL 1 U.G.',
      empleo: 'ROL 1',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set('cuentas/cta-rol1-ug', {
      uid: 'cta-rol1-ug',
      personaId: 'per-rol1-ug',
      username: 'ROL1.UNO',
      email: 'rol1.uno@portal.local',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'ROL 1 U.G.',
    });
    acceptV4('cta-rol1-ug');

    // --- ROL 1 U.S. histórico desactivado ---
    mockFs.docs.set('personas/per-rol1-us-disabled', {
      id: 'per-rol1-us-disabled',
      nombre: 'ROL 1 U.S. BAJA',
      alias: 'ROL 1 BAJA',
      empleo: 'ROL 1',
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      activo: false,
    });
    mockFs.docs.set('cuentas/cta-rol1-disabled', {
      uid: 'cta-rol1-disabled',
      personaId: 'per-rol1-us-disabled',
      username: 'ROL1.BAJA',
      email: 'rol1.baja@grupo.local',
      rol: 'USUARIO',
      tipoServicio: 'US',
      activo: false,
      requiereCambioCredenciales: false,
    });

    // --- ROL 2 cuentas independientes (2 en U.G., 1 en U.S., 1 con colisión EMAIL_EXISTS) ---
    mockFs.docs.set('personas/per-rol2-ug-1', {
      id: 'per-rol2-ug-1',
      nombre: 'ROL 2 UG UNO',
      alias: 'DELTA 1',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set('cuentas/cta-rol2-ug-1', {
      uid: 'cta-rol2-ug-1',
      personaId: 'per-rol2-ug-1',
      username: 'DELTA1',
      email: 'delta1@grupo.local',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'DELTA 1',
    });
    acceptV4('cta-rol2-ug-1');

    mockFs.docs.set('personas/per-rol2-ug-2', {
      id: 'per-rol2-ug-2',
      nombre: 'ROL 2 UG DOS',
      alias: 'DELTA 2',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set('cuentas/cta-rol2-ug-2', {
      uid: 'cta-rol2-ug-2',
      personaId: 'per-rol2-ug-2',
      username: 'DELTA2',
      email: 'delta2@portal.local',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'DELTA 2',
    });
    acceptV4('cta-rol2-ug-2');

    mockFs.docs.set('personas/per-rol2-us-1', {
      id: 'per-rol2-us-1',
      nombre: 'ROL 2 US UNO',
      alias: 'SIERRA 1',
      empleo: 'ROL 2',
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      activo: true,
    });
    mockFs.docs.set('cuentas/cta-rol2-us-1', {
      uid: 'cta-rol2-us-1',
      personaId: 'per-rol2-us-1',
      username: 'SIERRA1',
      email: 'sierra1@grupo.local',
      rol: 'USUARIO',
      tipoServicio: 'US',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'SIERRA 1',
    });
    acceptV4('cta-rol2-us-1');

    // Cuenta Rol 2 cuyo email técnico ya existe en Firebase Auth (colisión EMAIL_EXISTS)
    mockFs.docs.set('personas/per-rol2-collision', {
      id: 'per-rol2-collision',
      nombre: 'ROL 2 COLISION',
      alias: 'COLISION 1',
      empleo: 'ROL 2',
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set('cuentas/cta-rol2-collision', {
      uid: 'cta-rol2-collision',
      personaId: 'per-rol2-collision',
      username: 'COLISION1',
      email: 'colision1@grupo.local',
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      alias: 'COLISION 1',
    });
    acceptV4('cta-rol2-collision');
    fakeAuth.seedUser({
      localId: 'fb-preexisting-colision1',
      email: 'colision1@grupo.local',
      password: 'ClavePreexistente#2026',
      provider: 'password',
    });

    // Persona Rol 2 para alta nueva operativa Zero-IAM
    mockFs.docs.set('personas/per-rol2-nueva', {
      id: 'per-rol2-nueva',
      nombre: 'ROL 2 NUEVA ALTA',
      alias: 'NOVA 2',
      empleo: 'ROL 2',
      grupo: 'US_SEGURIDAD',
      tipoServicio: 'US',
      activo: true,
    });
  };

  seedHistoricalState();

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

  const privilegedLookupStub = {
    mode: 'admin-sdk' as const,
    async lookupAuthIdentities(request: { emails?: string[]; uids?: string[] }) {
      const found = new Map<string, any>();
      const emails = new Set((request.emails || []).map((e) => String(e || '').trim().toLowerCase()));
      const uids = new Set((request.uids || []).map((u) => String(u || '').trim()));
      for (const user of fakeAuth.usersByUid.values()) {
        if (!emails.has(user.email.toLowerCase()) && !uids.has(user.localId)) continue;
        found.set(user.localId, {
          uid: user.localId,
          email: user.email,
          disabled: user.disabled === true,
          providerIds: [user.provider],
          hasPassword: user.provider === 'password',
        });
      }
      return {
        ok: true,
        verified: true,
        source: 'admin-sdk' as const,
        identities: Array.from(found.values()),
        hasProviderData: true,
      };
    },
    async setPasswordForExistingIdentity() {
      throw new Error('no usado por esta suite');
    },
  };
  const { app } = await createServerApp({
    enableFrontendMiddleware: false,
    disableRateLimit: true,
    store: zeroIamStore,
    zeroIamVerifyOptions,
    privilegedPasswordService: privilegedLookupStub,
  });

  const appServer = http.createServer(app);
  await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  const appAddr = appServer.address() as any;
  appBaseUrl = `http://127.0.0.1:${appAddr.port}`;

  const clientAuthAdapter = fakeAuth.buildClientAuthAdapter();
  const passwordChangeAdapter = fakeAuth.buildPasswordChangeAdapter();

  try {
    startCapture();

    // =========================================================================
    // BLOQUE A: GRUPO ADMIN (ADMIN 1 y ADMIN 2)
    // =========================================================================
    console.log('--- BLOQUE A: GRUPO ADMIN (ADMIN 1 y ADMIN 2) ---');

    let admin1OrdinaryToken = '';

    await test('A-01: ADMIN 1 vía Google rechaza cambio falso positivo, activa admin1@grupo.local preservando vínculo Google y re-inicia sesión sin Google', async () => {
      const admin1GoogleUser = fakeAuth.usersByUid.get('fb-google-admin-1')!;
      const googleToken = fakeAuth.issueTokenForUser(admin1GoogleUser);
      fakeAuth.currentSession = {
        uid: admin1GoogleUser.localId,
        email: admin1GoogleUser.email,
        provider: 'google.com',
      };

      const loginResp = await httpJson(appBaseUrl, 'POST', '/api/auth/login', {}, {
        firebaseIdToken: googleToken,
      });
      assert.equal(loginResp.status, 200);
      assert.equal(loginResp.json.cuenta.uid, 'admin-1-uid');
      assert.equal(loginResp.json.cuenta.rol, 'ADMIN');
      assert.equal(loginResp.json.authSessionInfo?.isGoogleRecoverySession, true);
      assert.equal(loginResp.json.authSessionInfo?.isCanonicalPasswordIdentity, false);
      assert.equal(loginResp.json.authSessionInfo?.signInProvider, 'google.com');

      setAuthSessionToken(googleToken);

      // 1. Servidor rechaza /api/auth/change-password desde sesión Google (cero falsos positivos)
      const directChange = await httpJson(
        appBaseUrl,
        'POST',
        '/api/auth/change-password',
        { Authorization: `Bearer ${googleToken}` },
        { passwordUpdatedInClient: true }
      );
      assert.equal(directChange.status, 409);
      assert.equal(directChange.json.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');

      // 2. Cliente changePasswordViaServer bloquea ANTES de invocar updatePassword sobre Gmail
      const updateCallsBefore = fakeAuth.updatePasswordCalls.length;
      const clientChange = await changePasswordViaServer({
        currentPassword: 'Cualquiera#2026',
        newPassword: 'NuevaAdmin1#2026!',
        expectedUsername: 'Admin1',
        clientPasswordAdapter: passwordChangeAdapter,
      });
      assert.equal(clientChange.success, false);
      assert.equal(clientChange.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');
      assert.equal(
        fakeAuth.updatePasswordCalls.length,
        updateCallsBefore,
        'Jamás debe invocar updatePassword sobre la sesión Google/Gmail'
      );

      // 3. Diagnóstico en panel de cuentas
      const estadoAntes = await obtenerEstadoAuthCuentasAdmin();
      assert.equal(estadoAntes.success, true, `estado-auth falló: ${estadoAntes.error}`);
      const admin1EstadoAntes = estadoAntes.cuentas!.find((c) => c.cuentaUid === 'admin-1-uid')!;
      assert.equal(admin1EstadoAntes.hasGoogleRecoveryLink, true);
      assert.equal(admin1EstadoAntes.passwordLinks.length, 0);
      assert.equal(admin1EstadoAntes.passwordAuthStatus, 'PENDING');

      // 4. ADMIN 1 activa su contraseña ordinaria (ADMIN_SELF_PASSWORD)
      const admin1StrongPwd = 'ClaveMaestraOperativa#2026!';
      const actRes = await activarAccesoCuentaAdmin({
        cuentaUid: 'admin-1-uid',
        mode: 'ADMIN_SELF_PASSWORD',
        newPassword: admin1StrongPwd,
      });
      assert.equal(actRes.success, true, `Activación ADMIN 1 falló: ${actRes.error}`);
      assert.equal(actRes.canonicalEmail, 'admin1@grupo.local');
      assert.equal(actRes.requiereCambioCredenciales, false);
      assert.equal(actRes.temporaryPassword, undefined, 'ADMIN_SELF_PASSWORD no emite temporal');
      assert.equal(actRes.preservedGoogleRecovery, true);
      assertNoSecretInFirestoreOrLogs(admin1StrongPwd, mockFs.docs, capturedLogs);

      // Preserva vínculo Google + crea vínculo PASSWORD_CANONICAL hacia el mismo admin-1-uid
      assert.ok(mockFs.docs.get('auth_links/fb-google-admin-1'), 'El vínculo Google provisional debe conservarse');
      const pwdLinkEntry = Array.from(mockFs.docs.entries()).find(
        ([k, v]) =>
          k.startsWith('auth_links/') &&
          v.cuentaUid === 'admin-1-uid' &&
          v.authMethod === 'PASSWORD_LOCAL'
      );
      assert.ok(pwdLinkEntry, 'Debe crearse /auth_links PASSWORD_LOCAL para admin-1-uid');
      assert.equal(pwdLinkEntry![1].technicalEmail, 'admin1@grupo.local');

      // 5. Logout y re-login de ADMIN 1 EXCLUSIVAMENTE con usuario "Admin1" + contraseña ordinaria (sin Google)
      setAuthSessionToken(null);
      await clientAuthAdapter.signOut();

      const ordinaryLogin = await loginViaServer({
        identifier: 'Admin1',
        password: admin1StrongPwd,
        clientAuthAdapter,
      });
      assert.equal(ordinaryLogin.success, true, `Login ordinario ADMIN 1 falló: ${ordinaryLogin.error}`);
      assert.equal(ordinaryLogin.cuenta?.uid, 'admin-1-uid');
      assert.equal(ordinaryLogin.cuenta?.rol, 'ADMIN');
      assert.equal(ordinaryLogin.authSessionInfo?.isGoogleRecoverySession, false);
      assert.equal(ordinaryLogin.authSessionInfo?.isCanonicalPasswordIdentity, true);
      assert.ok(ordinaryLogin.sessionToken);
      admin1OrdinaryToken = ordinaryLogin.sessionToken!;

      const estadoDespues = await obtenerEstadoAuthCuentasAdmin();
      const admin1EstadoDespues = estadoDespues.cuentas!.find((c) => c.cuentaUid === 'admin-1-uid')!;
      assert.equal(admin1EstadoDespues.passwordLinks.length, 1);
      assert.equal(admin1EstadoDespues.hasGoogleRecoveryLink, true);
      assert.equal(admin1EstadoDespues.passwordAuthStatus, 'ACTIVE');
    });

    await test('A-02: ADMIN 2 histórico -> acceso inicial -> cambio voluntario -> re-login ADMIN', async () => {
      setAuthSessionToken(admin1OrdinaryToken);

      const actAdmin2 = await activarAccesoCuentaAdmin({
        cuentaUid: 'admin-2-uid',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(actAdmin2.success, true, `Activación ADMIN 2 falló: ${actAdmin2.error}`);
      const tempPwd = actAdmin2.temporaryPassword || '';
      assert.ok(tempPwd.length >= 16, 'La clave temporal debe tener >= 16 caracteres');
      assert.equal(actAdmin2.canonicalEmail, 'admin2@grupo.local');
      assert.equal(actAdmin2.requiereCambioCredenciales, true);
      assertNoSecretInFirestoreOrLogs(tempPwd, mockFs.docs, capturedLogs);

      // Preserva UID y username históricos intactos
      const docAdmin2 = mockFs.docs.get('cuentas/admin-2-uid')!;
      assert.equal(docAdmin2.uid, 'admin-2-uid');
      assert.equal(docAdmin2.username, 'Admin2');
      assert.equal(docAdmin2.rol, 'ADMIN');
      assert.equal(docAdmin2.requiereCambioCredenciales, true);

      // Primer login de ADMIN 2 con "Admin2" + clave temporal
      setAuthSessionToken(null);
      const firstLogin = await loginViaServer({
        identifier: 'Admin2',
        password: tempPwd,
        clientAuthAdapter,
      });
      assert.equal(firstLogin.success, true, `Primer login ADMIN 2 falló: ${firstLogin.error}`);
      assert.equal(firstLogin.cuenta?.uid, 'admin-2-uid');
      assert.equal(firstLogin.cuenta?.requiereCambioCredenciales, true);
      assert.equal(firstLogin.authSessionInfo?.isCanonicalPasswordIdentity, true);

      // La versión histórica no bloquea al ADMIN por cambio inicial pendiente.
      assert.equal(firstLogin.passwordChangeRequired, false);
      const perfilBeforeChange = await httpJson(
        appBaseUrl,
        'GET',
        '/api/perfil',
        { Authorization: `Bearer ${firstLogin.sessionToken}` }
      );
      assert.equal(perfilBeforeChange.status, 200);
      assert.equal(mockFs.docs.get('cuentas/admin-2-uid')?.requiereCambioCredenciales, true);

      // El cambio de contraseña sigue disponible sin reescribir el vínculo.
      const newPersonalPwd = 'ClaveGestionDos#2026!';
      const changed = await changePasswordViaServer({
        currentPassword: tempPwd,
        newPassword: newPersonalPwd,
        expectedUsername: 'Admin2',
        clientPasswordAdapter: passwordChangeAdapter,
      });
      assert.equal(changed.success, true, `Cambio contraseña ADMIN 2 falló: ${changed.error}`);
      assert.equal(changed.cuenta?.requiereCambioCredenciales, false);
      assertNoSecretInFirestoreOrLogs(newPersonalPwd, mockFs.docs, capturedLogs);

      // Logout y verificación de invalidación de la temporal
      setAuthSessionToken(null);
      await clientAuthAdapter.signOut();
      const oldTempRetry = await loginViaServer({
        identifier: 'Admin2',
        password: tempPwd,
        clientAuthAdapter,
      });
      assert.equal(oldTempRetry.success, false, 'La clave temporal debe quedar invalidada tras el cambio');

      // Re-login de ADMIN 2 con su clave personal y operación ADMIN completa
      const secondLogin = await loginViaServer({
        identifier: 'Admin2',
        password: newPersonalPwd,
        clientAuthAdapter,
      });
      assert.equal(secondLogin.success, true);
      assert.equal(secondLogin.cuenta?.uid, 'admin-2-uid');
      assert.equal(secondLogin.cuenta?.rol, 'ADMIN');
      assert.equal(secondLogin.cuenta?.requiereCambioCredenciales, false);

      const adminAfterChange = await obtenerEstadoAuthCuentasAdmin();
      assert.equal(adminAfterChange.success, true, 'ADMIN 2 debe poder operar el panel ADMIN');
    });

    // =========================================================================
    // BLOQUE B: GRUPO ROL 1 (U.G. y U.S., sin Google)
    // =========================================================================
    console.log('\n--- BLOQUE B: GRUPO ROL 1 (sin Google) ---');

    await test('B-01: Rol 1 histórico (ROL1.UNO @portal.local -> rol1.uno@grupo.local): activación, cambio obligatorio, re-login y permisos exactos', async () => {
      setAuthSessionToken(admin1OrdinaryToken);

      const actRol1 = await activarAccesoCuentaAdmin({
        cuentaUid: 'cta-rol1-ug',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(actRol1.success, true, `Activación Rol 1 falló: ${actRol1.error}`);
      const tempPwd = actRol1.temporaryPassword || '';
      assert.equal(actRol1.canonicalEmail, 'rol1.uno@grupo.local');
      assert.equal(actRol1.normalizedLegacyEmail, true);
      assertNoSecretInFirestoreOrLogs(tempPwd, mockFs.docs, capturedLogs);

      // Preservación intacta de documento histórico, personaId y empleo ROL 1
      const cuentaRol1 = mockFs.docs.get('cuentas/cta-rol1-ug')!;
      assert.equal(cuentaRol1.uid, 'cta-rol1-ug');
      assert.equal(cuentaRol1.personaId, 'per-rol1-ug');
      assert.equal(cuentaRol1.username, 'ROL1.UNO');
      assert.equal(cuentaRol1.rol, 'USUARIO');
      assert.equal(cuentaRol1.tipoServicio, 'GUARDIA');
      assert.equal(mockFs.docs.get('personas/per-rol1-ug')?.empleo, 'ROL 1');

      // Primer login con username en minúsculas (normalización transparente sin alterar histórico)
      setAuthSessionToken(null);
      const login1 = await loginViaServer({
        identifier: 'rol1.uno',
        password: tempPwd,
        clientAuthAdapter,
      });
      assert.equal(login1.success, true, `Login Rol 1 falló: ${login1.error}`);
      assert.equal(login1.cuenta?.uid, 'cta-rol1-ug');
      assert.equal(login1.cuenta?.personaId, 'per-rol1-ug');
      assert.equal(login1.cuenta?.requiereCambioCredenciales, true);

      // Bloqueado en rutas operativas antes de cambiar contraseña
      const blockedAdmin = await httpJson(
        appBaseUrl,
        'GET',
        '/api/admin/cuentas/estado-auth',
        { Authorization: `Bearer ${login1.sessionToken}` }
      );
      assert.equal(blockedAdmin.status, 403);

      // Cambio obligatorio de contraseña
      const rol1NewPwd = 'ClaveTurnoGuardia#2026!';
      const ch = await changePasswordViaServer({
        currentPassword: tempPwd,
        newPassword: rol1NewPwd,
        expectedUsername: 'ROL1.UNO',
        clientPasswordAdapter: passwordChangeAdapter,
      });
      assert.equal(ch.success, true, `Cambio contraseña Rol 1 falló: ${ch.error}`);
      assert.equal(ch.cuenta?.requiereCambioCredenciales, false);
      assertNoSecretInFirestoreOrLogs(rol1NewPwd, mockFs.docs, capturedLogs);

      // Logout + re-login con clave personal
      setAuthSessionToken(null);
      await clientAuthAdapter.signOut();
      const login2 = await loginViaServer({
        identifier: 'ROL1.UNO',
        password: rol1NewPwd,
        clientAuthAdapter,
      });
      assert.equal(login2.success, true);
      assert.equal(login2.cuenta?.uid, 'cta-rol1-ug');
      assert.equal(login2.cuenta?.personaId, 'per-rol1-ug');
      assert.equal(login2.cuenta?.requiereCambioCredenciales, false);

      // Permisos exactos preservados: NO ADMIN (403), NO U.S. (403)
      const tryAdmin = await httpJson(
        appBaseUrl,
        'GET',
        '/api/admin/cuentas/estado-auth',
        { Authorization: `Bearer ${login2.sessionToken}` }
      );
      assert.equal(tryAdmin.status, 403);

      const tryUs = await httpJson(
        appBaseUrl,
        'GET',
        '/api/ausencias-us/resumen-operativo',
        { Authorization: `Bearer ${login2.sessionToken}` }
      );
      assert.equal(tryUs.status, 403);
    });

    await test('B-02: Rol 1 con contraseña incorrecta (sin filtrar dominio técnico) y cuenta Rol 1 desactivada rechazada', async () => {
      setAuthSessionToken(null);
      const badPwd = await loginViaServer({
        identifier: 'ROL1.UNO',
        password: 'ClaveIncorrecta#999',
        clientAuthAdapter,
      });
      assert.equal(badPwd.success, false);
      assert.equal(badPwd.code, 'INVALID_CREDENTIALS');
      assert.equal(/@grupo\.local|correo/i.test(badPwd.error || ''), false);

      // Activar cuenta desactivada -> rechazada
      setAuthSessionToken(admin1OrdinaryToken);
      const actDisabled = await activarAccesoCuentaAdmin({
        cuentaUid: 'cta-rol1-disabled',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(actDisabled.success, false);
      assert.equal(actDisabled.code, 'ACCOUNT_DISABLED');

      // Login de cuenta desactivada aunque exista en Firebase Auth -> 403 ACCOUNT_DISABLED
      const disabledFb = fakeAuth.seedUser({
        localId: 'fb-rol1-disabled',
        email: 'rol1.baja@grupo.local',
        password: 'ClaveDisabled#2026!',
        provider: 'password',
      });
      mockFs.docs.set(`auth_links/${disabledFb.localId}`, {
        firebaseUid: disabledFb.localId,
        cuentaUid: 'cta-rol1-disabled',
        authMethod: 'PASSWORD_LOCAL',
      });
      setAuthSessionToken(null);
      const loginDisabled = await loginViaServer({
        identifier: 'ROL1.BAJA',
        password: 'ClaveDisabled#2026!',
        clientAuthAdapter,
      });
      assert.equal(loginDisabled.success, false);
      assert.equal(loginDisabled.code, 'ACCOUNT_DISABLED');
    });

    // =========================================================================
    // BLOQUE C: GRUPO ROL 2 (U.G. y U.S., cuentas independientes sin Google)
    // =========================================================================
    console.log('\n--- BLOQUE C: GRUPO ROL 2 (cuentas independientes sin Google) ---');

    await test('C-01: Lote controlado de Rol 2 (U.G. y U.S.) aísla colisión y cuenta desactivada sin bloquear las válidas; flujo completo independiente', async () => {
      setAuthSessionToken(admin1OrdinaryToken);

      const batchRes = await activarAccesoLoteAdmin([
        'cta-rol2-ug-1',
        'cta-rol2-ug-2',
        'cta-rol2-us-1',
        'cta-rol2-collision',
        'cta-rol1-disabled',
      ]);
      assert.equal(batchRes.success, true, `Lote falló: ${batchRes.error}`);
      assert.equal(batchRes.summary?.total, 5);
      assert.equal(batchRes.summary?.activated, 3);
      assert.equal(batchRes.summary?.collisions, 1);
      assert.equal(batchRes.summary?.skippedDisabled, 1);

      // Colisión aislada sin borrar ni sobrescribir Firebase Auth preexistente
      const collisionItem = batchRes.results!.find((r) => r.cuentaUid === 'cta-rol2-collision')!;
      assert.equal(collisionItem.status, 'COLLISION_EMAIL_EXISTS');
      assert.equal(collisionItem.code, 'EMAIL_EXISTS');
      assert.equal(
        fakeAuth.usersByEmail.get('colision1@grupo.local')?.localId,
        'fb-preexisting-colision1',
        'Jamás debe borrar ni sobrescribir el registro preexistente en Firebase Auth'
      );

      // Las 3 claves temporales deben ser distintas, de alta entropía y no persistidas
      const activatedItems = batchRes.results!.filter((r) => r.status === 'ACTIVATED');
      assert.equal(activatedItems.length, 3);
      const uniqueTemps = new Set(activatedItems.map((i) => i.temporaryPassword));
      assert.equal(uniqueTemps.size, 3, 'Cada cuenta Rol 2 debe recibir su propia temporal distinta');
      for (const item of activatedItems) {
        assertNoSecretInFirestoreOrLogs(item.temporaryPassword!, mockFs.docs, capturedLogs);
      }

      // Flujo completo e independiente para cada cuenta Rol 2
      const expectedPerAccount = [
        { uid: 'cta-rol2-ug-1', personaId: 'per-rol2-ug-1', username: 'DELTA1', tipo: 'GUARDIA', newPwd: 'ClaveOperativaUno#2026!' },
        { uid: 'cta-rol2-ug-2', personaId: 'per-rol2-ug-2', username: 'DELTA2', tipo: 'GUARDIA', newPwd: 'ClaveOperativaDos#2026!' },
        { uid: 'cta-rol2-us-1', personaId: 'per-rol2-us-1', username: 'SIERRA1', tipo: 'US', newPwd: 'ClaveOperativaTres#2026!' },
      ];

      for (const acc of expectedPerAccount) {
        const temp = activatedItems.find((i) => i.cuentaUid === acc.uid)!.temporaryPassword!;
        setAuthSessionToken(null);
        await clientAuthAdapter.signOut();

        // Primer login con clave temporal
        const first = await loginViaServer({
          identifier: acc.username,
          password: temp,
          clientAuthAdapter,
        });
        assert.equal(first.success, true, `Primer login ${acc.username} falló: ${first.error}`);
        assert.equal(first.cuenta?.uid, acc.uid);
        assert.equal(first.cuenta?.personaId, acc.personaId);
        assert.equal(first.cuenta?.tipoServicio, acc.tipo);
        assert.equal(first.cuenta?.requiereCambioCredenciales, true);

        // Cambio obligatorio a contraseña personal
        const changed = await changePasswordViaServer({
          currentPassword: temp,
          newPassword: acc.newPwd,
          expectedUsername: acc.username,
          clientPasswordAdapter: passwordChangeAdapter,
        });
        assert.equal(changed.success, true, `Cambio clave ${acc.username} falló: ${changed.error}`);
        assert.equal(changed.cuenta?.requiereCambioCredenciales, false);
        assertNoSecretInFirestoreOrLogs(acc.newPwd, mockFs.docs, capturedLogs);

        // Logout y re-login
        setAuthSessionToken(null);
        await clientAuthAdapter.signOut();
        const relogin = await loginViaServer({
          identifier: acc.username,
          password: acc.newPwd,
          clientAuthAdapter,
        });
        assert.equal(relogin.success, true, `Re-login ${acc.username} falló`);
        assert.equal(relogin.cuenta?.uid, acc.uid);
        assert.equal(relogin.cuenta?.personaId, acc.personaId);
        assert.equal(relogin.cuenta?.rol, 'USUARIO');

        // Aislamiento de permisos por rol y unidad
        const adminCheck = await httpJson(
          appBaseUrl,
          'GET',
          '/api/admin/cuentas/estado-auth',
          { Authorization: `Bearer ${relogin.sessionToken}` }
        );
        assert.equal(adminCheck.status, 403);

        const usCheck = await httpJson(
          appBaseUrl,
          'GET',
          '/api/ausencias-us/resumen-operativo',
          { Authorization: `Bearer ${relogin.sessionToken}` }
        );
        if (acc.tipo === 'GUARDIA') {
          assert.equal(usCheck.status, 403, `Rol 2 U.G. (${acc.username}) debe estar bloqueado en U.S.`);
        } else {
          assert.notEqual(usCheck.status, 403, `Rol 2 U.S. (${acc.username}) debe superar el guard U.S.`);
        }
      }
    });

    await test('C-02: Alta nueva operativa Zero-IAM de Rol 2 vía /api/admin/cuentas/provisionar crea Firestore + Auth + auth_links', async () => {
      setAuthSessionToken(admin1OrdinaryToken);

      const prov = await provisionarCuentaZeroIamAdmin({
        personaId: 'per-rol2-nueva',
        username: 'NOVA2',
        nombre: 'NOVA 2',
        grupo: 'US_SEGURIDAD',
        empleo: 'ROL 2',
        generateTemporaryPassword: true,
      });
      assert.equal(prov.success, true, `Provisionar Rol 2 nueva falló: ${prov.error}`);
      assert.equal(prov.canonicalEmail, 'nova2@grupo.local');
      assert.equal(prov.cuenta?.requiereCambioCredenciales, true);
      const tempPwd = prov.temporaryPassword || '';
      assert.ok(tempPwd.length >= 16);
      assertNoSecretInFirestoreOrLogs(tempPwd, mockFs.docs, capturedLogs);

      mockFs.docs.set(`aceptaciones_proteccion_datos/${prov.cuenta!.uid}`, {
        uid: prov.cuenta!.uid,
        version: PROTECCION_DATOS_AVISO_VERSION,
        textoId: PROTECCION_DATOS_TEXTO_ID,
        estado: 'ACEPTADO',
        fechaHoraAceptacion: '2026-11-28T09:00:00.000Z',
      });

      setAuthSessionToken(null);
      await clientAuthAdapter.signOut();
      const loginNova = await loginViaServer({
        identifier: 'NOVA2',
        password: tempPwd,
        clientAuthAdapter,
      });
      assert.equal(loginNova.success, true, `Login NOVA2 falló: ${loginNova.error}`);
      assert.equal(loginNova.cuenta?.personaId, 'per-rol2-nueva');
      assert.equal(loginNova.cuenta?.requiereCambioCredenciales, true);

      const chNova = await changePasswordViaServer({
        currentPassword: tempPwd,
        newPassword: 'ClaveNuevaCuenta#2026!',
        expectedUsername: 'NOVA2',
        clientPasswordAdapter: passwordChangeAdapter,
      });
      assert.equal(chNova.success, true, `Cambio clave NOVA2 falló: ${chNova.error}`);
      assert.equal(chNova.cuenta?.requiereCambioCredenciales, false);
    });

    // =========================================================================
    // BLOQUE D: CASOS LÍMITE, COLISIONES, SEGURIDAD DE TEMPORALES E INTEGRIDAD
    // =========================================================================
    console.log('\n--- BLOQUE D: CASOS LÍMITE, COLISIONES, SEGURIDAD E INTEGRIDAD ---');

    await test('D-01: EMAIL_EXISTS sin auto-borrado, vinculación controlada con clave conocida y bloqueo de conflicto entre cuentas', async () => {
      setAuthSessionToken(admin1OrdinaryToken);

      // 1. GENERATE_TEMP sobre cuenta con colisión -> 409 EMAIL_EXISTS_COLLISION
      const col = await activarAccesoCuentaAdmin({
        cuentaUid: 'cta-rol2-collision',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(col.success, false);
      assert.equal(col.code, 'EMAIL_EXISTS');
      assert.equal(col.status, 'COLLISION_EMAIL_EXISTS');

      // 2. Recuperación con clave conocida INCORRECTA -> 401 sin crear vínculo
      const badKnown = await activarAccesoCuentaAdmin({
        cuentaUid: 'cta-rol2-collision',
        mode: 'LINK_EXISTING_WITH_KNOWN_PASSWORD',
        existingPassword: 'ClaveIncorrecta#000',
      });
      assert.equal(badKnown.success, false);
      assert.equal(mockFs.docs.has('auth_links/fb-preexisting-colision1'), false);

      // 3. Recuperación con clave conocida CORRECTA -> vincula fb-preexisting-colision1 -> cta-rol2-collision
      const okKnown = await activarAccesoCuentaAdmin({
        cuentaUid: 'cta-rol2-collision',
        mode: 'LINK_EXISTING_WITH_KNOWN_PASSWORD',
        existingPassword: 'ClavePreexistente#2026',
      });
      assert.equal(okKnown.success, true, `Vinculación con clave conocida falló: ${okKnown.error}`);
      assert.equal(okKnown.firebaseUid, 'fb-preexisting-colision1');
      assert.equal(okKnown.status, 'LINKED_EXISTING');
      assert.equal(
        mockFs.docs.get('auth_links/fb-preexisting-colision1')?.cuentaUid,
        'cta-rol2-collision'
      );

      // 4. Conflicto de vínculo a otra cuenta -> 409 AUTH_LINK_CONFLICT sin sobrescribir
      const hijackAttempt = await httpJson(
        appBaseUrl,
        'POST',
        '/api/admin/cuentas/vincular-firebase-auth',
        { Authorization: `Bearer ${admin1OrdinaryToken}` },
        {
          cuentaUid: 'cta-rol2-ug-1',
          firebaseUid: 'fb-preexisting-colision1',
        }
      );
      assert.equal(hijackAttempt.status, 409);
      assert.equal(hijackAttempt.json.code, 'LINK_CONFLICT_OTHER_ACCOUNT');
      assert.equal(
        mockFs.docs.get('auth_links/fb-preexisting-colision1')?.cuentaUid,
        'cta-rol2-collision'
      );
    });

    await test('D-02: Usuario sin vínculo (403), reactivación sobre cuenta ya activa (idempotente segura) y bloqueo de cambio silencioso de username', async () => {
      // 1. Usuario existente en Firebase Auth SIN /auth_links -> 403 UNAUTHORIZED_FIREBASE_ACCOUNT
      fakeAuth.seedUser({
        localId: 'fb-orphan-user',
        email: 'huerfano@grupo.local',
        password: 'ClaveHuerfano#2026!',
        provider: 'password',
      });
      setAuthSessionToken(null);
      const orphanLogin = await loginViaServer({
        identifier: 'huerfano',
        password: 'ClaveHuerfano#2026!',
        clientAuthAdapter,
      });
      assert.equal(orphanLogin.success, false);
      assert.equal(orphanLogin.code, 'ACCOUNT_NOT_LINKED');

      // 2. Cuenta ya activa (olvido de contraseña sin borrado previo): responde 409 guiado sin destruir ni sobrescribir
      setAuthSessionToken(admin1OrdinaryToken);
      const alreadyActive = await activarAccesoCuentaAdmin({
        cuentaUid: 'cta-rol2-ug-1',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(alreadyActive.success, false);
      assert.equal(alreadyActive.status, 'SKIPPED_ALREADY_ACTIVE');
      assert.equal(alreadyActive.temporaryPassword, undefined);

      // 3. Bloqueo de cambio silencioso de username en cliente y servidor
      setAuthSessionToken(null);
      const loginDelta1 = await loginViaServer({
        identifier: 'DELTA1',
        password: 'ClaveOperativaUno#2026!',
        clientAuthAdapter,
      });
      assert.equal(loginDelta1.success, true);

      const silentClientChange = await changePasswordViaServer({
        currentPassword: 'ClaveOperativaUno#2026!',
        newPassword: 'OtraClaveFuerte#2026!',
        newUsername: 'OTRO_USER',
        expectedUsername: 'DELTA1',
        clientPasswordAdapter: passwordChangeAdapter,
      });
      assert.equal(silentClientChange.success, false);
      assert.equal(silentClientChange.code, 'USERNAME_CHANGE_NOT_SUPPORTED_IN_ZERO_IAM');

      const silentServerChange = await httpJson(
        appBaseUrl,
        'POST',
        '/api/auth/change-password',
        { Authorization: `Bearer ${loginDelta1.sessionToken}` },
        {
          passwordUpdatedInClient: true,
          newUsername: 'OTRO_USER',
        }
      );
      assert.equal(silentServerChange.status, 400);
      assert.equal(silentServerChange.json.code, 'USERNAME_CHANGE_NOT_SUPPORTED_IN_ZERO_IAM');
      assert.equal(mockFs.docs.get('cuentas/cta-rol2-ug-1')?.username, 'DELTA1');

      // 4. Acceso anónimo o no-ADMIN a endpoints administrativos Zero-IAM -> 401 / 403
      const anonEstado = await httpJson(appBaseUrl, 'GET', '/api/admin/cuentas/estado-auth', {});
      assert.equal(anonEstado.status, 401);
      const rol2Act = await httpJson(
        appBaseUrl,
        'POST',
        '/api/admin/cuentas/activar-acceso',
        { Authorization: `Bearer ${loginDelta1.sessionToken}` },
        { cuentaUid: 'admin-2-uid', mode: 'GENERATE_TEMP' }
      );
      assert.equal(rol2Act.status, 403);
    });

    await test('D-03: Unificación total de identificadores @grupo.local, 0 generadores @portal.local y URL limpia sin contraseñas', () => {
      assert.equal(CANONICAL_TECHNICAL_AUTH_DOMAIN, 'grupo.local');
      assert.equal(normalizeAccountUsername('  Admin1  '), 'admin1');
      assert.equal(normalizeAccountUsername('ROL1.UNO'), 'rol1.uno');
      assert.equal(buildCanonicalTechnicalEmail('Admin2'), 'admin2@grupo.local');
      assert.equal(
        buildCanonicalTechnicalEmailForAccount({
          username: 'ROL1.UNO',
          email: 'rol1.uno@portal.local',
        }),
        'rol1.uno@grupo.local'
      );
      assert.equal(
        resolveHistoricalAccountUsername({ email: 'legacy.user@portal.local' }),
        'legacy.user'
      );
      assert.equal(
        hasLegacyTechnicalEmailFormat({ username: 'legacy.user', email: 'legacy.user@portal.local' }),
        true
      );
      assert.equal(
        hasLegacyTechnicalEmailFormat({ username: 'legacy.user', email: 'legacy.user@grupo.local' }),
        false
      );
      assert.equal(
        isCanonicalTechnicalEmailForAccount('rol1.uno@grupo.local', { username: 'ROL1.UNO' }),
        true
      );
      assert.equal(
        isExternalOrGoogleAuthSession({
          signInProvider: 'google.com',
          firebaseEmail: 'admin@gmail.com',
          account: { username: 'Admin1' },
        }),
        true
      );
      assert.equal(resolveLoginTechnicalIdentifier('  DELTA1 ').technicalId, 'delta1@grupo.local');

      // getCredencialesParaPersona jamás expone contraseñas ni #acceso?p=
      const creds = getCredencialesParaPersona(
        { id: 'p1', nombre: 'TEST', empleo: 'ROL 2', grupo: 'U.G.', activo: true } as any,
        { uid: 'c1', username: 'DELTA1', rol: 'USUARIO', activo: true } as any
      );
      assert.equal(creds.emailInicial, 'delta1@grupo.local');
      assert.equal(creds.urlAccesoDirecto.includes('#acceso?p='), false);
      assert.equal(creds.mensajeWhatsApp.includes('Contraseña:'), false);

      // Cero generadores de @portal.local en código de aplicación
      const repoRoot = process.cwd();
      const checkFiles = [
        'server.ts',
        'src/services/authClientService.ts',
        'src/services/cuentasService.ts',
        'src/services/seedService.ts',
        'src/utils/credencialesHelper.ts',
        'src/components/cuentas/CuentaModal.tsx',
        'src/components/layout/AdminLayout.tsx',
      ];
      for (const rel of checkFiles) {
        const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        assert.equal(
          content.includes('@portal.local'),
          false,
          `${rel} todavía contiene referencia literal @portal.local`
        );
      }
    });

    await test('D-04: Integridad intacta de firestore.rules y Aviso v4 + higiene Zero-IAM de componentes de temporales', () => {
      const repoRoot = process.cwd();
      const rulesSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(repoRoot, 'firestore.rules')))
        .digest('hex');
      assert.equal(
        rulesSha,
        'e27e2da97e862fea57e09a5c6131baca83187b7b957e12e084f253950cdad138',
        'firestore.rules NO debe haberse modificado'
      );

      const avisoSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(repoRoot, 'src/constants/proteccionDatosAviso.ts')))
        .digest('hex');
      assert.equal(
        avisoSha,
        '09868a8a1dd5f5d7274f422b2a5862e578119d8c504a7d769ba90ffd432dd666',
        'Aviso de Protección de Datos v4 NO debe haberse modificado'
      );

      const modalSrc = fs.readFileSync(
        path.join(repoRoot, 'src/components/cuentas/EntregaCredencialTemporalModal.tsx'),
        'utf8'
      );
      assert.equal(/localStorage|sessionStorage|indexedDB|XLSX|ExcelJS|mailto:|wa\.me/i.test(modalSrc), false);
    });
  } finally {
    stopCapture();
    (globalThis as any).fetch = realFetch;
    setAuthSessionToken(null);
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevApiKey === undefined) delete process.env.FIREBASE_WEB_API_KEY;
    else process.env.FIREBASE_WEB_API_KEY = prevApiKey;
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await mockFs.close();
  }

  console.log('\n============================================================================');
  console.log(` RESULTADO SUITE FASE 2 (OPCIÓN A ZERO-IAM): ${passed} PASS / ${failed} FAIL`);
  console.log('============================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Error fatal en suite Fase 2:', err);
  process.exit(1);
});

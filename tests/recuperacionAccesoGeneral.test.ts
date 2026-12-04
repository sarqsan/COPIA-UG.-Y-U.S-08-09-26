import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server.js';
import { createZeroIamServerStore } from '../server/zeroIamServerStore.js';
import {
  computeNextTokenValidAfterValue,
  getAllowedCorsOrigins,
  hashPasswordScrypt,
  isTokenBeforeValidAfter,
  normalizeTokenValidAfterSeconds,
} from '../server/securityConfig.js';
import {
  buildCanonicalTechnicalEmail,
  buildLoginTechnicalIdentifierCandidates,
  isExternalOrGoogleAuthSession,
  isInternalTechnicalEmailForAccount,
  isLegacyInternalTechnicalEmailForAccount,
  normalizeAccountUsername,
  resolveLoginTechnicalIdentifier,
} from '../src/utils/authIdentifierHelper.js';
import {
  changePasswordViaServer,
  loginViaServer,
  resolveTechnicalAuthIdentifier,
} from '../src/services/authClientService.js';
import { hashPasswordPbkdf2 } from '../src/utils/cryptoHelper.js';
import {
  buildDeterministicLinkedB1Uid,
  buildIsolatedB1Pbkdf2ProbeFixture,
  buildIsolatedB1ProbeFixture,
  buildSafeB1MigrationPlan,
  classifyFirebaseAuthUserProvider,
  classifyHistoricalPasswordHash,
  convertHistoricalAccountToFirebaseAuthImportRecord,
  diagnoseAccountRecoveryReadOnly,
  diagnoseB1ProductionCompatibilityRisks,
  formatAnonymizedDiagnosticReport,
  verifyFirebaseAuthImportEquivalence,
} from '../scripts/prepararImportacionAuthB1.js';
import {
  REQUIRED_DIAGNOSTIC_BACKUP_FILES,
  assertAnonymizedDiagnosticOutput,
  assertPathOutsideGitRepository,
  buildBatchCreatePayload,
  canProceedToCreateArquero,
  comparePreExistingFirebaseAuthIdentities,
  createExclusivePrivateDirectory,
  createReadOnlyFetch,
  decodeFirestoreDocument,
  encodeFirestoreFields as encodeOpFirestoreFields,
  generateSafeTemporaryPassword,
  redactHomePath,
  runFaseContinuarB1,
  runFaseDiagnostico,
  runFaseEjecutarB1,
  runFaseEstadoB1,
  runFasePrecheckB1,
  runFaseValidarSonda,
  verifyBackupManifestIntegrity,
  writePrivateFile,
} from '../scripts/operacionRecuperacionZeroIam.js';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso.js';
import { BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO } from '../src/constants/featureFlags.js';
import { decodeFirestoreFields, encodeFirestoreFields } from '../server/firestoreRestClient.js';

const PROJECT_ID = 'recuperacion-acceso-test-proj';
const DATABASE_ID = '(default)';
const KID = 'test-rs256-kid-rec';

const { publicKey: TEST_PUB_KEY, privateKey: TEST_PRIV_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

function signTestFirebaseIdToken(params: {
  uid: string;
  email: string;
  signInProvider?: string;
  iat?: number;
  authTime?: number;
  exp?: number;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const iat = params.iat ?? now - 5;
  const authTime = params.authTime ?? iat;
  const exp = params.exp ?? now + 3600;
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString(
    'base64url'
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      sub: params.uid,
      user_id: params.uid,
      email: params.email,
      email_verified: false,
      iat,
      auth_time: authTime,
      exp,
      firebase: {
        sign_in_provider: params.signInProvider ?? 'password',
      },
    })
  ).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), TEST_PRIV_KEY)
    .toString('base64url');
  return `${header}.${payload}.${sig}`;
}

class MockFirestoreRestServer {
  readonly docs = new Map<string, Record<string, any>>();
  readonly forbiddenPaths = new Set<string>();
  private server: http.Server | null = null;
  baseUrl = '';

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const prefix = `/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const body = rawBody ? JSON.parse(rawBody) : null;

        if (req.method === 'POST' && url.pathname === `${prefix}:commit`) {
          const writes = Array.isArray(body?.writes) ? body.writes : [];
          for (const w of writes) {
            if (w.delete) {
              const rel = String(w.delete).slice(`${prefix.slice(4)}/`.length);
              this.docs.delete(rel);
            } else if (w.update?.name) {
              const fullName = String(w.update.name);
              const marker = '/documents/';
              const rel = fullName.slice(fullName.indexOf(marker) + marker.length);
              const decoded = decodeFirestoreFields(w.update.fields || {});
              if (w.updateMask?.fieldPaths) {
                const existing = this.docs.get(rel) || {};
                this.docs.set(rel, { ...existing, ...decoded });
              } else {
                this.docs.set(rel, decoded);
              }
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ writeResults: writes.map(() => ({})) }));
          return;
        }

        if (req.method === 'POST' && url.pathname === `${prefix}:runQuery`) {
          const col = body?.structuredQuery?.from?.[0]?.collectionId;
          const matches: any[] = [];
          for (const [k, v] of this.docs.entries()) {
            if (!k.startsWith(`${col}/`) || k.slice(col.length + 1).includes('/')) continue;
            matches.push({
              document: {
                name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`,
                fields: encodeFirestoreFields(v),
              },
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(matches));
          return;
        }

        if (req.method === 'GET' && url.pathname.startsWith(`${prefix}/`)) {
          const rel = decodeURIComponent(url.pathname.slice(prefix.length + 1));
          if (this.forbiddenPaths.has(rel)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: { code: 403, status: 'PERMISSION_DENIED', message: 'Denied by rules' },
              })
            );
            return;
          }
          if (!rel.includes('/')) {
            const documents: any[] = [];
            for (const [k, v] of this.docs.entries()) {
              if (k.startsWith(`${rel}/`) && !k.slice(rel.length + 1).includes('/')) {
                documents.push({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`,
                  fields: encodeFirestoreFields(v),
                });
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ documents }));
            return;
          }

          const docData = this.docs.get(rel);
          if (!docData) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${rel}`,
              fields: encodeFirestoreFields(docData),
            })
          );
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Unhandled' } }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Error' } }));
      }
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

class MockIdentityToolkitAuth {
  readonly usersByEmail = new Map<string, { localId: string; email: string; password: string }>();
  private seq = 1;

  seed(email: string, password: string, localId?: string) {
    const clean = email.trim().toLowerCase();
    const uid = localId || `fb-uid-${this.seq++}`;
    this.usersByEmail.set(clean, { localId: uid, email: clean, password });
    return uid;
  }

  buildRestFetchImpl(): typeof fetch {
    return (async (input: any, init?: any) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.includes('accounts:signUp')) {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (this.usersByEmail.has(email)) {
          return new Response(JSON.stringify({ error: { message: 'EMAIL_EXISTS' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const localId = this.seed(email, password);
        const idToken = signTestFirebaseIdToken({ uid: localId, email, signInProvider: 'password' });
        return new Response(
          JSON.stringify({ localId, email, idToken, refreshToken: `ref-${localId}`, expiresIn: '3600' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('accounts:signInWithPassword')) {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const found = this.usersByEmail.get(email);
        if (!found || found.password !== password) {
          return new Response(JSON.stringify({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const idToken = signTestFirebaseIdToken({
          uid: found.localId,
          email: found.email,
          signInProvider: 'password',
        });
        return new Response(
          JSON.stringify({
            localId: found.localId,
            email: found.email,
            idToken,
            refreshToken: `ref-${found.localId}`,
            expiresIn: '3600',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ error: { message: 'UNSUPPORTED' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  }
}

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  ✘ ${name}`);
    console.error(`    ${err?.stack || err?.message || err}`);
  }
}

async function run() {
  console.log('\n=== SUITE DE RECUPERACIÓN GENERAL DE ACCESO, B1/B2 Y BLINDAJE ZERO-IAM ===\n');

  const mockFs = new MockFirestoreRestServer();
  await mockFs.start();
  const mockAuth = new MockIdentityToolkitAuth();

  // Sembrar cuentas históricas de prueba en Mock Firestore
  const nowIso = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);

  // ADMIN1 directo (simula cuenta importada por B1 con localId === cuenta.uid)
  mockFs.docs.set('cuentas/admin-1-uid', {
    id: 'admin-1-uid',
    uid: 'admin-1-uid',
    personaId: null,
    username: 'admin1',
    email: 'admin1@grupo.local',
    nombre: 'Administrador 1',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('aceptaciones_proteccion_datos/admin-1-uid', {
    uid: 'admin-1-uid',
    estado: 'ACEPTADO',
    version: PROTECCION_DATOS_AVISO_VERSION,
    textoId: PROTECCION_DATOS_TEXTO_ID,
    fechaAceptacion: nowIso,
  });
  mockAuth.seed('admin1@grupo.local', 'Admin1#ClaveReal2026!', 'admin-1-uid');

  // ADMIN2 histórico con tokenValidAfter guardado en MILISEGUNDOS (defecto #3)
  mockFs.docs.set('cuentas/admin-2-uid', {
    id: 'admin-2-uid',
    uid: 'admin-2-uid',
    personaId: null,
    username: 'admin2',
    email: 'admin2@grupo.local',
    nombre: 'Administrador 2',
    rol: 'ADMIN',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    tokenValidAfter: (nowSec - 120) * 1000, // 13 dígitos (ms)
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('aceptaciones_proteccion_datos/admin-2-uid', {
    uid: 'admin-2-uid',
    estado: 'ACEPTADO',
    version: PROTECCION_DATOS_AVISO_VERSION,
    textoId: PROTECCION_DATOS_TEXTO_ID,
    fechaAceptacion: nowIso,
  });
  const admin2FbUid = mockAuth.seed('admin2@grupo.local', 'Admin2#ClaveReal2026!');
  mockFs.docs.set(`auth_links/${admin2FbUid}`, {
    firebaseUid: admin2FbUid,
    cuentaUid: 'admin-2-uid',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'admin2@grupo.local',
  });

  // Rol 1 histórico con apellido acentuado y correo técnico legado (@portal.es con punto)
  mockFs.docs.set('personas/pers-garcia-1', {
    id: 'pers-garcia-1',
    nombre: 'GARCÍA',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-garcia-1', {
    id: 'user-pers-garcia-1',
    uid: 'user-pers-garcia-1',
    personaId: 'pers-garcia-1',
    username: 'garciarol1',
    email: 'garcia.rol1@portal.es',
    nombre: 'GARCÍA',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('aceptaciones_proteccion_datos/user-pers-garcia-1', {
    uid: 'user-pers-garcia-1',
    estado: 'ACEPTADO',
    version: PROTECCION_DATOS_AVISO_VERSION,
    textoId: PROTECCION_DATOS_TEXTO_ID,
    fechaAceptacion: nowIso,
  });
  const garciaFbUid = mockAuth.seed('garcia.rol1@portal.es', 'Garcia#Habitual2026!');
  mockFs.docs.set(`auth_links/${garciaFbUid}`, {
    firebaseUid: garciaFbUid,
    cuentaUid: 'user-pers-garcia-1',
    personaId: 'pers-garcia-1',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'garcia.rol1@portal.es',
  });

  // Rol 2 histórico con @portal.local legado
  mockFs.docs.set('personas/pers-lopez-2', {
    id: 'pers-lopez-2',
    nombre: 'LÓPEZ',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-lopez-2', {
    id: 'user-pers-lopez-2',
    uid: 'user-pers-lopez-2',
    personaId: 'pers-lopez-2',
    username: 'lopezrol2',
    email: 'lopezrol2@portal.local',
    nombre: 'LÓPEZ',
    rol: 'USUARIO',
    tipoServicio: 'US',
    activo: true,
    requiereCambioCredenciales: false,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('aceptaciones_proteccion_datos/user-pers-lopez-2', {
    uid: 'user-pers-lopez-2',
    estado: 'ACEPTADO',
    version: PROTECCION_DATOS_AVISO_VERSION,
    textoId: PROTECCION_DATOS_TEXTO_ID,
    fechaAceptacion: nowIso,
  });
  const lopezFbUid = mockAuth.seed('lopezrol2@portal.local', 'Lopez#Habitual2026!');
  mockFs.docs.set(`auth_links/${lopezFbUid}`, {
    firebaseUid: lopezFbUid,
    cuentaUid: 'user-pers-lopez-2',
    personaId: 'pers-lopez-2',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'lopezrol2@portal.local',
  });

  // Cuentas pendientes sin identidad en Firebase Auth (para probar B2 por lotes)
  mockFs.docs.set('personas/pers-pend-rol1', {
    id: 'pers-pend-rol1',
    nombre: 'MARTÍNEZ',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-pend-rol1', {
    id: 'user-pers-pend-rol1',
    uid: 'user-pers-pend-rol1',
    personaId: 'pers-pend-rol1',
    username: 'martinezrol1',
    email: 'martinez.rol1@portal.es',
    nombre: 'MARTÍNEZ',
    rol: 'USUARIO',
    tipoServicio: 'GUARDIA',
    activo: true,
    requiereCambioCredenciales: true,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });
  mockFs.docs.set('personas/pers-pend-rol2', {
    id: 'pers-pend-rol2',
    nombre: 'PEÑA',
    empleo: 'ROL 2',
    grupo: 'US_SEGURIDAD',
    tipoServicio: 'US',
    activo: true,
  });
  mockFs.docs.set('cuentas/user-pers-pend-rol2', {
    id: 'user-pers-pend-rol2',
    uid: 'user-pers-pend-rol2',
    personaId: 'pers-pend-rol2',
    username: 'penarol2',
    email: 'penarol2@portal.local',
    nombre: 'PEÑA',
    rol: 'USUARIO',
    tipoServicio: 'US',
    activo: true,
    requiereCambioCredenciales: true,
    fechaCreacion: nowIso,
    ultimoAcceso: nowIso,
  });

  const store = createZeroIamServerStore({
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    emulatorHost: mockFs.baseUrl,
    idTokenVerifyOptions: {
      projectId: PROJECT_ID,
      publicKeysOverride: { [KID]: TEST_PUB_KEY },
    },
  });

  const { app } = await createServerApp({
    store,
    disableRateLimit: true,
    enableFrontendMiddleware: false,
    allowedOrigins: ['https://COPIA-UG-Y-US.vercel.app/'],
    zeroIamVerifyOptions: {
      projectId: PROJECT_ID,
      publicKeysOverride: { [KID]: TEST_PUB_KEY },
    },
    authRestFetchImpl: mockAuth.buildRestFetchImpl(),
    // M-2/fail-closed: el alta ordinaria exige una lectura real de Firebase
    // Auth. El mock aporta únicamente las identidades sembradas; no hay red.
    privilegedPasswordService: {
      mode: 'admin-sdk',
      async lookupAuthIdentities(request) {
        const emails = new Set(
          (request.emails || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
        );
        const uids = new Set((request.uids || []).map((u) => String(u || '').trim()).filter(Boolean));
        const identities: Array<{
          uid: string;
          email: string;
          disabled: boolean;
          providerIds: string[];
          hasPassword: boolean;
        }> = [];
        const seen = new Set<string>();
        for (const user of mockAuth.usersByEmail.values()) {
          if (!emails.has(user.email.toLowerCase()) && !uids.has(user.localId)) continue;
          if (seen.has(user.localId)) continue;
          seen.add(user.localId);
          identities.push({
            uid: user.localId,
            email: user.email,
            disabled: false,
            providerIds: ['password'],
            hasPassword: true,
          });
        }
        return {
          ok: true,
          verified: true,
          source: 'admin-sdk',
          identities,
          hasProviderData: true,
        };
      },
      async setPasswordForExistingIdentity() {
        throw new Error('R-07 sólo ejercita lectura de identidades; no restablece contraseñas.');
      },
    },
  });

  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  try {
    // -----------------------------------------------------------------------
    // R-01: Normalización de usuarios (tildes NFD, mayúsculas, espacios)
    // -----------------------------------------------------------------------
    await test('R-01: Normalización NFD de tildes, mayúsculas y espacios en usuario sin rechazo prematuro', () => {
      assert.equal(normalizeAccountUsername('GarcíaRol1'), 'garciarol1');
      assert.equal(normalizeAccountUsername('  López Rol 2  '), 'lopezrol2');
      assert.equal(normalizeAccountUsername('PeñaRol2'), 'penarol2');
      assert.equal(normalizeAccountUsername('NúñezRol1'), 'nunezrol1');
      assert.equal(normalizeAccountUsername('Admin 1'), 'admin1');
      assert.equal(normalizeAccountUsername('  ARQUERO  '), 'arquero');

      const r1 = resolveTechnicalAuthIdentifier('GarcíaRol1');
      assert.equal(r1.valid, true);
      assert.equal(r1.normalizedUsername, 'garciarol1');
      assert.equal(r1.technicalId, 'garciarol1@grupo.local');
      assert.ok(r1.fallbackTechnicalIds.includes('garciarol1@portal.local'));
      assert.ok(r1.fallbackTechnicalIds.includes('garciarol1@portal.es'));
      assert.ok(r1.fallbackTechnicalIds.includes('garcia.rol1@portal.es'));

      const rAdmin = resolveTechnicalAuthIdentifier('Admin 1');
      assert.equal(rAdmin.valid, true);
      assert.equal(rAdmin.normalizedUsername, 'admin1');
      assert.equal(rAdmin.technicalId, 'admin1@grupo.local');

      const rLogin = resolveLoginTechnicalIdentifier('Martínez Rol 1');
      assert.equal(rLogin.technicalId, 'martinezrol1@grupo.local');

      const explicit = buildLoginTechnicalIdentifierCandidates('garcia.rol1@portal.es');
      assert.equal(explicit.valid, true);
      assert.equal(explicit.primaryTechnicalId, 'garcia.rol1@portal.es');
      assert.ok(explicit.fallbackTechnicalIds.includes('garcia.rol1@grupo.local'));
      assert.ok(explicit.fallbackTechnicalIds.includes('garciarol1@grupo.local'));

      const explicitExternal = buildLoginTechnicalIdentifierCandidates('usuario@gmail.com');
      assert.equal(explicitExternal.valid, true);
      assert.equal(explicitExternal.primaryTechnicalId, 'usuario@gmail.com');
      assert.deepEqual(explicitExternal.fallbackTechnicalIds, []);
    });

    // -----------------------------------------------------------------------
    // R-02: Login transparente con dominios técnicos históricos + protección Google
    // -----------------------------------------------------------------------
    await test('R-02: Rol 1 (García -> garcia.rol1@portal.es) y Rol 2 (López -> lopezrol2@portal.local) acceden con su usuario habitual y contraseña sin migración manual', async () => {
      const attemptedGarmin: string[] = [];
      const resRol1 = await loginViaServer({
        identifier: 'GarcíaRol1',
        password: 'Garcia#Habitual2026!',
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            attemptedGarmin.push(technicalId);
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });

      assert.equal(resRol1.success, true, `Login Rol 1 legado falló: ${resRol1.error}`);
      assert.equal(attemptedGarmin[0], 'garciarol1@grupo.local', 'Siempre intenta primero @grupo.local');
      assert.ok(attemptedGarmin.includes('garcia.rol1@portal.es'));
      assert.equal(resRol1.cuenta?.uid, 'user-pers-garcia-1');
      assert.equal(resRol1.cuenta?.rol, 'USUARIO');
      assert.equal(resRol1.cuenta?.tipoServicio, 'GUARDIA');
      assert.equal(resRol1.authSessionInfo?.isGoogleRecoverySession, false);

      // Rol 2 con tilde y espacio -> lopezrol2@portal.local
      const resRol2 = await loginViaServer({
        identifier: 'López Rol 2',
        password: 'Lopez#Habitual2026!',
        enableLegacyDomainFallback: true,
        clientAuthAdapter: {
          signInWithEmailAndPassword: async (technicalId, pwd) => {
            const found = mockAuth.usersByEmail.get(technicalId);
            if (!found || found.password !== pwd) {
              const err: any = new Error('auth/invalid-credential');
              err.code = 'auth/invalid-credential';
              throw err;
            }
            const token = signTestFirebaseIdToken({
              uid: found.localId,
              email: found.email,
              signInProvider: 'password',
            });
            return { getIdToken: async () => token };
          },
          signOut: async () => {},
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(resRol2.success, true, `Login Rol 2 legado falló: ${resRol2.error}`);
      assert.equal(resRol2.cuenta?.uid, 'user-pers-lopez-2');
      assert.equal(resRol2.cuenta?.tipoServicio, 'US');
      assert.equal(resRol2.authSessionInfo?.isGoogleRecoverySession, false);

      // Verificar que isExternalOrGoogleAuthSession sigue bloqueando Google / Gmail / otro usuario
      assert.equal(
        isExternalOrGoogleAuthSession({
          signInProvider: 'google.com',
          firebaseEmail: 'titular@gmail.com',
          account: { username: 'admin1' },
        }),
        true
      );
      assert.equal(
        isExternalOrGoogleAuthSession({
          signInProvider: 'password',
          firebaseEmail: 'otro@portal.local',
          account: { username: 'lopezrol2' },
        }),
        true
      );
      assert.equal(
        isLegacyInternalTechnicalEmailForAccount('lopezrol2@portal.local', { username: 'lopezrol2' }),
        true
      );
      assert.equal(
        isInternalTechnicalEmailForAccount('garcia.rol1@portal.es', { username: 'garciarol1' }),
        true
      );
      assert.equal(
        isExternalOrGoogleAuthSession({
          signInProvider: 'password',
          firebaseEmail: 'lopezrol2@portal.local',
          account: { username: 'lopezrol2' },
        }),
        false
      );

      // Cambio de contraseña permitido sobre sesión password en dominio interno heredado (sin falso bloqueo Google)
      const freshLopezToken = signTestFirebaseIdToken({
        uid: lopezFbUid,
        email: 'lopezrol2@portal.local',
        signInProvider: 'password',
      });
      const pwdRes = await changePasswordViaServer({
        currentPassword: 'Lopez#Habitual2026!',
        newPassword: 'Lopez#NuevaClave2026!',
        expectedUsername: 'lopezrol2',
        clientPasswordAdapter: {
          getCurrentUserIdentifier: () => 'lopezrol2@portal.local',
          getCurrentSignInProvider: () => 'password',
          reauthenticate: async () => {},
          updatePasswordAndRefreshToken: async () => freshLopezToken,
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(pwdRes.success, true, `Cambio de clave en dominio interno legado falló: ${pwdRes.error}`);
    });

    // -----------------------------------------------------------------------
    // R-03: tokenValidAfter en milisegundos (13 dígitos) vs segundos (10 dígitos)
    // -----------------------------------------------------------------------
    await test('R-03: tokenValidAfter en milisegundos no bloquea tokens vigentes, sí rechaza tokens anteriores y mantiene monotonía', async () => {
      assert.equal(normalizeTokenValidAfterSeconds(1700000000), 1700000000);
      assert.equal(normalizeTokenValidAfterSeconds(1700000000000), 1700000000);
      assert.equal(normalizeTokenValidAfterSeconds(undefined), null);

      assert.equal(
        isTokenBeforeValidAfter({
          iat: 1700000010,
          authTime: 1700000010,
          tokenValidAfter: 1700000000000,
        }),
        false
      );
      assert.equal(
        isTokenBeforeValidAfter({
          iat: 1699999990,
          authTime: 1699999990,
          tokenValidAfter: 1700000000000,
        }),
        true
      );

      // Monotonía compatible con firestore.rules para cuentas con ms heredado
      const nextMs = computeNextTokenValidAfterValue(1700000000000, 1700000500);
      assert.equal(nextMs, 1700000500000);
      assert.ok(nextMs >= 1700000000000);
      const nextSec = computeNextTokenValidAfterValue(1700000000, 1700000500);
      assert.equal(nextSec, 1700000500);

      // Login real en servidor con ADMIN2 que tiene tokenValidAfter en ms (nowSec - 120)*1000
      const validAdmin2Token = signTestFirebaseIdToken({
        uid: admin2FbUid,
        email: 'admin2@grupo.local',
        iat: nowSec - 10,
        authTime: nowSec - 10,
      });
      const okRes = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${validAdmin2Token}`,
        },
        body: JSON.stringify({ firebaseIdToken: validAdmin2Token }),
      });
      assert.equal(okRes.status, 200, 'ADMIN2 con tokenValidAfter en ms debe poder iniciar sesión');

      const meRes = await fetch(`${apiBase}/api/auth/me`, {
        headers: { Authorization: `Bearer ${validAdmin2Token}` },
      });
      assert.equal(meRes.status, 200, '/api/auth/me debe aceptar token válido frente a tokenValidAfter en ms');

      // Token anterior al umbral ms SÍ debe seguir rechazándose (401)
      const staleAdmin2Token = signTestFirebaseIdToken({
        uid: admin2FbUid,
        email: 'admin2@grupo.local',
        iat: nowSec - 300,
        authTime: nowSec - 300,
      });
      const staleRes = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${staleAdmin2Token}`,
        },
        body: JSON.stringify({ firebaseIdToken: staleAdmin2Token }),
      });
      assert.equal(staleRes.status, 401, 'Token anterior al umbral ms debe ser rechazado con 401');
    });

    // -----------------------------------------------------------------------
    // R-04: Validación estricta de auth_links y cuentaUid (sin errores 500)
    // -----------------------------------------------------------------------
    await test('R-04: Documentos auth_links malformados (sin cuentaUid, con espacios, desactivado o 403 en cuenta) devuelven 403 AUTH_LINK_INVALID en vez de 500', async () => {
      // Caso 1: falta cuentaUid (campo erróneo accountUid)
      mockFs.docs.set('auth_links/fb-link-missing', {
        firebaseUid: 'fb-link-missing',
        accountUid: 'user-pers-garcia-1',
      });
      const t1 = signTestFirebaseIdToken({ uid: 'fb-link-missing', email: 'missing@grupo.local' });
      const r1 = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: t1 }),
      });
      const j1 = (await r1.json()) as any;
      assert.equal(r1.status, 403);
      assert.equal(j1.code, 'AUTH_LINK_INVALID');

      // Caso 2: cuentaUid con espacios sobrantes
      mockFs.docs.set('auth_links/fb-link-space', {
        firebaseUid: 'fb-link-space',
        cuentaUid: ' user-pers-garcia-1 ',
      });
      const t2 = signTestFirebaseIdToken({ uid: 'fb-link-space', email: 'space@grupo.local' });
      const r2 = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: t2 }),
      });
      const j2 = (await r2.json()) as any;
      assert.equal(r2.status, 403);
      assert.equal(j2.code, 'AUTH_LINK_INVALID');

      // Caso 3: auth_links con activo=false
      mockFs.docs.set('auth_links/fb-link-disabled', {
        firebaseUid: 'fb-link-disabled',
        cuentaUid: 'user-pers-garcia-1',
        activo: false,
      });
      const t3 = signTestFirebaseIdToken({ uid: 'fb-link-disabled', email: 'dis@grupo.local' });
      const r3 = await fetch(`${apiBase}/api/auth/me`, {
        headers: { Authorization: `Bearer ${t3}` },
      });
      const j3 = (await r3.json()) as any;
      assert.equal(r3.status, 403);
      assert.equal(j3.code, 'AUTH_LINK_INVALID');

      // Caso 4: auth_links apunta a una cuenta que devuelve 403 en Firestore
      mockFs.docs.set('auth_links/fb-link-403', {
        firebaseUid: 'fb-link-403',
        cuentaUid: 'cuenta-prohibida-test',
      });
      mockFs.forbiddenPaths.add('cuentas/cuenta-prohibida-test');
      const t4 = signTestFirebaseIdToken({ uid: 'fb-link-403', email: 'forb@grupo.local' });
      const r4 = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firebaseIdToken: t4 }),
      });
      const j4 = (await r4.json()) as any;
      assert.equal(r4.status, 403);
      assert.equal(j4.code, 'AUTH_LINK_INVALID');
    });

    // -----------------------------------------------------------------------
    // R-05: Normalización CORS + getCuentaByUid sin mocks + context.tsx
    // -----------------------------------------------------------------------
    await test('R-05: CORS tolera mayúsculas/barra final manteniendo bloqueo a orígenes externos; getCuentaByUid no usa mocks y context.tsx sincroniza authSessionInfo', async () => {
      const prevCors = process.env.CORS_ALLOWED_ORIGINS;
      try {
        process.env.CORS_ALLOWED_ORIGINS = 'https://COPIA-UG-Y-US.vercel.app/ , https://otro.example.com/';
        assert.deepEqual(getAllowedCorsOrigins(), [
          'https://copia-ug-y-us.vercel.app',
          'https://otro.example.com',
        ]);
      } finally {
        if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
        else process.env.CORS_ALLOWED_ORIGINS = prevCors;
      }

      // Origen legítimo en minúsculas contra allowlist configurada con mayúsculas y barra final
      const okCors = await fetch(`${apiBase}/api/health`, {
        headers: { Origin: 'https://copia-ug-y-us.vercel.app' },
      });
      assert.equal(okCors.status, 200);
      assert.equal(okCors.headers.get('access-control-allow-origin'), 'https://copia-ug-y-us.vercel.app');

      // Origen externo sigue estrictamente bloqueado (403)
      const deniedCors = await fetch(`${apiBase}/api/health`, {
        headers: { Origin: 'https://atacante.example.com' },
      });
      assert.equal(deniedCors.status, 403);

      // Verificación estructural de cuentasService.ts y context.tsx
      const cuentasSvcSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/cuentasService.ts'),
        'utf8'
      );
      const getCuentaByUidBlock = cuentasSvcSrc.slice(
        cuentasSvcSrc.indexOf('export const getCuentaByUid'),
        cuentasSvcSrc.indexOf('export const getCuentaByPersonaId')
      );
      assert.equal(
        getCuentaByUidBlock.includes('getCuentas('),
        false,
        'getCuentaByUid NO debe recurrir a getCuentas() ni a datos mock de seedService'
      );

      const contextSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/firebase/context.tsx'),
        'utf8'
      );
      const onAuthBlock = contextSrc.slice(
        contextSrc.indexOf('unsubAuth = onAuthStateChanged(auth, async (user)'),
        contextSrc.indexOf('bootstrapAuth();')
      );
      assert.ok(
        onAuthBlock.includes('setAuthSessionInfo(bundle.authSessionInfo ?? null)'),
        'onAuthStateChanged debe restaurar authSessionInfo tras /api/auth/me'
      );
      assert.ok(
        contextSrc.includes('typeof linkData.cuentaUid !== \'string\''),
        'resolveAccountByUid debe validar estrictamente el campo cuentaUid'
      );
    });

    // -----------------------------------------------------------------------
    // R-06: Vía B1 (prepararImportacionAuthB1.ts) — equivalencia criptográfica,
    //       protección anti-sobrescritura y sonda aislada sin cuentas reales
    // -----------------------------------------------------------------------
    await test('R-06: Vía B1 convierte exactamente SHA-256 v1 (salt:password), PBKDF2 y scrypt, impide sobrescritura y valida sonda aislada', async () => {
      // 1) SHA-256 v1 exacto de 6c17fe0: SHA-256(`${salt}:${password}`)
      const saltV1 = 'sal_admin_2_ug_2026';
      const pwdV1 = 'ClaveHistoricaReal#2026';
      const hashV1 = crypto.createHash('sha256').update(`${saltV1}:${pwdV1}`, 'utf8').digest('hex');
      const clsV1 = classifyHistoricalPasswordHash({ passwordHash: hashV1, passwordSalt: saltV1 });
      assert.equal(clsV1.kind, 'SHA256_V1');

      const convV1 = convertHistoricalAccountToFirebaseAuthImportRecord({
        uid: 'admin-2-uid',
        username: 'admin2',
        email: 'admin2@grupo.local',
        nombre: 'Administrador 2',
        rol: 'ADMIN',
        activo: true,
        passwordHash: hashV1,
        passwordSalt: saltV1,
      });
      assert.equal(convV1.ok, true);
      assert.equal(convV1.record!.localId, 'admin-2-uid');
      assert.equal(convV1.record!.email, 'admin2@grupo.local');
      assert.equal(Buffer.from(convV1.record!.passwordHash, 'base64').length, 32, 'Digest SHA-256 debe ser 32 bytes crudos');
      assert.equal(Buffer.from(convV1.record!.salt, 'base64').toString('utf8'), `${saltV1}:`);
      assert.equal(
        verifyFirebaseAuthImportEquivalence({
          record: convV1.record!,
          classification: convV1.classification,
          candidatePassword: pwdV1,
        }),
        true,
        'Firebase Auth SHA256 SALT_FIRST rounds=1 debe validar la contraseña original'
      );
      assert.equal(
        verifyFirebaseAuthImportEquivalence({
          record: convV1.record!,
          classification: convV1.classification,
          candidatePassword: 'OtraPasswordIncorrecta',
        }),
        false
      );

      // 2) PBKDF2-SHA256
      const saltPbkdf = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
      const pwdPbkdf = 'ClavePbkdf2#2026!';
      const hashPbkdf = await hashPasswordPbkdf2(pwdPbkdf, saltPbkdf);
      const convPbkdf = convertHistoricalAccountToFirebaseAuthImportRecord({
        uid: 'user-pbkdf-1',
        username: 'usuariopbkdf1',
        rol: 'USUARIO',
        activo: true,
        passwordHash: hashPbkdf,
        passwordSalt: saltPbkdf,
      });
      assert.equal(convPbkdf.ok, true);
      assert.equal(convPbkdf.classification.kind, 'PBKDF2_SHA256');
      assert.equal(
        verifyFirebaseAuthImportEquivalence({
          record: convPbkdf.record!,
          classification: convPbkdf.classification,
          candidatePassword: pwdPbkdf,
        }),
        true
      );

      // 3) STANDARD_SCRYPT
      const pwdScrypt = 'ClaveScrypt#2026!';
      const scryptRes = hashPasswordScrypt(pwdScrypt);
      const convScrypt = convertHistoricalAccountToFirebaseAuthImportRecord({
        uid: 'user-scrypt-1',
        username: 'usuarioscrypt1',
        rol: 'USUARIO',
        activo: true,
        passwordHash: scryptRes.hash,
        passwordSalt: scryptRes.salt,
      });
      assert.equal(convScrypt.ok, true);
      assert.equal(convScrypt.classification.kind, 'STANDARD_SCRYPT');
      assert.equal(
        verifyFirebaseAuthImportEquivalence({
          record: convScrypt.record!,
          classification: convScrypt.classification,
          candidatePassword: pwdScrypt,
        }),
        true
      );

      // 4) Plan de migración B1 seguro con protección anti-sobrescritura y separación B2
      const plan = buildSafeB1MigrationPlan({
        projectId: 'startup-sanctuary-sln7n',
        existingFirebaseUsers: [
          { localId: 'google-uid-admin1', email: 'sarqsan2@gmail.com' },
          { localId: 'ya-existe-uid', email: 'yaactivo@grupo.local' },
          { localId: 'otro-uid-fb', email: 'colisionemail@grupo.local' },
        ],
        cuentas: [
          {
            uid: 'admin-2-uid',
            username: 'admin2',
            rol: 'ADMIN',
            activo: true,
            passwordHash: hashV1,
            passwordSalt: saltV1,
          },
          {
            uid: 'ya-existe-uid',
            username: 'yaactivo',
            rol: 'USUARIO',
            activo: true,
            passwordHash: hashV1,
            passwordSalt: saltV1,
          },
          {
            uid: 'user-colision-email',
            username: 'colisionemail',
            rol: 'USUARIO',
            activo: true,
            passwordHash: hashV1,
            passwordSalt: saltV1,
          },
          {
            uid: 'user-sin-hash',
            username: 'primeroacceso1',
            rol: 'USUARIO',
            activo: true,
            requiereCambioCredenciales: true,
          },
          {
            uid: 'user-inactivo',
            username: 'baja1',
            rol: 'USUARIO',
            activo: false,
            passwordHash: hashV1,
            passwordSalt: saltV1,
          },
        ],
      });

      assert.equal(plan.batches.length, 1);
      assert.equal(plan.batches[0].hashKind, 'SHA256_V1');
      assert.equal(plan.batches[0].users.length, 1);
      assert.equal(plan.batches[0].users[0].localId, 'admin-2-uid');
      assert.ok(plan.batches[0].cliCommand.includes('--hash-algo=SHA256 --rounds=1 --hash-input-order=SALT_FIRST'));
      assert.equal(plan.skippedExistingInFirebaseAuth.length, 2, 'Nunca debe sobrescribir localId ni email existentes');
      assert.equal(plan.requiresB2Activation.length, 1);
      assert.equal(plan.requiresB2Activation[0].cuentaUid, 'user-sin-hash');
      assert.equal(plan.skippedDisabled.length, 1);

      // 5) Sonda aislada sin cuentas reales
      const probe = buildIsolatedB1ProbeFixture();
      assert.equal(probe.localId, 'probe-b1-isolated-test-only');
      assert.equal(probe.email, 'probe.b1.isolated@grupo.local');
      assert.equal(probe.equivalenceVerified, true);
      assert.equal(probe.firebaseImportPayload.users.length, 1);
    });

    // -----------------------------------------------------------------------
    // R-07: Vía B2 por lotes + estado-auth directo (B1) + preparación Arquero
    // -----------------------------------------------------------------------
    await test('R-07: estado-auth reconoce identidad directa B1; B2 activa Rol 1/Rol 2 en lote preservando UID/datos; provisionar-admin crea Arquero sin alterar ADMIN1/ADMIN2', async () => {
      const admin1DirectToken = signTestFirebaseIdToken({
        uid: 'admin-1-uid',
        email: 'admin1@grupo.local',
        signInProvider: 'password',
      });

      // 1) estado-auth reconoce a ADMIN1 directo (sin documento auth_links separado) como ACTIVE
      const estadoRes = await fetch(`${apiBase}/api/admin/cuentas/estado-auth`, {
        headers: { Authorization: `Bearer ${admin1DirectToken}` },
      });
      assert.equal(estadoRes.status, 200);
      const estadoJson = (await estadoRes.json()) as any;
      const admin1State = estadoJson.cuentas.find((c: any) => c.cuentaUid === 'admin-1-uid');
      assert.equal(admin1State?.passwordAuthStatus, 'ACTIVE');

      // 2) Activación por lotes B2 de cuentas pendientes Rol 1 y Rol 2
      const batchRes = await fetch(`${apiBase}/api/admin/cuentas/activar-acceso-lote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin1DirectToken}`,
        },
        body: JSON.stringify({
          cuentaUids: ['user-pers-pend-rol1', 'user-pers-pend-rol2'],
        }),
      });
      assert.equal(batchRes.status, 200);
      const batchJson = (await batchRes.json()) as any;
      assert.equal(batchJson.summary.activated, 2);
      assert.equal(batchJson.summary.errors, 0);

      for (const item of batchJson.results) {
        assert.equal(item.status, 'ACTIVATED');
        assert.equal(item.requiereCambioCredenciales, true);
        assert.ok(typeof item.temporaryPassword === 'string' && item.temporaryPassword.length >= 16);
        const savedDoc = mockFs.docs.get(`cuentas/${item.cuentaUid}`);
        assert.ok(savedDoc, 'La cuenta histórica debe conservar su UID exacto');
        assert.equal('password' in savedDoc!, false, 'Nunca guardar contraseñas en claro en Firestore');
        const linkDoc = mockFs.docs.get(`auth_links/${item.firebaseUid}`);
        assert.equal(linkDoc?.cuentaUid, item.cuentaUid, 'auth_links debe apuntar al UID histórico exacto');
      }

      // 3) Alta preparada de Arquero (en mock aislado) sin alterar ADMIN1 ni ADMIN2
      const admin1Before = JSON.stringify(mockFs.docs.get('cuentas/admin-1-uid'));
      const admin2Before = JSON.stringify(mockFs.docs.get('cuentas/admin-2-uid'));
      const arqueroRes = await fetch(`${apiBase}/api/admin/cuentas/provisionar-admin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin1DirectToken}`,
        },
        body: JSON.stringify({
          username: 'Arquero',
          nombre: 'Arquero',
          generateTemporaryPassword: true,
        }),
      });
      assert.equal(arqueroRes.status, 201);
      const arqueroJson = (await arqueroRes.json()) as any;
      assert.equal(arqueroJson.cuenta.rol, 'ADMIN');
      assert.equal(arqueroJson.cuenta.username, 'arquero');
      assert.equal(arqueroJson.cuenta.email, 'arquero@grupo.local');
      assert.equal(arqueroJson.cuenta.personaId, null);
      assert.equal(arqueroJson.cuenta.requiereCambioCredenciales, true);
      assert.ok(
        typeof arqueroJson.temporaryPassword === 'string' && arqueroJson.temporaryPassword.length >= 16
      );
      assert.equal(JSON.stringify(mockFs.docs.get('cuentas/admin-1-uid')), admin1Before);
      assert.equal(JSON.stringify(mockFs.docs.get('cuentas/admin-2-uid')), admin2Before);

      // Reintento duplicado de Arquero rechazado con 409
      const dupRes = await fetch(`${apiBase}/api/admin/cuentas/provisionar-admin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin1DirectToken}`,
        },
        body: JSON.stringify({ username: 'arquero', generateTemporaryPassword: true }),
      });
      assert.equal(dupRes.status, 409);
    });

    // -----------------------------------------------------------------------
    // R-08: Integridad de firestore.rules, Aviso v4 y ausencia de Google público
    // -----------------------------------------------------------------------
    await test('R-08: firestore.rules y proteccionDatosAviso.ts intactos (SHA-256 exacto) y LoginPage sin Google público', () => {
      const repoRoot = process.cwd();
      const rulesSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(repoRoot, 'firestore.rules')))
        .digest('hex');
      assert.equal(
        rulesSha,
        '55482fe4bce52416f041490dd2a1dcdd29dc65fc85685f59b67bdc9a5b29ba24',
        'firestore.rules NO debe haberse modificado'
      );

      const avisoSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(repoRoot, 'src/constants/proteccionDatosAviso.ts')))
        .digest('hex');
      assert.equal(
        avisoSha,
        '09868a8a1dd5f5d7274f422b2a5862e578119d8c504a7d769ba90ffd432dd666',
        'proteccionDatosAviso.ts NO debe haberse modificado'
      );

      const loginPageSrc = fs.readFileSync(path.join(repoRoot, 'src/pages/LoginPage.tsx'), 'utf8');
      assert.equal(loginPageSrc.includes('btn-login-google'), false);
      assert.equal(loginPageSrc.includes('loginWithGoogleViaServer'), false);
      assert.equal(buildCanonicalTechnicalEmail('Arquero'), 'arquero@grupo.local');
    });

    // -----------------------------------------------------------------------
    // R-09: Diagnóstico cruzado de solo lectura (/cuentas + /auth_links + Auth)
    //       y garantía estricta de cero datos personales/secretos en salida
    // -----------------------------------------------------------------------
    await test('R-09: Diagnóstico cruzado detecta discrepancias /cuentas vs /auth_links, evita duplicar vínculos B2 en B1 y produce informe 100 % anonimizado', () => {
      const salt = 'sal_secreta_no_imprimir_999';
      const pwd = 'PasswordSecretaNoImprimir#2026';
      const shaHex = crypto.createHash('sha256').update(`${salt}:${pwd}`, 'utf8').digest('hex');

      const summary = diagnoseAccountRecoveryReadOnly({
        projectId: 'startup-sanctuary-sln7n',
        cuentas: [
          {
            uid: 'admin-google-only',
            username: 'Admin 1',
            email: 'admin1@grupo.local',
            nombre: 'PersonaPrivadaUno',
            rol: 'ADMIN',
            tipoServicio: 'US',
            activo: true,
            passwordHash: shaHex,
            passwordSalt: salt,
          },
          {
            uid: 'cuenta-ya-b2',
            username: 'rol1activo',
            email: 'rol1activo@grupo.local',
            nombre: 'PersonaPrivadaDos',
            rol: 'USUARIO',
            tipoServicio: 'US',
            activo: true,
            passwordHash: shaHex,
            passwordSalt: salt,
          },
          {
            uid: 'cuenta-b1-recuperable',
            username: 'GarcíaRol1',
            email: 'garcia.rol1@portal.es',
            nombre: 'PersonaPrivadaTres',
            rol: 'USUARIO',
            tipoServicio: 'US',
            activo: true,
            passwordHash: shaHex,
            passwordSalt: salt,
            tokenValidAfter: 1730000000000,
          },
          {
            uid: 'cuenta-b2-sin-hash',
            username: 'rol2pendiente',
            email: 'rol2pendiente@grupo.local',
            nombre: 'PersonaPrivadaCuatro',
            rol: 'USUARIO',
            tipoServicio: 'US',
            activo: true,
            requiereCambioCredenciales: true,
          },
          {
            uid: 'cuenta-baja',
            username: 'bajaus',
            rol: 'USUARIO',
            tipoServicio: 'US',
            activo: false,
          },
        ],
        existingFirebaseUsers: [
          {
            localId: 'fb-google-admin1',
            email: 'titularprivado@gmail.com',
            providerUserInfo: [{ providerId: 'google.com' }],
          },
          {
            localId: 'fb-b2-rol1',
            email: 'rol1activo@portal.local',
            passwordHash: 'base64dummyhash==',
            providerUserInfo: [{ providerId: 'password' }],
          },
        ],
        authLinks: [
          { firebaseUid: 'fb-google-admin1', cuentaUid: 'admin-google-only' },
          { firebaseUid: 'fb-b2-rol1', cuentaUid: 'cuenta-ya-b2' },
          { firebaseUid: 'fb-bad-missing' },
          { firebaseUid: 'fb-bad-space', cuentaUid: ' cuenta-b1-recuperable ' },
          { firebaseUid: 'fb-bad-disabled', cuentaUid: 'cuenta-b2-sin-hash', activo: false },
          { firebaseUid: 'fb-bad-dangling', cuentaUid: 'cuenta-inexistente' },
          { firebaseUid: 'fb-bad-orphan', cuentaUid: 'cuenta-b2-sin-hash' },
        ],
      });

      assert.equal(summary.totals.firestoreCuentasTotal, 5);
      assert.equal(summary.totals.firestoreCuentasActive, 4);
      assert.equal(summary.totals.firestoreCuentasDisabled, 1);
      assert.equal(summary.totals.firebaseAuthTotal, 2);
      assert.equal(summary.totals.firebaseAuthPasswordCount, 1);
      assert.equal(summary.totals.firebaseAuthGoogleOnlyCount, 1);
      assert.equal(summary.recoveryStateActiveAccounts.alreadyActivePasswordViaAuthLink, 1);
      // admin-google-only y cuenta-b1-recuperable tienen hash importable y no tienen contraseña aún;
      // cuenta-ya-b2 NO debe reimportarse porque ya tiene contraseña activa vía /auth_links!
      assert.equal(summary.recoveryStateActiveAccounts.recoverableB1PreservingPassword, 2);
      assert.equal(summary.recoveryStateActiveAccounts.requiresB2IndividualReset, 1);
      assert.equal(summary.discrepancies.authLinkMissingCuentaUid, 1);
      assert.equal(summary.discrepancies.authLinkWhitespaceCuentaUid, 1);
      assert.equal(summary.discrepancies.authLinkDisabled, 1);
      assert.equal(summary.discrepancies.authLinkDanglingCuenta, 1);
      assert.equal(summary.discrepancies.authLinkOrphanFirebaseUid, 1);
      assert.equal(summary.discrepancies.googleOnlyLinkedWithoutPassword, 1);
      assert.equal(summary.discrepancies.legacyMsTokenValidAfter, 1);
      assert.equal(summary.discrepancies.legacyUsernameNeedsNormalization, 2);
      assert.equal(summary.discrepancies.legacyInternalDomainInAuth, 1);

      const report = formatAnonymizedDiagnosticReport(summary);
      for (const secretOrPii of [
        salt,
        pwd,
        shaHex,
        'PersonaPrivadaUno',
        'PersonaPrivadaDos',
        'PersonaPrivadaTres',
        'PersonaPrivadaCuatro',
        'titularprivado@gmail.com',
        'garcia.rol1@portal.es',
        'rol1activo@portal.local',
        'admin-google-only',
        'cuenta-ya-b2',
      ]) {
        assert.equal(
          report.includes(secretOrPii),
          false,
          `El informe anonimizado JAMÁS debe exponer: ${secretOrPii}`
        );
      }
    });

    // -----------------------------------------------------------------------
    // R-10: Matriz de aislamiento de permisos para los 4 perfiles obligatorios
    //       (Arquero, ADMIN2, Rol 1 y Rol 2)
    // -----------------------------------------------------------------------
    await test('R-10: Matriz de acceso y aislamiento estricto de perfiles (Arquero, ADMIN2, Rol 1 y Rol 2)', async () => {
      // Buscar el UID de Arquero provisionado en R-07
      const arqueroEntry = mockAuth.usersByEmail.get('arquero@grupo.local');
      assert.ok(arqueroEntry, 'Arquero debe estar presente en el almacén de pruebas tras R-07');

      const arqueroInitialToken = signTestFirebaseIdToken({
        uid: arqueroEntry.localId,
        email: 'arquero@grupo.local',
        signInProvider: 'password',
      });
      // 0a) Antes del cambio obligatorio de clave temporal -> bloqueado con 403
      const prePwdChange = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${arqueroInitialToken}`,
        },
        body: JSON.stringify({
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }),
      });
      assert.equal(prePwdChange.status, 403, 'Arquero debe completar cambio obligatorio de clave antes de operar');

      // 0b) Completar cambio obligatorio de contraseña en primer acceso
      const arqueroFreshToken = signTestFirebaseIdToken({
        uid: arqueroEntry.localId,
        email: 'arquero@grupo.local',
        signInProvider: 'password',
        iat: Math.floor(Date.now() / 1000) + 2,
        authTime: Math.floor(Date.now() / 1000) + 2,
      });
      const arqueroPwdRes = await changePasswordViaServer({
        currentPassword: arqueroEntry.password,
        newPassword: 'Arquero#Definitiva2026!',
        expectedUsername: 'arquero',
        clientPasswordAdapter: {
          getCurrentUserIdentifier: () => 'arquero@grupo.local',
          getCurrentSignInProvider: () => 'password',
          reauthenticate: async () => {},
          updatePasswordAndRefreshToken: async () => arqueroFreshToken,
          fetchImpl: ((url: any, init?: any) => fetch(`${apiBase}${url}`, init)) as typeof fetch,
        },
      });
      assert.equal(arqueroPwdRes.success, true, `Cambio inicial de Arquero falló: ${arqueroPwdRes.error}`);

      // 0c) Antes de aceptar el Aviso v4, Arquero queda retenido con 451 en rutas protegidas
      // REVERSIÓN TEMPORAL (orden expresa): con el bloqueo desactivado no hay 451, pero la
      // aceptación del Aviso sigue registrándose igualmente.
      const preAviso = await fetch(`${apiBase}/api/admin/cuentas/estado-auth`, {
        headers: { Authorization: `Bearer ${arqueroFreshToken}` },
      });
      if (BLOQUEO_AVISO_PRIVACIDAD_Y_ALIAS_ACCESO_ACTIVO) {
        assert.equal(preAviso.status, 451, 'Arquero sin aceptación del Aviso v4 debe recibir 451');
      } else {
        assert.notEqual(preAviso.status, 451, 'Reversión temporal: no debe bloquear con 451');
      }

      const acceptRes = await fetch(`${apiBase}/api/proteccion-datos/aceptar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${arqueroFreshToken}`,
        },
        body: JSON.stringify({
          version: PROTECCION_DATOS_AVISO_VERSION,
          textoId: PROTECCION_DATOS_TEXTO_ID,
          aceptado: true,
        }),
      });
      assert.ok(
        acceptRes.status === 200 || acceptRes.status === 201,
        `Arquero debe poder registrar la aceptación del Aviso v4 (recibido ${acceptRes.status})`
      );
      const arqueroToken = arqueroFreshToken;

      const admin2Token = signTestFirebaseIdToken({
        uid: admin2FbUid,
        email: 'admin2@grupo.local',
        signInProvider: 'password',
      });
      const rol1Token = signTestFirebaseIdToken({
        uid: garciaFbUid,
        email: 'garcia.rol1@portal.es',
        signInProvider: 'password',
      });
      const rol2Token = signTestFirebaseIdToken({
        uid: lopezFbUid,
        email: 'lopezrol2@portal.local',
        signInProvider: 'password',
      });

      // 1) Arquero y ADMIN2 conservan perfil ADMIN y acceso a gestión de cuentas
      for (const [label, tok] of [
        ['Arquero', arqueroToken],
        ['ADMIN2', admin2Token],
      ] as const) {
        const me = await fetch(`${apiBase}/api/auth/me`, {
          headers: { Authorization: `Bearer ${tok}` },
        });
        assert.equal(me.status, 200, `${label} debe resolver /api/auth/me`);
        const meJson = (await me.json()) as any;
        assert.equal(meJson.cuenta?.rol, 'ADMIN', `${label} debe mantener rol ADMIN`);

        const est = await fetch(`${apiBase}/api/admin/cuentas/estado-auth`, {
          headers: { Authorization: `Bearer ${tok}` },
        });
        assert.equal(est.status, 200, `${label} debe poder consultar estado-auth`);
      }

      // 2) Rol 1 y Rol 2 acceden a su propio perfil USUARIO y reciben 403 en endpoints ADMIN
      for (const [label, tok, expectedUid] of [
        ['Rol 1', rol1Token, 'user-pers-garcia-1'],
        ['Rol 2', rol2Token, 'user-pers-lopez-2'],
      ] as const) {
        const me = await fetch(`${apiBase}/api/auth/me`, {
          headers: { Authorization: `Bearer ${tok}` },
        });
        assert.equal(me.status, 200, `${label} debe resolver /api/auth/me`);
        const meJson = (await me.json()) as any;
        assert.equal(meJson.cuenta?.rol, 'USUARIO', `${label} debe mantener rol USUARIO`);
        assert.equal(meJson.cuenta?.uid, expectedUid);

        const deniedEstado = await fetch(`${apiBase}/api/admin/cuentas/estado-auth`, {
          headers: { Authorization: `Bearer ${tok}` },
        });
        assert.equal(deniedEstado.status, 403, `${label} NO debe acceder a estado-auth`);

        const deniedProvision = await fetch(`${apiBase}/api/admin/cuentas/provisionar-admin`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tok}`,
          },
          body: JSON.stringify({ username: 'intruso', generateTemporaryPassword: true }),
        });
        assert.equal(deniedProvision.status, 403, `${label} NO debe poder crear administradores`);
      }
    });

    // -----------------------------------------------------------------------
    // R-11: Clasificación técnica estricta de identidades sin correo en Firebase Auth
    //       (caso real de 1 propietario con correo + 13 identidades sin correo),
    //       desglose por rol/unidad y recuperación B1 vía /auth_links sin sobrescribir
    // -----------------------------------------------------------------------
    await test('R-11: Clasificación técnica de identidades sin correo (sin asumir anónimas) + B1 seguro vía /auth_links sin sobrescribir localId', async () => {
      assert.equal(
        classifyFirebaseAuthUserProvider({ localId: 'u1', providerUserInfo: [] }),
        'NO_PROVIDER_NO_EMAIL'
      );
      assert.equal(
        classifyFirebaseAuthUserProvider({
          localId: 'u2',
          email: 'owner@gmail.com',
          providerUserInfo: [{ providerId: 'google.com' }],
        }),
        'GOOGLE_ONLY'
      );
      assert.equal(
        classifyFirebaseAuthUserProvider({
          localId: 'u3',
          phoneNumber: '+34600000000',
          providerUserInfo: [{ providerId: 'phone' }],
        }),
        'PHONE_ONLY'
      );
      assert.equal(
        classifyFirebaseAuthUserProvider({
          localId: 'u4',
          passwordHash: 'REDACTED',
          providerUserInfo: [],
        }),
        'NO_PROVIDER_NO_EMAIL'
      );
      assert.equal(
        classifyFirebaseAuthUserProvider({
          localId: 'u5',
          passwordHash: 'REDACTED',
          email: 'admin2@grupo.local',
          providerUserInfo: [{ providerId: 'password' }],
        }),
        'PASSWORD'
      );

      const saltA = 'sal_r11_a';
      const hashA = crypto.createHash('sha256').update(`${saltA}:ClaveR11A!2026`, 'utf8').digest('hex');
      const saltB = 'sal_r11_b';
      const hashB = crypto.createHash('sha256').update(`${saltB}:ClaveR11B!2026`, 'utf8').digest('hex');

      // Simulación del escenario reportado: 1 propietario con correo Google + 13 identidades sin correo
      // (2 coinciden con UID de /cuentas, 1 coincide con /auth_links, 10 sin vínculo)
      const fbUsers = [
        {
          localId: 'fb-owner-google',
          email: 'propietario.privado@gmail.com',
          providerUserInfo: [{ providerId: 'google.com' }],
        },
        { localId: 'admin-2-uid', providerUserInfo: [] }, // coincide con /cuentas/admin-2-uid
        { localId: 'u-rol1-us', providerUserInfo: [] }, // coincide con /cuentas/u-rol1-us
        { localId: 'fb-noprov-linked', providerUserInfo: [] }, // coincide con /auth_links
        ...Array.from({ length: 10 }, (_, i) => ({
          localId: `fb-noprov-unlinked-${i + 1}`,
          providerUserInfo: [],
        })),
      ];

      const cuentas = [
        {
          uid: 'admin-2-uid',
          username: 'admin2',
          email: 'admin2@grupo.local',
          nombre: 'Admin Dos',
          rol: 'ADMIN',
          tipoServicio: 'GUARDIA',
          activo: true,
          passwordHash: hashA,
          passwordSalt: saltA,
        },
        {
          uid: 'u-rol1-us',
          personaId: 'p-us-1',
          username: 'martínrol1',
          email: 'martin.rol1@portal.es',
          nombre: 'Martín',
          rol: 'USUARIO',
          tipoServicio: 'US',
          activo: true,
          passwordHash: hashB,
          passwordSalt: saltB,
        },
        {
          uid: 'u-rol2-ug',
          personaId: 'p-ug-2',
          username: 'ruizrol2',
          email: 'ruiz.rol2@portal.local',
          nombre: 'Ruiz',
          rol: 'USUARIO',
          tipoServicio: 'GUARDIA',
          activo: true,
        },
      ];
      const personas = [
        { id: 'p-us-1', empleo: 'ROL 1', tipoServicio: 'US', grupo: 'US_SEGURIDAD', activo: true },
        { id: 'p-ug-2', empleo: 'ROL 2', tipoServicio: 'GUARDIA', grupo: 'GRUPO 1', activo: true },
      ];
      const authLinks = [
        { firebaseUid: 'fb-noprov-linked', cuentaUid: 'u-rol2-ug', authMethod: 'LEGACY_UNCLASSIFIED' },
      ];

      const diag = diagnoseAccountRecoveryReadOnly({
        cuentas,
        authLinks,
        existingFirebaseUsers: fbUsers,
        personas,
      });

      assert.equal(diag.totals.firebaseAuthTotal, 14);
      assert.equal(diag.firebaseAuthBreakdown.googleOnly, 1);
      assert.equal(diag.firebaseAuthBreakdown.password, 0);
      assert.equal(diag.firebaseAuthBreakdown.noProviderNoEmailTotal, 13);
      assert.equal(diag.firebaseAuthBreakdown.noProviderNoEmailMatchingCuentaUid, 2);
      assert.equal(diag.firebaseAuthBreakdown.noProviderNoEmailMatchingAuthLink, 1);
      assert.equal(diag.firebaseAuthBreakdown.noProviderNoEmailUnlinked, 10);
      assert.equal(diag.roleBreakdownActive.ADMIN, 1);
      assert.equal(diag.roleBreakdownActive.ROL_1, 1);
      assert.equal(diag.roleBreakdownActive.ROL_2, 1);
      assert.equal(diag.totals.firestoreUsActive, 1);
      assert.equal(diag.totals.firestoreUgActive, 2);
      assert.equal(diag.discrepancies.legacyInternalDomainInFirestoreCuentas, 2);

      // Con linked B1 seguro: las 2 cuentas con hash cuyo UID existía sin correo/contraseña
      // son recuperables vía /auth_links SIN sobrescribir ningún localId existente
      assert.equal(diag.recoveryStateActiveAccounts.recoverableB1PreservingPassword, 2);
      assert.equal(diag.recoveryStateActiveAccounts.recoverableB1DirectUid, 0);
      assert.equal(diag.recoveryStateActiveAccounts.recoverableB1ViaAuthLink, 2);
      assert.equal(diag.recoveryStateActiveAccounts.requiresB2IndividualReset, 1);

      // Invariante de contabilidad 100 % exacta de cuentas activas
      const accounted =
        diag.recoveryStateActiveAccounts.alreadyActivePasswordDirect +
        diag.recoveryStateActiveAccounts.alreadyActivePasswordViaAuthLink +
        diag.recoveryStateActiveAccounts.recoverableB1PreservingPassword +
        diag.recoveryStateActiveAccounts.requiresB2IndividualReset +
        diag.recoveryStateActiveAccounts.existingLocalIdWithoutPassword +
        diag.recoveryStateActiveAccounts.blockedCollisions;
      assert.equal(accounted, diag.totals.firestoreCuentasActive);

      const safeLinkedPlan = buildSafeB1MigrationPlan({
        cuentas,
        authLinks,
        existingFirebaseUsers: fbUsers,
        allowLinkedUidWhenLocalIdHasNoPassword: true,
      });
      assert.equal(safeLinkedPlan.authLinksToCreate.length, 2);
      assert.equal(
        safeLinkedPlan.authLinksToCreate[0].firebaseUid,
        buildDeterministicLinkedB1Uid('admin-2-uid')
      );
      assert.equal(safeLinkedPlan.authLinksToCreate[0].cuentaUid, 'admin-2-uid');
      assert.equal(safeLinkedPlan.authLinksToCreate[0].mode, 'LINKED_NON_OVERWRITE_UID');

      const report = formatAnonymizedDiagnosticReport(diag);
      assert.ok(report.includes('Sin proveedor y sin correo'));
      assert.equal(report.includes('propietario.privado@gmail.com'), false);
      assert.equal(report.includes('admin-2-uid'), false);
      assert.equal(report.includes(hashA), false);
    });

    // -----------------------------------------------------------------------
    // R-12: Respaldo de solo lectura cuando el usuario teclea explícitamente
    //       un dominio interno heredado (@portal.es / @portal.local)
    // -----------------------------------------------------------------------
    await test('R-12: Login tolera entrada explícita con @portal.es/@portal.local cayendo a @grupo.local, sin afectar correos externos', async () => {
      const legacyTyped = buildLoginTechnicalIdentifierCandidates('garcia.rol1@portal.es');
      assert.equal(legacyTyped.valid, true);
      assert.equal(legacyTyped.primaryTechnicalId, 'garcia.rol1@portal.es');
      assert.ok(legacyTyped.fallbackTechnicalIds.includes('garcia.rol1@grupo.local'));
      assert.ok(legacyTyped.fallbackTechnicalIds.includes('garciarol1@grupo.local'));

      const externalTyped = buildLoginTechnicalIdentifierCandidates('externo@gmail.com');
      assert.equal(externalTyped.valid, true);
      assert.equal(externalTyped.primaryTechnicalId, 'externo@gmail.com');
      assert.deepEqual(externalTyped.fallbackTechnicalIds, []);
    });

    // -----------------------------------------------------------------------
    // R-13: Guardas de seguridad del orquestador Zero-IAM (codec REST, manifiesto
    //       SHA-256, allowOverwrite=false y bloqueo de Arquero antes de recuperar)
    // -----------------------------------------------------------------------
    await test('R-13: Orquestador Zero-IAM valida codec Firestore, integridad SHA-256, allowOverwrite=false y bloquea Arquero si quedan cuentas pendientes', async () => {
      // 1) Codec Firestore REST v1 roundtrip
      const encoded = encodeOpFirestoreFields({
        uid: 'admin-2-uid',
        activo: true,
        tokenValidAfter: 1760000000,
        personaId: null,
        tags: ['ADMIN', 'UG'],
        meta: { ok: true, count: 2 },
      });
      const decoded = decodeFirestoreDocument({
        name: 'projects/p/databases/d/documents/cuentas/admin-2-uid',
        fields: encoded,
      });
      assert.equal(decoded.id, 'admin-2-uid');
      assert.equal(decoded.data.activo, true);
      assert.equal(decoded.data.tokenValidAfter, 1760000000);
      assert.equal(decoded.data.personaId, null);
      assert.deepEqual(decoded.data.tags, ['ADMIN', 'UG']);
      assert.deepEqual(decoded.data.meta, { ok: true, count: 2 });

      // 2) Payload Identity Toolkit batchCreate siempre exige allowOverwrite: false
      const payload = buildBatchCreatePayload({
        batchKey: 'sha256_v1',
        hashKind: 'SHA256_V1',
        cliCommand: 'test',
        fileName: 'b1.json',
        users: [
          {
            localId: 'u-1',
            email: 'u1@grupo.local',
            emailVerified: false,
            passwordHash: 'AAAA',
            salt: 'BBBB',
            disabled: false,
          },
        ],
      });
      assert.equal(payload.allowOverwrite, false);
      assert.equal(payload.hashAlgorithm, 'SHA256');
      assert.equal(payload.rounds, 1);
      assert.equal(payload.passwordHashOrder, 'SALT_AND_PASSWORD');

      // 3) Verificación de integridad SHA-256 y permisos 700/600 del manifiesto de respaldo fuera de Git
      const tmpBackupDir = path.join(os.tmpdir(), `test-manifest-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
      try {
        createExclusivePrivateDirectory(tmpBackupDir);
        const samplePath = path.join(tmpBackupDir, 'firebase_auth_export_previo.json');
        const content = JSON.stringify({ users: [] });
        writePrivateFile(samplePath, content, { exclusive: true });
        const sha = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
        const manifestPath = path.join(tmpBackupDir, 'BACKUP_MANIFEST_SHA256.json');
        writePrivateFile(
          manifestPath,
          JSON.stringify({
            schemaVersion: 1,
            createdAtIso: new Date().toISOString(),
            projectId: 'test',
            firestoreDatabaseId: '(default)',
            files: [
              {
                fileName: 'firebase_auth_export_previo.json',
                collectionOrSource: 'firebase_auth',
                recordCount: 0,
                bytes: Buffer.byteLength(content, 'utf8'),
                sha256: sha,
              },
            ],
          }),
          { exclusive: true }
        );
        const okCheck = verifyBackupManifestIntegrity(tmpBackupDir);
        assert.equal(okCheck.valid, true);
        if (process.platform !== 'win32') {
          assert.equal(okCheck.directoryModeOctal, '700');
          assert.equal(okCheck.manifestModeOctal, '600');
          assert.equal(okCheck.fileModesOctal['firebase_auth_export_previo.json'], '600');

          // Debilitar permisos del manifiesto (644) debe fallar
          fs.chmodSync(manifestPath, 0o644);
          const weakManifest = verifyBackupManifestIntegrity(tmpBackupDir);
          assert.equal(weakManifest.valid, false);
          assert.ok(weakManifest.errors.some((e) => e.includes('manifiesto') || e.includes('600')));
          fs.chmodSync(manifestPath, 0o600);

          // Debilitar permisos del directorio (755) debe fallar
          fs.chmodSync(tmpBackupDir, 0o755);
          const weakDir = verifyBackupManifestIntegrity(tmpBackupDir);
          assert.equal(weakDir.valid, false);
          assert.ok(weakDir.errors.some((e) => e.includes('700')));
          fs.chmodSync(tmpBackupDir, 0o700);
        }

        // Alteración del archivo rompe la verificación SHA-256
        writePrivateFile(samplePath, JSON.stringify({ users: [{ localId: 'tampered' }] }));
        const tamperedCheck = verifyBackupManifestIntegrity(tmpBackupDir);
        assert.equal(tamperedCheck.valid, false);
        assert.ok(tamperedCheck.errors.some((e) => e.includes('SHA-256')));
      } finally {
        fs.rmSync(tmpBackupDir, { recursive: true, force: true });
      }

      // 4) Bloqueo estricto de Arquero mientras queden cuentas existentes pendientes o colisión
      const pwdTemp = generateSafeTemporaryPassword('arquero', 'Arquero', 16);
      assert.ok(pwdTemp.length >= 16);

      const gateBlockedPending = canProceedToCreateArquero({
        cuentas: [
          { uid: 'admin-2-uid', username: 'admin2', rol: 'ADMIN', activo: true },
        ],
        authLinks: [],
        existingFirebaseUsers: [],
      });
      assert.equal(gateBlockedPending.allowed, false);
      assert.equal(gateBlockedPending.pendingExistingActiveAccounts, 1);

      const gateBlockedCollision = canProceedToCreateArquero({
        cuentas: [
          { uid: 'admin-2-uid', username: 'admin2', rol: 'ADMIN', activo: true },
          { uid: 'existing-arq', username: 'Arquero', rol: 'ADMIN', activo: true },
        ],
        authLinks: [],
        existingFirebaseUsers: [
          { localId: 'admin-2-uid', email: 'admin2@grupo.local', providerUserInfo: [{ providerId: 'password' }] },
          { localId: 'existing-arq', email: 'arquero@grupo.local', providerUserInfo: [{ providerId: 'password' }] },
        ],
      });
      assert.equal(gateBlockedCollision.allowed, false);
      assert.equal(gateBlockedCollision.collisionDetected, true);

      const gateAllowed = canProceedToCreateArquero({
        cuentas: [
          { uid: 'admin-2-uid', username: 'admin2', rol: 'ADMIN', activo: true },
          { uid: 'u-rol1', username: 'garciarol1', rol: 'USUARIO', activo: true },
        ],
        authLinks: [],
        existingFirebaseUsers: [
          { localId: 'admin-2-uid', email: 'admin2@grupo.local', providerUserInfo: [{ providerId: 'password' }] },
          { localId: 'u-rol1', email: 'garciarol1@grupo.local', providerUserInfo: [{ providerId: 'password' }] },
        ],
      });
      assert.equal(gateAllowed.allowed, true);
      assert.equal(gateAllowed.pendingExistingActiveAccounts, 0);
    });

    // -----------------------------------------------------------------------
    // R-14: Diagnóstico Zero-IAM extremo a extremo: estrictamente solo lectura,
    //       directorio 700, archivos + manifiesto 600, fuera de Git/Vercel,
    //       sin sobrescribir respaldos anteriores, token solo en memoria y
    //       salida 100 % anonimizada
    // -----------------------------------------------------------------------
    await test('R-14: runFaseDiagnostico cumple solo lectura estricta, permisos 700/600, no sobrescritura, aislamiento Git/Vercel, token en memoria y anonimización total', async () => {
      const canaryToken = 'ya29.CANARY_SECRET_OAUTH_TOKEN_NEVER_PRINT_OR_SAVE_987654321';
      const secretSalt = 'sal_privada_r14_no_imprimir_777';
      const secretPwd = 'ClavePrivadaRealR14!2026';
      const secretHash = crypto.createHash('sha256').update(`${secretSalt}:${secretPwd}`, 'utf8').digest('hex');

      const mockAuthRecords = [
        {
          localId: 'fb-owner-privado-001',
          email: 'propietario.secreto@apellidoprivado.es',
          displayName: 'Propietario Privado',
          providerUserInfo: [{ providerId: 'google.com' }],
        },
        { localId: 'uid-admin2-privado', providerUserInfo: [] },
        { localId: 'fb-sin-correo-sin-vinculo-1', providerUserInfo: [] },
      ];
      const mockCollections: Record<string, Array<{ id: string; data: Record<string, any> }>> = {
        cuentas: [
          {
            id: 'uid-admin2-privado',
            data: {
              id: 'uid-admin2-privado',
              uid: 'uid-admin2-privado',
              username: 'admin2',
              email: 'admin2@grupo.local',
              nombre: 'Administrador Privado Dos',
              rol: 'ADMIN',
              tipoServicio: 'GUARDIA',
              activo: true,
              passwordHash: secretHash,
              passwordSalt: secretSalt,
            },
          },
          {
            id: 'uid-rol1-abad',
            data: {
              id: 'uid-rol1-abad',
              uid: 'uid-rol1-abad',
              personaId: 'pers-abad-1',
              username: 'abadrol1',
              email: 'abad.rol1@portal.es',
              nombre: 'Abad',
              rol: 'USUARIO',
              tipoServicio: 'US',
              activo: true,
              passwordHash: secretHash,
              passwordSalt: secretSalt,
            },
          },
          {
            id: 'uid-rol2-sinhash',
            data: {
              id: 'uid-rol2-sinhash',
              uid: 'uid-rol2-sinhash',
              personaId: 'pers-navarro-2',
              username: 'navarrorol2',
              email: 'navarro.rol2@portal.local',
              nombre: 'Navarro Fernández',
              rol: 'USUARIO',
              tipoServicio: 'GUARDIA',
              activo: true,
            },
          },
        ],
        auth_links: [
          {
            id: 'fb-owner-privado-001',
            data: {
              firebaseUid: 'fb-owner-privado-001',
              cuentaUid: 'uid-admin2-privado',
              authMethod: 'GOOGLE_RECOVERY',
            },
          },
        ],
        personas: [
          {
            id: 'pers-abad-1',
            data: { nombre: 'Abad', apellidos: 'Castaño', empleo: 'ROL 1', tipoServicio: 'US', grupo: 'US_SEGURIDAD', activo: true },
          },
          {
            id: 'pers-navarro-2',
            data: { nombre: 'Navarro', apellidos: 'Fernández', empleo: 'ROL 2', tipoServicio: 'GUARDIA', grupo: 'GRUPO 1', activo: true },
          },
        ],
        aceptaciones_proteccion_datos: [
          {
            id: 'uid-admin2-privado',
            data: { uid: 'uid-admin2-privado', version: PROTECCION_DATOS_AVISO_VERSION, estado: 'ACEPTADO' },
          },
        ],
      };

      const initialAuthSnapshot = JSON.stringify(mockAuthRecords);
      const initialFsSnapshot = JSON.stringify(mockCollections);
      const observedRequests: Array<{ method: string; url: string; authHeader: string }> = [];

      const mockFetch = (async (input: any, init?: any) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        const headers = (init?.headers || {}) as Record<string, string>;
        observedRequests.push({ method, url, authHeader: String(headers.Authorization || '') });
        assert.equal(method, 'GET', `El diagnóstico solo puede usar GET (recibido ${method})`);
        assert.equal(headers.Authorization, `Bearer ${canaryToken}`);

        if (url.includes('/accounts:batchGet')) {
          return new Response(JSON.stringify({ users: mockAuthRecords }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const match = url.match(/\/documents\/([^?]+)/);
        if (match) {
          const col = decodeURIComponent(match[1]);
          const docs = (mockCollections[col] || []).map((d) => ({
            name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${col}/${d.id}`,
            fields: encodeOpFirestoreFields(d.data),
          }));
          return new Response(JSON.stringify({ documents: docs }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: { message: 'NOT_FOUND' } }), { status: 404 });
      }) as typeof fetch;

      // 1) createReadOnlyFetch bloquea métodos de escritura y endpoints mutantes
      const guardedFetch = createReadOnlyFetch(mockFetch);
      await assert.rejects(
        () => guardedFetch('https://identitytoolkit.googleapis.com/v1/projects/p/accounts:batchCreate', { method: 'POST' }),
        /solo lectura/i
      );
      await assert.rejects(
        () => guardedFetch('https://firestore.googleapis.com/v1/projects/p/databases/d/documents/cuentas/u', { method: 'PATCH' }),
        /solo lectura/i
      );
      await assert.rejects(
        () => guardedFetch('https://identitytoolkit.googleapis.com/v1/projects/p/accounts:batchCreate', { method: 'GET' }),
        /endpoint de escritura bloqueado/i
      );

      // 2) Prohibido ubicar el respaldo dentro de cualquier repositorio Git
      assert.throws(
        () => assertPathOutsideGitRepository(path.join(process.cwd(), 'recuperacion_backups', 'prohibido')),
        /repositorio Git/i
      );
      const gitignoreText = fs.readFileSync(path.join(process.cwd(), '.gitignore'), 'utf8');
      const vercelignoreText = fs.readFileSync(path.join(process.cwd(), '.vercelignore'), 'utf8');
      for (const pat of ['recuperacion_backups/', 'recuperacion_zero_iam_privado/', 'BACKUP_MANIFEST_SHA256.json', 'firebase_auth_export_previo.json']) {
        assert.ok(gitignoreText.includes(pat), `.gitignore debe excluir ${pat}`);
        assert.ok(vercelignoreText.includes(pat), `.vercelignore debe excluir ${pat}`);
      }

      // 3) Ejecución real de runFaseDiagnostico fuera de Git
      const tempRoot = path.join(os.tmpdir(), `diag-r14-root-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
      const capturedStdout: string[] = [];
      try {
        const res1 = await runFaseDiagnostico(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-public-key' },
          {
            backupRoot: tempRoot,
            accessToken: canaryToken,
            fetchImpl: mockFetch,
            outputWriter: (txt) => capturedStdout.push(txt),
          }
        );

        // Solo lectura real: 0 escrituras, snapshots intactos
        assert.equal(observedRequests.length, 5);
        assert.ok(observedRequests.every((r) => r.method === 'GET'));
        assert.equal(JSON.stringify(mockAuthRecords), initialAuthSnapshot);
        assert.equal(JSON.stringify(mockCollections), initialFsSnapshot);

        // Permisos efectivos 700 (directorio exclusivo) y 600 (todos los archivos + manifiesto)
        assert.equal(res1.verifiedIntegrity.valid, true);
        if (process.platform !== 'win32') {
          assert.equal(fs.lstatSync(res1.backupDir).mode & 0o777, 0o700, 'Directorio exclusivo debe ser 700');
          assert.equal(fs.lstatSync(res1.manifestPath).mode & 0o777, 0o600, 'Manifiesto debe ser 600');
          for (const fname of REQUIRED_DIAGNOSTIC_BACKUP_FILES) {
            const fp = path.join(res1.backupDir, fname);
            assert.equal(fs.lstatSync(fp).mode & 0o777, 0o600, `Archivo sensible ${fname} debe ser 600`);
          }
        }

        // El token OAuth2 JAMÁS aparece ni en stdout ni en NINGÚN archivo guardado en disco
        const outText = capturedStdout.join('\n');
        assert.equal(outText.includes(canaryToken), false, 'Token OAuth2 no debe imprimirse');
        for (const fname of [...REQUIRED_DIAGNOSTIC_BACKUP_FILES, 'BACKUP_MANIFEST_SHA256.json']) {
          const content = fs.readFileSync(path.join(res1.backupDir, fname), 'utf8');
          assert.equal(content.includes(canaryToken), false, `Token OAuth2 no debe guardarse en ${fname}`);
        }

        // Informe 100 % anonimizado: cero correos, cero dominios externos personales, cero nombres, cero UIDs, cero hashes/sales, cero $HOME
        for (const forbidden of [
          canaryToken,
          secretSalt,
          secretPwd,
          secretHash,
          'propietario.secreto@apellidoprivado.es',
          '@apellidoprivado.es',
          'Propietario Privado',
          'Administrador Privado Dos',
          'Navarro Fernández',
          'Castaño',
          'uid-admin2-privado',
          'uid-rol1-abad',
          'uid-rol2-sinhash',
          'fb-owner-privado-001',
          'abad.rol1@portal.es',
          'navarro.rol2@portal.local',
          'abadrol1',
          'navarrorol2',
          os.homedir(),
        ]) {
          assert.equal(outText.includes(forbidden), false, `Salida anonimizada no debe contener: ${forbidden}`);
        }
        assert.ok(outText.includes('Clasificación por perfil (cuentas activas):'));
        assert.ok(outText.includes('ADMIN: activas=1'));
        assert.ok(outText.includes('ROL 1: activas=1'));
        assert.ok(outText.includes('ROL 2: activas=1'));
        assert.ok(outText.includes('Dominio externo (no técnico): 1'));
        assert.ok(outText.includes('Modificaciones realizadas en Firebase Auth o Firestore: 0 (SOLO LECTURA)'));

        // redactHomePath oculta $HOME con ~
        assert.equal(redactHomePath(path.join(os.homedir(), 'carpeta_privada')), '~/carpeta_privada');

        // 4) Nunca sobrescribe respaldos anteriores:
        //    (a) Reutilizar el mismo workDir es rechazado y preserva íntegro el respaldo previo
        const firstManifestBefore = fs.readFileSync(res1.manifestPath, 'utf8');
        await assert.rejects(
          () =>
            runFaseDiagnostico(
              { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-public-key' },
              { workDir: res1.backupDir, accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
            ),
          /ya existe/i
        );
        assert.equal(fs.readFileSync(res1.manifestPath, 'utf8'), firstManifestBefore);

        //    (b) Una segunda ejecución sobre el mismo backupRoot crea un directorio hermano independiente
        const res2 = await runFaseDiagnostico(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-public-key' },
          { backupRoot: tempRoot, accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.notEqual(res2.backupDir, res1.backupDir);
        assert.equal(verifyBackupManifestIntegrity(res1.backupDir, { requireCompleteDiagnosticSet: true }).valid, true);
        assert.equal(verifyBackupManifestIntegrity(res2.backupDir, { requireCompleteDiagnosticSet: true }).valid, true);

        // 5) assertAnonymizedDiagnosticOutput bloquea cualquier fuga accidental
        assert.throws(
          () =>
            assertAnonymizedDiagnosticOutput('Texto con fuga: propietario.secreto@apellidoprivado.es', {
              accessToken: canaryToken,
              cuentas: [],
              firebaseUsers: mockAuthRecords,
              projectId: PROJECT_ID,
            }),
          /correo/i
        );
        assert.throws(
          () =>
            assertAnonymizedDiagnosticOutput(`Texto con token: ${canaryToken}`, {
              accessToken: canaryToken,
              cuentas: [],
              firebaseUsers: [],
              projectId: PROJECT_ID,
            }),
          /token OAuth2/i
        );
        assert.throws(
          () =>
            assertAnonymizedDiagnosticOutput(`Texto con hash: ${secretHash}`, {
              accessToken: canaryToken,
              cuentas: [{ uid: 'u1', rol: 'ADMIN', passwordHash: secretHash, passwordSalt: secretSalt }],
              firebaseUsers: [],
              projectId: PROJECT_ID,
            }),
          /hash/i
        );
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    // -----------------------------------------------------------------------
    // R-15: Detención inmediata (fail-closed) ante falta de permisos, fallo
    //       de lectura o fallo de integridad sin crear respaldos parciales
    // -----------------------------------------------------------------------
    await test('R-15: runFaseDiagnostico se detiene inmediatamente (fail-closed) ante HTTP 403, fallo de lectura o JSON corrupto sin crear copias parciales ni filtrar el token', async () => {
      const canaryToken = 'ya29.CANARY_FAIL_CLOSED_TOKEN_001122334455';
      const baseTmp = path.join(os.tmpdir(), `diag-r15-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);

      try {
        // Caso 1: Falta permiso en Firebase Authentication (HTTP 403)
        const dir1 = path.join(baseTmp, 'caso_403_auth');
        const fetch403Auth = (async (input: any) => {
          const url = String(input);
          if (url.includes('/accounts:batchGet')) {
            return new Response(
              JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: `Missing firebaseauth.users.get for ${canaryToken}` } }),
              { status: 403, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ documents: [] }), { status: 200 });
        }) as typeof fetch;

        let err1Message = '';
        await assert.rejects(async () => {
          try {
            await runFaseDiagnostico(
              { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
              { workDir: dir1, accessToken: canaryToken, fetchImpl: fetch403Auth, outputWriter: () => {} }
            );
          } catch (e: any) {
            err1Message = String(e?.message || '');
            throw e;
          }
        }, /falta de permisos/i);
        assert.equal(err1Message.includes(canaryToken), false, 'El error HTTP 403 jamás debe filtrar el token OAuth2');
        assert.equal(fs.existsSync(dir1), false, 'No debe crear directorio de respaldo si falla un permiso');

        // Caso 2: Falta permiso en Firestore /cuentas (HTTP 403)
        const dir2 = path.join(baseTmp, 'caso_403_fs');
        const fetch403Fs = (async (input: any) => {
          const url = String(input);
          if (url.includes('/documents/cuentas')) {
            return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'Missing datastore.entities.list' } }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.includes('/accounts:batchGet')) {
            return new Response(JSON.stringify({ users: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ documents: [] }), { status: 200 });
        }) as typeof fetch;

        await assert.rejects(
          () =>
            runFaseDiagnostico(
              { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
              { workDir: dir2, accessToken: canaryToken, fetchImpl: fetch403Fs, outputWriter: () => {} }
            ),
          /falta de permisos/i
        );
        assert.equal(fs.existsSync(dir2), false, 'No debe crear copia parcial si falla lectura en Firestore');

        // Caso 3: Respuesta JSON corrupta en lectura de Firestore /auth_links
        const dir3 = path.join(baseTmp, 'caso_bad_json');
        const fetchBadJson = (async (input: any) => {
          const url = String(input);
          if (url.includes('/documents/auth_links')) {
            return new Response('<<<NOT_JSON>>>', { status: 200 });
          }
          if (url.includes('/accounts:batchGet')) {
            return new Response(JSON.stringify({ users: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ documents: [] }), { status: 200 });
        }) as typeof fetch;

        await assert.rejects(
          () =>
            runFaseDiagnostico(
              { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
              { workDir: dir3, accessToken: canaryToken, fetchImpl: fetchBadJson, outputWriter: () => {} }
            ),
          /JSON ilegible/i
        );
        assert.equal(fs.existsSync(dir3), false, 'No debe crear copia parcial ante respuesta JSON corrupta');
      } finally {
        fs.rmSync(baseTmp, { recursive: true, force: true });
      }
    });

    await test('R-16: Sonda dual aislada (SHA256_V1 + PBKDF2_SHA256 100000 rondas), login real, borrado y preservación 14/14', async () => {
      const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sonda_dual_b1_'));
      const backupDir = path.join(baseTmp, 'respaldo_sonda');
      const canaryToken = `ya29.SONDA_DUAL_TOKEN_${crypto.randomBytes(6).toString('hex')}`;

      try {
        // Sonda PBKDF2_SHA256 local verificada matemáticamente
        const pbkFixture = buildIsolatedB1Pbkdf2ProbeFixture({
          projectId: PROJECT_ID,
          syntheticPassword: 'ClavePbkdf2Sonda#2026!',
          rounds: 100000,
        });
        assert.equal(pbkFixture.equivalenceVerified, true);
        assert.equal(pbkFixture.rounds, 100000);
        assert.equal(pbkFixture.firebaseImportPayload.users[0].localId, 'probe-b1-pbkdf2-isolated-only');

        // Estado inicial realista: 14 identidades preexistentes (1 Google + 13 sin proveedor/email/teléfono)
        const authUsers = new Map<string, any>();
        authUsers.set('google-admin-exist-01', {
          localId: 'google-admin-exist-01',
          email: 'owner.google@gmail.com',
          providerUserInfo: [{ providerId: 'google.com' }],
          disabled: false,
        });
        for (let i = 1; i <= 13; i++) {
          const lid = `no-prov-exist-${String(i).padStart(2, '0')}`;
          authUsers.set(lid, { localId: lid, providerUserInfo: [], disabled: false });
        }

        // Cuenta PBKDF2 en Firestore para verificar detección automática de rondas
        const samplePbkSalt = crypto.randomBytes(16).toString('hex');
        const samplePbkHex = crypto.pbkdf2Sync('ClaveRealPbk#123!', samplePbkSalt, 100000, 32, 'sha256').toString('hex');
        const firestoreDocs: Record<string, Array<{ id: string; data: Record<string, any> }>> = {
          cuentas: [
            {
              id: 'hist-uid-pbk-01',
              data: {
                id: 'hist-uid-pbk-01',
                uid: 'hist-uid-pbk-01',
                username: 'usuariopbk',
                email: 'usuariopbk@grupo.local',
                nombre: 'Usuario PBK',
                rol: 'ADMIN',
                tipoServicio: 'GUARDIA',
                activo: true,
                passwordHash: `pbkdf2_sha256$100000$${samplePbkHex}`,
                passwordSalt: samplePbkSalt,
              },
            },
          ],
          auth_links: [],
          personas: [],
          aceptaciones_proteccion_datos: [],
        };

        const batchCreateAlgorithms: Array<{ algo: string; rounds: number; allowOverwrite: boolean }> = [];
        const deletedProbeIds: string[] = [];

        const mockFetch = (async (input: any, init?: RequestInit) => {
          const url = String(input);
          const method = String(init?.method || 'GET').toUpperCase();

          if (url.includes('/accounts:batchGet') && method === 'GET') {
            return new Response(JSON.stringify({ users: Array.from(authUsers.values()) }), { status: 200 });
          }
          if (url.includes('/accounts:batchCreate') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            batchCreateAlgorithms.push({
              algo: String(body.hashAlgorithm),
              rounds: Number(body.rounds),
              allowOverwrite: Boolean(body.allowOverwrite),
            });
            for (const u of body.users || []) {
              if (authUsers.has(u.localId) && body.allowOverwrite === false) {
                return new Response(JSON.stringify({ error: [{ index: 0, message: 'DUPLICATE_LOCAL_ID' }] }), { status: 200 });
              }
              authUsers.set(u.localId, {
                ...u,
                _hashAlgorithm: body.hashAlgorithm,
                _rounds: body.rounds,
                _passwordHashOrder: body.passwordHashOrder,
                providerUserInfo: [{ providerId: 'password' }],
              });
            }
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (url.includes('/accounts:signInWithPassword') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            const found = Array.from(authUsers.values()).find(
              (u) => String(u.email || '').toLowerCase() === String(body.email || '').toLowerCase()
            );
            if (!found || !found.passwordHash) {
              return new Response(JSON.stringify({ error: { message: 'EMAIL_NOT_FOUND' } }), { status: 400 });
            }
            // Verificar realmente el hash importado (SHA256 o PBKDF2_SHA256) igual que Identity Platform
            const expectedHash = Buffer.from(found.passwordHash, 'base64');
            const saltBytes = Buffer.from(found.salt || '', 'base64');
            const pwdBytes = Buffer.from(String(body.password || ''), 'utf8');
            let computed: Buffer;
            if (found._hashAlgorithm === 'SHA256') {
              assert.equal(found._passwordHashOrder, 'SALT_AND_PASSWORD');
              assert.equal(found._rounds, 1);
              computed = crypto.createHash('sha256').update(Buffer.concat([saltBytes, pwdBytes])).digest();
            } else if (found._hashAlgorithm === 'PBKDF2_SHA256') {
              computed = crypto.pbkdf2Sync(pwdBytes, saltBytes, Number(found._rounds), 32, 'sha256');
            } else {
              throw new Error(`Algoritmo inesperado: ${found._hashAlgorithm}`);
            }
            if (!crypto.timingSafeEqual(computed, expectedHash)) {
              return new Response(JSON.stringify({ error: { message: 'INVALID_PASSWORD' } }), { status: 400 });
            }
            return new Response(
              JSON.stringify({ idToken: `probe-tok:${found.localId}`, localId: found.localId, email: found.email }),
              { status: 200 }
            );
          }
          if (url.includes('/accounts:delete') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            const lid = String(body.idToken || '').replace(/^probe-tok:/, '');
            authUsers.delete(lid);
            deletedProbeIds.push(lid);
            return new Response(JSON.stringify({ kind: 'identitytoolkit#DeleteAccountResponse' }), { status: 200 });
          }
          for (const col of Object.keys(firestoreDocs)) {
            if (url.includes(`/documents/${col}`) && method === 'GET') {
              return new Response(
                JSON.stringify({
                  documents: firestoreDocs[col].map((d) => ({
                    name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${col}/${d.id}`,
                    fields: encodeOpFirestoreFields(d.data),
                  })),
                }),
                { status: 200 }
              );
            }
          }
          throw new Error(`Llamada inesperada: ${method} ${url}`);
        }) as typeof fetch;

        // 1. Crear copia previa verificada
        await runFaseDiagnostico(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          { workDir: backupDir, accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );

        // 2. Ejecutar sonda dual aislada (SHA256 + PBKDF2_SHA256)
        const probeLogs: string[] = [];
        const marker = await runFaseValidarSonda(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: (t) => probeLogs.push(t) }
        );

        assert.deepEqual(marker.validatedAlgorithms, ['SHA256_V1', 'PBKDF2_SHA256']);
        assert.deepEqual(marker.validatedPbkdf2Rounds, [100000]);
        assert.equal(marker.realSignInVerified, true);
        assert.equal(marker.cleanupVerified, true);
        assert.equal(marker.preExistingIdentitiesPreserved, true);
        assert.equal(marker.preExistingIdentitiesCount, 14);
        assert.equal(marker.realAccountsTouched, 0);

        assert.equal(batchCreateAlgorithms.length, 2);
        assert.deepEqual(batchCreateAlgorithms[0], { algo: 'SHA256', rounds: 1, allowOverwrite: false });
        assert.deepEqual(batchCreateAlgorithms[1], { algo: 'PBKDF2_SHA256', rounds: 100000, allowOverwrite: false });
        assert.deepEqual(deletedProbeIds, ['probe-b1-isolated-test-only', 'probe-b1-pbkdf2-isolated-only']);
        assert.equal(authUsers.size, 14, 'Tras borrar ambas sondas deben permanecer exactas las 14 identidades previas');

        const probeFileMode = fs.statSync(path.join(backupDir, 'PROBE_VALIDATED.json')).mode & 0o777;
        assert.equal(probeFileMode, 0o600, 'PROBE_VALIDATED.json debe tener permisos 600');
        assert.equal(probeLogs.join('\n').includes(canaryToken), false);
      } finally {
        fs.rmSync(baseTmp, { recursive: true, force: true });
      }
    });

    await test('R-17: Simulación fiel de producción (42 cuentas: 3 ADMIN + 18 Rol 1 + 21 Rol 2; 41 SHA256 + 1 PBKDF2; 14 identidades previas intactas; 0 writes /cuentas)', async () => {
      const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sim_prod_42_14_'));
      const backupDir = path.join(baseTmp, 'respaldo_42');
      const canaryToken = `ya29.B1_SIM42_TOKEN_${crypto.randomBytes(6).toString('hex')}`;

      try {
        // Construir topología EXACTA de producción:
        // 14 identidades preexistentes (1 Google + 13 sin proveedor/email/teléfono)
        const authUsers = new Map<string, any>();
        authUsers.set('fb-google-owner-uid', {
          localId: 'fb-google-owner-uid',
          email: 'propietario.privado@gmail.com',
          providerUserInfo: [{ providerId: 'google.com' }],
          disabled: false,
        });
        for (let i = 1; i <= 13; i++) {
          const lid = `fb-legacy-noprov-${String(i).padStart(2, '0')}`;
          authUsers.set(lid, { localId: lid, providerUserInfo: [], disabled: false });
        }
        const snapshotBefore = Array.from(authUsers.values()).map((u) => JSON.parse(JSON.stringify(u)));

        // 42 cuentas activas en Firestore: 3 ADMIN, 18 Rol 1, 21 Rol 2; 41 SHA256_V1 + 1 PBKDF2_SHA256
        const cuentasDocs: Array<{ id: string; data: Record<string, any> }> = [];
        const personasDocs: Array<{ id: string; data: Record<string, any> }> = [];
        const plainPasswordsByUid = new Map<string, { email: string; password: string }>();

        for (let i = 1; i <= 42; i++) {
          const uid = `hist-prod-uid-${String(i).padStart(3, '0')}`;
          const isAdmin = i <= 3;
          const isRol1 = i > 3 && i <= 21; // 18 cuentas
          const personaId = isAdmin ? null : `pers-${String(i).padStart(3, '0')}`;
          const username = isAdmin
            ? `adminhist${i}`
            : isRol1
              ? `rol1user${i}`
              : `rol2user${i}`;
          const email = `${username}@grupo.local`;
          const password = `ClaveHabitual#${i}!Safe2026`;
          const salt = crypto.randomBytes(16).toString('hex');
          // Cuenta #42 usa PBKDF2_SHA256 (100000 rondas); las 41 restantes usan SHA256_V1
          const passwordHash =
            i === 42
              ? `pbkdf2_sha256$100000$${crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex')}`
              : crypto.createHash('sha256').update(`${salt}:${password}`, 'utf8').digest('hex');

          plainPasswordsByUid.set(uid, { email, password });

          if (personaId) {
            personasDocs.push({
              id: personaId,
              data: {
                id: personaId,
                empleo: isRol1 ? 'Rol 1' : 'Rol 2',
                grupo: i % 2 === 0 ? 'G1' : 'G2',
                tipoServicio: i % 2 === 0 ? 'US' : 'GUARDIA',
                activo: true,
              },
            });
          }

          cuentasDocs.push({
            id: uid,
            data: {
              id: uid,
              uid,
              personaId,
              username,
              email,
              nombre: `Perfil Histórico ${i}`,
              rol: isAdmin ? 'ADMIN' : 'USUARIO',
              tipoServicio: i % 2 === 0 ? 'US' : 'GUARDIA',
              activo: true,
              passwordHash,
              passwordSalt: salt,
            },
          });
        }

        const authLinksDocs = new Map<string, Record<string, any>>();
        // Vínculo Google preexistente que JAMÁS debe sobrescribirse
        authLinksDocs.set('fb-google-owner-uid', {
          firebaseUid: 'fb-google-owner-uid',
          cuentaUid: 'hist-prod-uid-001',
          authMethod: 'GOOGLE_RECOVERY',
          activo: true,
        });

        let cuentasWritesCount = 0;
        let personasWritesCount = 0;
        let authLinkWritesWithMustNotExist = 0;

        const mockFetch = (async (input: any, init?: RequestInit) => {
          const url = String(input);
          const method = String(init?.method || 'GET').toUpperCase();

          if (url.includes('/accounts:batchGet') && method === 'GET') {
            return new Response(JSON.stringify({ users: Array.from(authUsers.values()) }), { status: 200 });
          }
          if (url.includes('/accounts:batchCreate') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            assert.equal(body.allowOverwrite, false, 'allowOverwrite debe ser siempre false');
            for (const u of body.users || []) {
              if (authUsers.has(u.localId)) {
                return new Response(JSON.stringify({ error: [{ index: 0, message: 'DUPLICATE_LOCAL_ID' }] }), { status: 200 });
              }
              authUsers.set(u.localId, {
                ...u,
                _hashAlgorithm: body.hashAlgorithm,
                _rounds: body.rounds,
                _passwordHashOrder: body.passwordHashOrder,
                providerUserInfo: [{ providerId: 'password' }],
              });
            }
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (url.includes('/accounts:signInWithPassword') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            const found = Array.from(authUsers.values()).find(
              (u) => String(u.email || '').toLowerCase() === String(body.email || '').toLowerCase()
            );
            if (!found || !found.passwordHash) {
              return new Response(JSON.stringify({ error: { message: 'EMAIL_NOT_FOUND' } }), { status: 400 });
            }
            const expectedHash = Buffer.from(found.passwordHash, 'base64');
            const saltBytes = Buffer.from(found.salt || '', 'base64');
            const pwdBytes = Buffer.from(String(body.password || ''), 'utf8');
            const computed =
              found._hashAlgorithm === 'SHA256'
                ? crypto.createHash('sha256').update(Buffer.concat([saltBytes, pwdBytes])).digest()
                : crypto.pbkdf2Sync(pwdBytes, saltBytes, Number(found._rounds), 32, 'sha256');
            if (!crypto.timingSafeEqual(computed, expectedHash)) {
              return new Response(JSON.stringify({ error: { message: 'INVALID_PASSWORD' } }), { status: 400 });
            }
            return new Response(
              JSON.stringify({ idToken: `tok:${found.localId}`, localId: found.localId, email: found.email }),
              { status: 200 }
            );
          }
          if (url.includes('/accounts:delete') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            const lid = String(body.idToken || '').replace(/^tok:/, '');
            authUsers.delete(lid);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (url.includes('/documents/cuentas') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: cuentasDocs.map((d) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/cuentas/${d.id}`,
                  fields: encodeOpFirestoreFields(d.data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/personas') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: personasDocs.map((d) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/personas/${d.id}`,
                  fields: encodeOpFirestoreFields(d.data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/aceptaciones_proteccion_datos') && method === 'GET') {
            return new Response(JSON.stringify({ documents: [] }), { status: 200 });
          }
          if (url.includes('/documents/auth_links') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: Array.from(authLinksDocs.entries()).map(([id, data]) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/auth_links/${id}`,
                  fields: encodeOpFirestoreFields(data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/auth_links/') && method === 'PATCH') {
            const parsedUrl = new URL(url);
            assert.equal(
              parsedUrl.searchParams.get('currentDocument.exists'),
              'false',
              'Todo /auth_links creado por B1 debe exigir currentDocument.exists=false para impedir sobrescrituras'
            );
            authLinkWritesWithMustNotExist += 1;
            const docId = decodeURIComponent(parsedUrl.pathname.split('/documents/auth_links/')[1]);
            assert.equal(authLinksDocs.has(docId), false, `Jamás sobrescribir auth_links/${docId}`);
            const body = JSON.parse(String(init?.body || '{}'));
            authLinksDocs.set(docId, decodeFirestoreDocument({ name: `.../auth_links/${docId}`, fields: body.fields }).data);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (url.includes('/documents/cuentas/') && method === 'PATCH') {
            cuentasWritesCount += 1;
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (url.includes('/documents/personas/') && method === 'PATCH') {
            personasWritesCount += 1;
            return new Response(JSON.stringify({}), { status: 200 });
          }
          throw new Error(`Llamada inesperada: ${method} ${url}`);
        }) as typeof fetch;

        // 1. Diagnóstico + copia verificada
        const diag = await runFaseDiagnostico(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          { workDir: backupDir, accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(diag.summary.roleBreakdownActive.ADMIN, 3);
        assert.equal(diag.summary.roleBreakdownActive.ROL_1, 18);
        assert.equal(diag.summary.roleBreakdownActive.ROL_2, 21);
        assert.equal(diag.summary.hashesInFirestore.sha256V1, 41);
        assert.equal(diag.summary.hashesInFirestore.pbkdf2Sha256, 1);
        assert.equal(diag.summary.recoveryStateActiveAccounts.recoverableB1DirectUid, 42);
        assert.equal(diag.summary.recoveryStateActiveAccounts.recoverableB1ViaAuthLink, 0);

        // 2. Precheck B1 (100 % solo lectura)
        const pre = await runFasePrecheckB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(pre.readyForStrictDirectUidB1, true);
        assert.equal(pre.strictDirectUidCount, 42);
        assert.equal(pre.preExistingFirebaseAuthCount, 14);
        assert.deepEqual(pre.risks.pbkdf2RoundsSet, [100000]);

        // 3. Bloqueo fail-closed si la sonda SOLO hubiera validado SHA256 y NO PBKDF2_SHA256
        writePrivateFile(
          path.join(backupDir, 'PROBE_VALIDATED.json'),
          JSON.stringify({ hashAlgorithm: 'SHA256', rounds: 1, realSignInVerified: true, cleanupVerified: true })
        );
        await assert.rejects(
          () =>
            runFaseEjecutarB1(
              { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
              backupDir,
              true,
              { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
            ),
          /PBKDF2_SHA256.*no ha sido validado/i
        );
        assert.equal(authUsers.size, 14, 'Ante bloqueo por sonda incompleta no debe importarse ninguna cuenta');

        // 4. Validar sonda dual (SHA256_V1 + PBKDF2_SHA256)
        await runFaseValidarSonda(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );

        // 5. Ejecutar B1 controlada en modo estricto UID directo
        const b1Logs: string[] = [];
        const b1Summary = await runFaseEjecutarB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          true,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: (t) => b1Logs.push(t) }
        );

        assert.equal(b1Summary.strictDirectUidMode, true);
        assert.equal(b1Summary.plannedUsersTotal, 42);
        assert.equal(b1Summary.importedUsers, 42);
        assert.equal(b1Summary.importErrors, 0);
        assert.equal(b1Summary.preExistingFirebaseAuthCount, 14);
        assert.equal(b1Summary.postFirebaseAuthCount, 56);
        assert.equal(b1Summary.preExistingIdentitiesPreservedIntact, 14);
        assert.equal(b1Summary.preExistingIdentitiesMissing, 0);
        assert.equal(b1Summary.preExistingIdentitiesAltered, 0);
        assert.equal(b1Summary.firestoreCuentasModified, 0);
        assert.equal(b1Summary.firestorePersonasModified, 0);
        assert.equal(cuentasWritesCount, 0, 'B1 JAMÁS debe modificar /cuentas');
        assert.equal(personasWritesCount, 0, 'B1 JAMÁS debe modificar /personas');
        assert.equal(authLinkWritesWithMustNotExist, 42);
        assert.equal(authLinksDocs.get('fb-google-owner-uid')?.authMethod, 'GOOGLE_RECOVERY', 'El vínculo Google previo debe quedar 100 % intacto');

        // Verificar conservación 14/14 con comparador independiente
        const cmp = comparePreExistingFirebaseAuthIdentities(snapshotBefore, Array.from(authUsers.values()));
        assert.equal(cmp.allPreservedIntact, true);
        assert.equal(cmp.preservedIntactCount, 14);

        // Verificar inicio de sesión real con contraseña habitual para ADMIN (SHA256), Rol 1 (SHA256) y Rol 2 (PBKDF2_SHA256 #42)
        for (const testUid of ['hist-prod-uid-001', 'hist-prod-uid-005', 'hist-prod-uid-042']) {
          const creds = plainPasswordsByUid.get(testUid)!;
          const loginResp = await mockFetch(
            'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=test-key',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email: creds.email, password: creds.password, returnSecureToken: true }),
            }
          );
          assert.equal(loginResp.status, 200, `Login con contraseña habitual debe funcionar para ${testUid}`);
          const loginJson: any = await loginResp.json();
          assert.equal(loginJson.localId, testUid, `El UID autenticado debe ser idéntico al UID histórico ${testUid}`);
        }

        // Confirmar ausencia total de PII/secretos en salida y resumen B1
        const summaryText = fs.readFileSync(path.join(backupDir, 'B1_EXECUTION_SUMMARY.json'), 'utf8');
        const combinedLogs = `${b1Logs.join('\n')}\n${summaryText}`;
        assert.equal(combinedLogs.includes(canaryToken), false);
        assert.equal(combinedLogs.includes('hist-prod-uid-001'), false);
        assert.equal(combinedLogs.includes('propietario.privado@gmail.com'), false);
        assert.equal((fs.statSync(path.join(backupDir, 'B1_EXECUTION_SUMMARY.json')).mode & 0o777), 0o600);
      } finally {
        fs.rmSync(baseTmp, { recursive: true, force: true });
      }
    });

    await test('R-18: Fallo aislado de 1 cuenta en B1 no afecta al resto y la deja limpia para B2 individual', async () => {
      const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b1_partial_fail_'));
      const backupDir = path.join(baseTmp, 'respaldo_partial');
      const canaryToken = `ya29.B1_PARTIAL_${crypto.randomBytes(6).toString('hex')}`;

      try {
        const authUsers = new Map<string, any>();
        authUsers.set('prev-google-01', {
          localId: 'prev-google-01',
          email: 'prev@gmail.com',
          providerUserInfo: [{ providerId: 'google.com' }],
          disabled: false,
        });
        const salt1 = crypto.randomBytes(16).toString('hex');
        const salt2 = crypto.randomBytes(16).toString('hex');
        const cuentasDocs = [
          {
            id: 'uid-ok-01',
            data: {
              id: 'uid-ok-01',
              uid: 'uid-ok-01',
              username: 'cuentaok',
              email: 'cuentaok@grupo.local',
              nombre: 'Cuenta OK',
              rol: 'ADMIN',
              tipoServicio: 'GUARDIA',
              activo: true,
              passwordHash: crypto.createHash('sha256').update(`${salt1}:PassOk#123!`, 'utf8').digest('hex'),
              passwordSalt: salt1,
            },
          },
          {
            id: 'uid-fail-02',
            data: {
              id: 'uid-fail-02',
              uid: 'uid-fail-02',
              username: 'cuentafallob1',
              email: 'cuentafallob1@grupo.local',
              nombre: 'Cuenta Fallo Aislado',
              rol: 'USUARIO',
              tipoServicio: 'US',
              activo: true,
              passwordHash: crypto.createHash('sha256').update(`${salt2}:PassFail#123!`, 'utf8').digest('hex'),
              passwordSalt: salt2,
            },
          },
        ];

        const createdAuthLinks: string[] = [];
        const mockFetch = (async (input: any, init?: RequestInit) => {
          const url = String(input);
          const method = String(init?.method || 'GET').toUpperCase();

          if (url.includes('/accounts:batchGet') && method === 'GET') {
            return new Response(JSON.stringify({ users: Array.from(authUsers.values()) }), { status: 200 });
          }
          if (url.includes('/accounts:batchCreate') && method === 'POST') {
            const body = JSON.parse(String(init?.body || '{}'));
            const errs: Array<{ index: number; message: string }> = [];
            (body.users || []).forEach((u: any, idx: number) => {
              if (u.localId === 'uid-fail-02') {
                errs.push({ index: idx, message: 'INVALID_PASSWORD_HASH' });
                return;
              }
              authUsers.set(u.localId, { ...u, providerUserInfo: [{ providerId: 'password' }] });
            });
            return new Response(JSON.stringify(errs.length ? { error: errs } : {}), { status: 200 });
          }
          if (url.includes('/documents/cuentas') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: cuentasDocs.map((d) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/cuentas/${d.id}`,
                  fields: encodeOpFirestoreFields(d.data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/auth_links/') && method === 'PATCH') {
            const docId = decodeURIComponent(new URL(url).pathname.split('/documents/auth_links/')[1]);
            createdAuthLinks.push(docId);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (method === 'GET') {
            return new Response(JSON.stringify({ documents: [] }), { status: 200 });
          }
          throw new Error(`Llamada inesperada: ${method} ${url}`);
        }) as typeof fetch;

        await runFaseDiagnostico(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          { workDir: backupDir, accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        writePrivateFile(
          path.join(backupDir, 'PROBE_VALIDATED.json'),
          JSON.stringify({
            schemaVersion: 2,
            hashAlgorithm: 'SHA256',
            rounds: 1,
            validatedAlgorithms: ['SHA256_V1', 'PBKDF2_SHA256'],
            validatedPbkdf2Rounds: [100000],
            realSignInVerified: true,
            cleanupVerified: true,
          })
        );

        const summary = await runFaseEjecutarB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          true,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );

        assert.equal(summary.plannedUsersTotal, 2);
        assert.equal(summary.importedUsers, 1, 'La cuenta válida debe migrar sin verse afectada por el fallo de la otra');
        assert.equal(summary.importErrors, 1);
        assert.equal(summary.remainingForIndividualB2, 1, 'Solo la cuenta fallida queda pendiente para B2 individual');
        assert.equal(summary.preExistingIdentitiesPreservedIntact, 1);
        assert.deepEqual(createdAuthLinks, ['uid-ok-01'], 'Jamás crear /auth_links para una cuenta que falló en batchCreate');
        assert.equal(authUsers.has('uid-ok-01'), true);
        assert.equal(authUsers.has('uid-fail-02'), false);
      } finally {
        fs.rmSync(baseTmp, { recursive: true, force: true });
      }
    });

    await test('R-19 y R-20: Auditoría estado-b1 (solo lectura) y continuación idempotente continuar-b1 tras interrupción parcial (41/42 Auth, 20/42 links -> 42/42 sin duplicar)', async () => {
      const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b1_estado_continuar_'));
      const backupDir = path.join(baseTmp, 'respaldo_partial_42');
      const canaryToken = `ya29.ESTADO_CONT_TOKEN_${crypto.randomBytes(6).toString('hex')}`;

      try {
        // 14 identidades previas (1 Google + 13 sin proveedor)
        const authUsers = new Map<string, any>();
        authUsers.set('prev-google-01', {
          localId: 'prev-google-01',
          email: 'owner.priv@gmail.com',
          providerUserInfo: [{ providerId: 'google.com' }],
          disabled: false,
        });
        for (let i = 1; i <= 13; i++) {
          const lid = `prev-noprov-${String(i).padStart(2, '0')}`;
          authUsers.set(lid, { localId: lid, providerUserInfo: [], disabled: false });
        }

        // 42 cuentas activas (41 SHA256_V1 + 1 PBKDF2_SHA256)
        const cuentasDocs: Array<{ id: string; data: Record<string, any> }> = [];
        const personasDocs: Array<{ id: string; data: Record<string, any> }> = [];
        for (let i = 1; i <= 42; i++) {
          const uid = `hist-cont-uid-${String(i).padStart(3, '0')}`;
          const isAdmin = i <= 3;
          const personaId = isAdmin ? null : `pers-cont-${String(i).padStart(3, '0')}`;
          const username = isAdmin ? `admcont${i}` : `usrcont${i}`;
          const salt = crypto.randomBytes(16).toString('hex');
          const pwd = `ClaveCont#${i}!2026`;
          const passwordHash =
            i === 42
              ? `pbkdf2_sha256$100000$${crypto.pbkdf2Sync(pwd, salt, 100000, 32, 'sha256').toString('hex')}`
              : crypto.createHash('sha256').update(`${salt}:${pwd}`, 'utf8').digest('hex');

          if (personaId) {
            personasDocs.push({
              id: personaId,
              data: { id: personaId, empleo: i <= 21 ? 'Rol 1' : 'Rol 2', tipoServicio: i % 2 === 0 ? 'US' : 'GUARDIA', activo: true },
            });
          }
          cuentasDocs.push({
            id: uid,
            data: {
              id: uid,
              uid,
              personaId,
              username,
              email: `${username}@portal.es`,
              nombre: `Usuario ${i}`,
              rol: isAdmin ? 'ADMIN' : 'USUARIO',
              tipoServicio: i % 2 === 0 ? 'US' : 'GUARDIA',
              activo: true,
              passwordHash,
              passwordSalt: salt,
            },
          });
        }

        const authLinksDocs = new Map<string, Record<string, any>>();
        authLinksDocs.set('prev-google-01', {
          firebaseUid: 'prev-google-01',
          cuentaUid: 'hist-cont-uid-001',
          authMethod: 'GOOGLE_RECOVERY',
          activo: true,
        });

        let batchCreateCalls = 0;
        let authLinkPatchCalls = 0;
        const mockFetch = (async (input: any, init?: RequestInit) => {
          const url = String(input);
          const method = String(init?.method || 'GET').toUpperCase();
          if (url.includes('/accounts:batchGet') && method === 'GET') {
            return new Response(JSON.stringify({ users: Array.from(authUsers.values()) }), { status: 200 });
          }
          if (url.includes('/accounts:batchCreate') && method === 'POST') {
            batchCreateCalls += 1;
            const body = JSON.parse(String(init?.body || '{}'));
            assert.equal(body.allowOverwrite, false);
            for (const u of body.users || []) {
              assert.equal(authUsers.has(u.localId), false, `Jamás reimportar ${u.localId}`);
              authUsers.set(u.localId, { ...u, providerUserInfo: [{ providerId: 'password' }] });
            }
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (url.includes('/documents/cuentas') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: cuentasDocs.map((d) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/cuentas/${d.id}`,
                  fields: encodeOpFirestoreFields(d.data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/personas') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: personasDocs.map((d) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/personas/${d.id}`,
                  fields: encodeOpFirestoreFields(d.data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/aceptaciones_proteccion_datos') && method === 'GET') {
            return new Response(JSON.stringify({ documents: [] }), { status: 200 });
          }
          if (url.includes('/documents/auth_links') && method === 'GET') {
            return new Response(
              JSON.stringify({
                documents: Array.from(authLinksDocs.entries()).map(([id, data]) => ({
                  name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/auth_links/${id}`,
                  fields: encodeOpFirestoreFields(data),
                })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/documents/auth_links/') && method === 'PATCH') {
            authLinkPatchCalls += 1;
            const parsedUrl = new URL(url);
            assert.equal(parsedUrl.searchParams.get('currentDocument.exists'), 'false');
            const docId = decodeURIComponent(parsedUrl.pathname.split('/documents/auth_links/')[1]);
            assert.equal(authLinksDocs.has(docId), false, `Jamás sobrescribir /auth_links/${docId}`);
            const body = JSON.parse(String(init?.body || '{}'));
            authLinksDocs.set(docId, decodeFirestoreDocument({ name: `.../auth_links/${docId}`, fields: body.fields }).data);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          throw new Error(`Llamada inesperada: ${method} ${url}`);
        }) as typeof fetch;

        // 1. Copia previa verificada (14 identidades previas)
        await runFaseDiagnostico(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          { workDir: backupDir, accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        writePrivateFile(
          path.join(backupDir, 'PROBE_VALIDATED.json'),
          JSON.stringify({
            schemaVersion: 2,
            hashAlgorithm: 'SHA256',
            rounds: 1,
            validatedAlgorithms: ['SHA256_V1', 'PBKDF2_SHA256'],
            validatedPbkdf2Rounds: [100000],
            realSignInVerified: true,
            cleanupVerified: true,
          })
        );

        // 2. Estado inicial ANTES de B1 -> NO_INICIADA
        const estado0 = await runFaseEstadoB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(estado0.estadoB1, 'NO_INICIADA');
        assert.equal(estado0.cuentasRecuperadasEnAuth, 0);
        assert.equal(estado0.cuentasPendientesEnAuth, 42);
        assert.equal(estado0.identidadesPreviasPreservadas, 14);
        assert.equal(estado0.datosOperativosModificados, false);

        // 3. Simular interrupción parcial: 41 cuentas SHA256 importadas en Auth, pero solo 20 /auth_links creados y la #42 (PBKDF2) pendiente
        for (let i = 1; i <= 41; i++) {
          const uid = `hist-cont-uid-${String(i).padStart(3, '0')}`;
          const username = i <= 3 ? `admcont${i}` : `usrcont${i}`;
          authUsers.set(uid, {
            localId: uid,
            email: `${username}@grupo.local`,
            passwordHash: 'BASE64_IMPORTED',
            providerUserInfo: [{ providerId: 'password' }],
            disabled: false,
          });
          if (i <= 20) {
            authLinksDocs.set(uid, {
              firebaseUid: uid,
              cuentaUid: uid,
              authMethod: 'PASSWORD_LOCAL',
              technicalEmail: `${username}@grupo.local`,
            });
          }
        }

        // 4. Comprobar estado-b1 (100 % solo lectura) -> INTERRUMPIDA_PARCIAL
        const estadoParcial = await runFaseEstadoB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(estadoParcial.estadoB1, 'INTERRUMPIDA_PARCIAL');
        assert.equal(estadoParcial.cuentasRecuperadasEnAuth, 41);
        assert.equal(estadoParcial.cuentasPendientesEnAuth, 1);
        assert.equal(estadoParcial.pendientesPorAlgoritmo.PBKDF2_SHA256, 1);
        assert.equal(estadoParcial.vinculosCreados, 20);
        assert.equal(estadoParcial.vinculosPendientes, 22);
        assert.equal(estadoParcial.identidadesPreviasPreservadas, 14);
        assert.equal(estadoParcial.datosOperativosModificados, false);
        assert.equal(batchCreateCalls, 0, 'estado-b1 es 100 % solo lectura');
        assert.equal(authLinkPatchCalls, 0, 'estado-b1 es 100 % solo lectura');

        // 5. Ejecutar continuación idempotente continuar-b1 -> importa SOLO la #42 y crea SOLO los 22 /auth_links faltantes
        const cont = await runFaseContinuarB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          true,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(cont.alreadyRecoveredBeforeContinuation, 41);
        assert.equal(cont.newlyImportedInAuth, 1);
        assert.equal(cont.importErrors, 0);
        assert.equal(cont.totalRecoveredDirectUidAfter, 42);
        assert.equal(cont.authLinksCreated, 22);
        assert.equal(cont.authLinksAlreadyPresentSkipped, 20);
        assert.equal(cont.preExistingOriginalPreserved, 14);
        assert.equal(cont.postFirebaseAuthCount, 56);
        assert.equal(batchCreateCalls, 1);
        assert.equal(authLinkPatchCalls, 22);

        // 6. Re-verificar estado-b1 -> COMPLETADA 42/42, 42/42 links, 14/14 previas intactas, 0 cambios operativos
        const estadoFinal = await runFaseEstadoB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(estadoFinal.estadoB1, 'COMPLETADA');
        assert.equal(estadoFinal.cuentasRecuperadasEnAuth, 42);
        assert.equal(estadoFinal.cuentasPendientesEnAuth, 0);
        assert.equal(estadoFinal.vinculosCreados, 42);
        assert.equal(estadoFinal.vinculosPendientes, 0);
        assert.equal(estadoFinal.identidadesPreviasPreservadas, 14);
        assert.equal(estadoFinal.datosOperativosModificados, false);

        // 7. Re-ejecutar continuar-b1 una segunda vez demuestra idempotencia total (0 escrituras adicionales)
        const contNoop = await runFaseContinuarB1(
          { projectId: PROJECT_ID, firestoreDatabaseId: DATABASE_ID, apiKey: 'test-key' },
          backupDir,
          true,
          { accessToken: canaryToken, fetchImpl: mockFetch, outputWriter: () => {} }
        );
        assert.equal(contNoop.newlyImportedInAuth, 0);
        assert.equal(contNoop.authLinksCreated, 0);
        assert.equal(batchCreateCalls, 1);
        assert.equal(authLinkPatchCalls, 22);
      } finally {
        fs.rmSync(baseTmp, { recursive: true, force: true });
      }
    });
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await mockFs.stop();
  }

  console.log(`\nResultado suite recuperacionAccesoGeneral: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

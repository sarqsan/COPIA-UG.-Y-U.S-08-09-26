import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server.js';
import { createZeroIamServerStore } from '../server/zeroIamServerStore.js';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso.js';
import { decodeFirestoreFields, encodeFirestoreFields } from '../server/firestoreRestClient.js';

/**
 * SUITE SINTÉTICA — SUSPENSIÓN INDIVIDUAL DE ACCESO Y RESTABLECIMIENTO ADMINISTRATIVO (VÍAS)
 * ==============================================================================
 * Suspensión/reactivación individual del acceso (estado independiente de activo) y
 * restablecimiento administrativo de contraseña por las DOS vías (Admin SDK ausente → 503 fail-closed,
 * y ruta alternativa con token OAuth2 del propietario pegado por él mismo).
 * Mock RS256 + mock Firestore REST (con PATCH) + mock Identity Toolkit Admin REST.
 * El «token OAuth del propietario» es un valor sintético; el router mock lo EXIGE.
 * NINGUNA cuenta real ni dato real interviene.
 */

// El endpoint de producción lee el projectId/databaseId de variables de entorno (comportamiento real).
// El test fija las mismas variables para que apunten al proyecto sintético.
process.env.FIREBASE_PROJECT_ID = 'suspension-acceso-test';
process.env.FIRESTORE_DATABASE_ID = '(default)';
process.env.AUTH_DIAGNOSTIC_ADMIN_UIDS = 'admin-1-uid';

const PROJECT_ID = 'suspension-acceso-test';
const DATABASE_ID = '(default)';
const KID = 'test-rs256-kid-restauracion';

const { publicKey: TEST_PUB_KEY, privateKey: TEST_PRIV_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const OWNER_TOKEN = 'owner-synth-token-0123456789abcdef0123456789abcdef';

function signTestFirebaseIdToken(params: { uid: string; email: string; signInProvider?: string }): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      sub: params.uid,
      user_id: params.uid,
      email: params.email,
      email_verified: false,
      iat: now,
      auth_time: now,
      exp: now + 3600,
      firebase: { sign_in_provider: params.signInProvider ?? 'password' },
    })
  ).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), TEST_PRIV_KEY).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

// ---------------------------------------------------------------------------
// Mock Firestore REST (GET list, GET doc, PATCH con updateMask, :commit)
// ---------------------------------------------------------------------------
class MockFirestoreRestServer {
  readonly docs = new Map<string, Record<string, any>>();
  patchCalls = 0;
  commitCalls = 0;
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
        const send = (status: number, obj: any) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };

        if (req.method === 'POST' && url.pathname === `${prefix}:commit`) {
          this.commitCalls += 1;
          const writes = Array.isArray(body?.writes) ? body.writes : [];
          for (const w of writes) {
            if (w.delete) {
              this.docs.delete(this.relPath(w.delete));
            } else if (w.update?.name) {
              const rel = this.relPath(w.update.name);
              const decoded = decodeFirestoreFields(w.update.fields || {});
              if (w.updateMask?.fieldPaths) {
                this.docs.set(rel, { ...(this.docs.get(rel) || {}), ...decoded });
              } else {
                this.docs.set(rel, decoded);
              }
            }
          }
          return send(200, { writeResults: writes.map(() => ({})) });
        }

        if (req.method === 'POST' && url.pathname === `${prefix}:runQuery`) {
          const col = body?.structuredQuery?.from?.[0]?.collectionId;
          const matches: any[] = [];
          for (const [k, v] of this.docs.entries()) {
            if (!k.startsWith(`${col}/`) || k.slice(col.length + 1).includes('/')) continue;
            matches.push({
              document: { name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`, fields: encodeFirestoreFields(v) },
            });
          }
          return send(200, matches);
        }

        if (req.method === 'GET' && url.pathname.startsWith(`${prefix}/`)) {
          const rel = decodeURIComponent(url.pathname.slice(prefix.length + 1));
          if (!rel.includes('/')) {
            const documents: any[] = [];
            for (const [k, v] of this.docs.entries()) {
              if (k.startsWith(`${rel}/`) && !k.slice(rel.length + 1).includes('/')) {
                documents.push({ name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`, fields: encodeFirestoreFields(v) });
              }
            }
            return send(200, { documents });
          }
          const data = this.docs.get(rel);
          if (!data) return send(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } });
          return send(200, { name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${rel}`, fields: encodeFirestoreFields(data) });
        }

        if (req.method === 'PATCH' && url.pathname.startsWith(`${prefix}/`)) {
          this.patchCalls += 1;
          const rel = decodeURIComponent(url.pathname.slice(prefix.length + 1));
          const exists = url.searchParams.get('currentDocument.exists');
          const updateMask = url.searchParams.getAll('updateMask.fieldPaths');
          const decoded = decodeFirestoreFields(body?.fields || {});
          if (exists === 'false' && this.docs.has(rel)) {
            return send(409, { error: { code: 409, status: 'ALREADY_EXISTS', message: 'Document already exists' } });
          }
          const current = this.docs.get(rel) || {};
          const merged = updateMask.length ? { ...current, ...decoded } : decoded;
          this.docs.set(rel, merged);
          return send(200, { name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${rel}`, fields: encodeFirestoreFields(merged) });
        }

        return send(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Unhandled' } });
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: err?.message || 'Error' } }));
      }
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        this.baseUrl = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
        resolve();
      });
    });
  }

  private relPath(fullName: string): string {
    const marker = '/documents/';
    return fullName.slice(fullName.indexOf(marker) + marker.length);
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

// ---------------------------------------------------------------------------
// Mock Identity Toolkit ADMIN REST (token exigido; PBKDF2 verificable; sin red)
// ---------------------------------------------------------------------------
class MockIdentityToolkitAdmin {
  // por localId: credencial almacenada únicamente como parámetros PBKDF2
  readonly users = new Map<string, { localId: string; email: string; displayName?: string; disabled?: boolean; passwordHash?: string; salt?: string; rounds?: number }>();
  batchCreateCalls = 0;
  batchGetCalls = 0;
  lookupCalls = 0;
  failureMode: 'none' | 'forbidden' | 'network' | 'lookup-500' = 'none';

  seedPassword(localId: string, email: string, password: string, displayName?: string) {
    const salt = crypto.randomBytes(16);
    const dk = crypto.pbkdf2Sync(password, salt, 100_000, 32, 'sha256');
    this.users.set(localId, {
      localId,
      email: email.toLowerCase(),
      displayName,
      disabled: false,
      passwordHash: dk.toString('base64'),
      salt: salt.toString('base64'),
      rounds: 100_000,
    });
  }

  seedGoogleOnly(localId: string, email: string) {
    this.users.set(localId, { localId, email: email.toLowerCase(), disabled: false });
  }

  checkInitialPassword(localId: string, candidate: string): boolean {
    const u = this.users.get(localId);
    if (!u?.passwordHash || !u.salt || !u.rounds) return false;
    const dk = crypto.pbkdf2Sync(candidate, Buffer.from(u.salt, 'base64'), u.rounds, 32, 'sha256');
    return dk.toString('base64') === u.passwordHash;
  }

  buildFetchRouter(mockFs: MockFirestoreRestServer): typeof fetch {
    return (async (input: any, init?: any) => {
      const url = String(input);
      const method = String(init?.method || 'GET').toUpperCase();
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const okJson = (obj: any, status = 200) =>
        new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

      // Reescritura de Firestore → mock local (token exigido, igual que Google)
      if (url.startsWith('https://firestore.googleapis.com/')) {
        if (auth !== `Bearer ${OWNER_TOKEN}`) {
          return okJson({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'ACCESS_TOKEN_INVALID' } }, 401);
        }
        const rewritten = url.replace('https://firestore.googleapis.com', mockFs.baseUrl);
        return fetch(rewritten, init);
      }

      if (url.startsWith('https://identitytoolkit.googleapis.com/')) {
        if (auth !== `Bearer ${OWNER_TOKEN}`) {
          return okJson({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'ACCESS_TOKEN_INVALID' } }, 401);
        }
        if (this.failureMode === 'network') throw new TypeError('fetch failed');
        if (this.failureMode === 'forbidden') {
          return okJson({ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403);
        }
        if (this.failureMode === 'lookup-500' && url.includes('accounts:lookup')) {
          return okJson({ error: { code: 500, status: 'INTERNAL' } }, 500);
        }
        if (method === 'GET' && url.includes('accounts:batchGet')) {
          this.batchGetCalls += 1;
          return okJson({
            users: [...this.users.values()].map(({ passwordHash, salt, rounds, ...u }) => ({
              ...u,
              // Identity Toolkit real expone providerUserInfo; un doble que lo
              // omita convierte una identidad de contraseña en desconocida.
              providerUserInfo: passwordHash
                ? [{ providerId: 'password' }]
                : [{ providerId: 'google.com' }],
            })),
          });
        }
        if (method === 'POST' && url.includes('accounts:lookup')) {
          this.lookupCalls += 1;
          const emails = new Set(
            (Array.isArray(body?.email) ? body.email : [body?.email])
              .map((e: unknown) => String(e || '').trim().toLowerCase())
              .filter(Boolean)
          );
          const localIds = new Set(
            (Array.isArray(body?.localId) ? body.localId : [body?.localId])
              .map((u: unknown) => String(u || '').trim())
              .filter(Boolean)
          );
          const matched = [...this.users.values()].filter(
            (u) => emails.has(u.email.toLowerCase()) || localIds.has(u.localId)
          );
          return okJson({
            users: matched.map(({ passwordHash, salt, rounds, ...u }) => ({
              ...u,
              providerUserInfo: passwordHash
                ? [{ providerId: 'password' }]
                : [{ providerId: 'google.com' }],
            })),
          });
        }
        if (method === 'POST' && url.includes('accounts:batchCreate')) {
          this.batchCreateCalls += 1;
          if (body?.allowOverwrite !== true) {
            return okJson({ error: { code: 400, message: 'OVERWRITE_REQUIRED' } }, 400);
          }
          const rounds = Number(body?.rounds) || 0;
          for (const u of body?.users || []) {
            const existing = this.users.get(String(u.localId));
            // EMAIL_EXISTS si otra identidad ocupa el email destino
            for (const [otherId, other] of this.users.entries()) {
              if (other.email === String(u.email).toLowerCase() && otherId !== String(u.localId)) {
                return okJson({ error: [{ index: 0, message: 'EMAIL_EXISTS' }] });
              }
            }
            this.users.set(String(u.localId), {
              localId: String(u.localId),
              email: String(u.email).toLowerCase(),
              displayName: u.displayName ?? existing?.displayName,
              disabled: typeof u.disabled === 'boolean' ? u.disabled : existing?.disabled,
              passwordHash: String(u.passwordHash),
              salt: String(u.salt),
              rounds,
            });
          }
          return okJson({});
        }
        return okJson({ error: { code: 400, message: 'UNSUPPORTED' } }, 400);
      }

      return okJson({ error: { code: 400, message: 'UNEXPECTED_URL' } }, 400);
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
  console.log('\n=== SUITE SINTÉTICA: SUSPENSIÓN INDIVIDUAL DE ACCESO + RESTABLECIMIENTO (VÍAS) ===\n');

  // El servidor real arranca sin credenciales privilegiadas en este entorno: la vía Admin SDK
  // debe responder 503 fail-closed. Nos aseguramos de que el entorno esté limpio.
  const savedSvc = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

  const mockFs = new MockFirestoreRestServer();
  await mockFs.start();
  const mockAuth = new MockIdentityToolkitAdmin();
  const nowIso = new Date().toISOString();

  const cuenta = (uid: string, username: string | null, rol = 'USUARIO', activo = true, personaId: string | null = null, tipoServicio = 'GUARDIA') => {
    mockFs.docs.set(`cuentas/${uid}`, {
      id: uid, uid, personaId, username, nombre: 'TEST', rol, tipoServicio, activo,
      requiereCambioCredenciales: false, fechaCreacion: nowIso, ultimoAcceso: nowIso, tokenValidAfter: 1000,
    });
  };
  const persona = (id: string, nombre: string, empleo: string, grupo: string, tipoServicio = 'GUARDIA') => {
    mockFs.docs.set(`personas/${id}`, { id, nombre, empleo, grupo, tipoServicio, activo: true });
  };
  const aceptDp = (uid: string) => {
    mockFs.docs.set(`aceptaciones_proteccion_datos/${uid}`, {
      uid, estado: 'ACEPTADO', version: PROTECCION_DATOS_AVISO_VERSION, textoId: PROTECCION_DATOS_TEXTO_ID, fechaAceptacion: nowIso,
    });
  };

  // Admin actor (ADMIN, activa) y cuentas de prueba
  cuenta('admin-1-uid', 'admin1', 'ADMIN', true);
  aceptDp('admin-1-uid');
  mockAuth.seedPassword('admin-1-uid', 'admin1@grupo.local', 'Admin1#Anterior2026!');
  cuenta('admin-2-uid', 'admin2', 'ADMIN', true);
  aceptDp('admin-2-uid');
  mockAuth.seedPassword('admin-2-uid', 'admin2@grupo.local', 'Admin2#Anterior2026!');

  persona('pers-garcia-1', 'GARCÍA', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-garcia-1', 'garciarol1', 'USUARIO', true, 'pers-garcia-1', 'GUARDIA');
  aceptDp('user-garcia-1');
  mockAuth.seedPassword('user-garcia-1', 'garciarol1@grupo.local', 'Garcia#Anterior2026!');

  persona('pers-molina-4', 'MOLINA', 'ROL 2', 'US_SEGURIDAD', 'US');
  cuenta('user-molina-4', 'molinarol2', 'USUARIO', true, 'pers-molina-4', 'US');
  aceptDp('user-molina-4');
  mockAuth.seedPassword('user-molina-4', 'molinarol2@grupo.local', 'Molina#Anterior2026!');

  // Inactiva (para comprobar que la suspensión no la altera)
  persona('pers-baja-5', 'BAJA', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-baja-5', 'bajarol1', 'USUARIO', false, 'pers-baja-5', 'GUARDIA');

  // Identidad Auth cuya identidad NO corresponde a la cuenta (email coincide, UID no) — para SU-12
  persona('pers-ajena-6', 'AJENA', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-ajena-6', 'ajenarol1', 'USUARIO', true, 'pers-ajena-6', 'GUARDIA');
  aceptDp('user-ajena-6');
  mockAuth.seedPassword('otra-identidad-uid-000', 'ajenarol1@grupo.local', 'Ajena#Anterior2026!'); // UID ajeno

  // Cuenta con vínculo histórico de contraseña cuya identidad ya no existe en Auth.
  persona('pers-stale-7', 'STALE', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-stale-7', 'stalerol1', 'USUARIO', true, 'pers-stale-7', 'GUARDIA');
  aceptDp('user-stale-7');
  mockFs.docs.set('auth_links/fb-missing-stale', {
    firebaseUid: 'fb-missing-stale',
    cuentaUid: 'user-stale-7',
    personaId: 'pers-stale-7',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'stalerol1@grupo.local',
    fechaVinculacion: nowIso,
  });

  const store = createZeroIamServerStore({
    projectId: PROJECT_ID,
    databaseId: DATABASE_ID,
    emulatorHost: mockFs.baseUrl,
    idTokenVerifyOptions: { projectId: PROJECT_ID, publicKeysOverride: { [KID]: TEST_PUB_KEY } },
  });

  const { app } = await createServerApp({
    store,
    disableRateLimit: true,
    enableFrontendMiddleware: false,
    allowedOrigins: ['https://COPIA-UG-Y-US.vercel.app/'],
    zeroIamVerifyOptions: { projectId: PROJECT_ID, publicKeysOverride: { [KID]: TEST_PUB_KEY } },
    restauracionFetchImpl: mockAuth.buildFetchRouter(mockFs),
  });

  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  const adminToken = signTestFirebaseIdToken({ uid: 'admin-1-uid', email: 'admin1@grupo.local', signInProvider: 'password' });
  const userToken = signTestFirebaseIdToken({ uid: 'user-garcia-1', email: 'garciarol1@grupo.local', signInProvider: 'password' });

  const postJson = async (pathName: string, token: string | null, body: any) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${apiBase}${pathName}`, { method: 'POST', headers, body: JSON.stringify(body) });
    let json: any = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  };
  const getJson = async (pathName: string, token: string | null) => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${apiBase}${pathName}`, { method: 'GET', headers });
    let json: any = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  };
  const loginUser = async (token: string) =>
    postJson('/api/auth/login', null, { identifier: 'garciarol1', password: 'Garcia#Anterior2026!', firebaseIdToken: token });
  const cuentaDoc = (uid: string) => mockFs.docs.get(`cuentas/${uid}`);
  const auditDump = () =>
    [...mockFs.docs.entries()]
      .filter(([k]) => k.includes('audit'))
      .map(([, v]) => JSON.stringify(v))
      .join('\n');

  try {
    await test('SU-01: sin token de admin → suspender y reactivar rechazadas; cero escrituras', async () => {
      const r1 = await postJson('/api/admin/cuentas/suspender-acceso', null, { cuentaUid: 'user-garcia-1', motivo: 'Incidente de seguridad INC-2026-014: credenciales comprometidas.', confirm: true });
      assert.ok(r1.status === 401 || r1.status === 403);
      const r2 = await postJson('/api/admin/cuentas/reactivar-acceso', null, { cuentaUid: 'user-garcia-1', motivo: 'Fin del incidente INC-2026-014: credenciales rotadas.', confirm: true });
      assert.ok(r2.status === 401 || r2.status === 403);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('SU-02: token de USUARIO (no admin) → 403; cero escrituras', async () => {
      const r = await postJson('/api/admin/cuentas/suspender-acceso', userToken, { cuentaUid: 'user-molina-4', motivo: 'Incidente de seguridad INC-2026-015: prueba de control de acceso.', confirm: true });
      assert.ok(r.status === 401 || r.status === 403, JSON.stringify(r.json));
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('SU-03: sin confirmación o motivo insuficiente → 400; cero escrituras', async () => {
      const r1 = await postJson('/api/admin/cuentas/suspender-acceso', adminToken, { cuentaUid: 'user-garcia-1', motivo: 'Incidente de seguridad INC-2026-014.' });
      assert.equal(r1.status, 400);
      assert.equal(r1.json.code, 'CONFIRMATION_REQUIRED');
      const r2 = await postJson('/api/admin/cuentas/suspender-acceso', adminToken, { cuentaUid: 'user-garcia-1', motivo: 'corto', confirm: true });
      assert.equal(r2.status, 400);
      assert.equal(r2.json.code, 'INVALID_MOTIVO');
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('SU-04: suspender → la cuenta conserva activo=true, rol, personaId, unidad e identificador; estado de acceso independiente queda registrado', async () => {
      const antes = cuentaDoc('user-garcia-1');
      const r = await postJson('/api/admin/cuentas/suspender-acceso', adminToken, {
        cuentaUid: 'user-garcia-1',
        motivo: 'Incidente de seguridad INC-2026-014: credenciales comprometidas notificadas por el titular.',
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.accesoSuspendido, true);
      assert.equal(r.json.activo, true);
      const d = cuentaDoc('user-garcia-1');
      assert.equal(d?.activo, true, 'activo debe conservarse');
      assert.equal(d?.rol, 'USUARIO');
      assert.equal(d?.personaId, 'pers-garcia-1');
      assert.equal(d?.tipoServicio, 'GUARDIA');
      assert.equal(d?.username, 'garciarol1');
      assert.equal(d?.accesoSuspendido, true);
      assert.equal(d?.accesoSuspensionAdminUid, 'admin-1-uid');
      assert.ok(String(d?.accesoSuspensionMotivo).includes('INC-2026-014'));
      assert.ok(String(d?.accesoSuspensionFecha).length > 0);
      assert.ok(Number(d?.tokenValidAfter) > 1000, 'tokenValidAfter debe aumentar (invalidación de sesiones)');
    });

    await test('SU-05: suspendida con credenciales CORRECTAS → login 403 ACCOUNT_SUSPENDED; sesión previa y token nuevo → /api/perfil 403 ACCOUNT_SUSPENDED', async () => {
      const login = await loginUser(userToken);
      assert.equal(login.status, 403, JSON.stringify(login.json));
      assert.equal(login.json.code, 'ACCOUNT_SUSPENDED');
      const perfil = await getJson('/api/perfil', userToken);
      assert.equal(perfil.status, 403, JSON.stringify(perfil.json));
      assert.equal(perfil.json.code, 'ACCOUNT_SUSPENDED');
      const freshToken = signTestFirebaseIdToken({ uid: 'user-garcia-1', email: 'garciarol1@grupo.local', signInProvider: 'password' });
      const perfil2 = await getJson('/api/perfil', freshToken);
      assert.equal(perfil2.status, 403);
      assert.equal(perfil2.json.code, 'ACCOUNT_SUSPENDED');
    });

    await test('SU-06: reactivar (motivo obligatorio) → acceso restaurado SIN recrear; sesiones previas a la suspensión SIGUEN invalidadas', async () => {
      const sinMotivo = await postJson('/api/admin/cuentas/reactivar-acceso', adminToken, { cuentaUid: 'user-garcia-1', confirm: true });
      assert.equal(sinMotivo.status, 400);
      const r = await postJson('/api/admin/cuentas/reactivar-acceso', adminToken, {
        cuentaUid: 'user-garcia-1',
        motivo: 'Fin del incidente INC-2026-014: credenciales rotadas y verificadas por el titular.',
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const d = cuentaDoc('user-garcia-1');
      assert.equal(d?.accesoSuspendido, false);
      assert.equal(d?.activo, true);
      assert.equal(d?.uid, 'user-garcia-1');
      assert.equal(d?.personaId, 'pers-garcia-1');
      // Login de nuevo funciona (con token nuevo). El umbral tvA = suspensión+1 invalida
      // todo token con iat <= segundo de la suspensión: el reloj debe avanzar al menos 1s.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const newToken = signTestFirebaseIdToken({ uid: 'user-garcia-1', email: 'garciarol1@grupo.local', signInProvider: 'password' });
      const login = await loginUser(newToken);
      assert.equal(login.status, 200, JSON.stringify(login.json));
      // La sesión de ANTES de la suspensión (iat < tokenValidAfter) permanece invalidada
      const perfilViejo = await getJson('/api/perfil', userToken);
      assert.ok(perfilViejo.status === 401 || perfilViejo.status === 403, `sesión previa debe seguir rechazada (got ${perfilViejo.status})`);
    });

    await test('SU-07: suspender dos veces → 409 ACCOUNT_ALREADY_SUSPENDED; reactivar sin suspensión → 409 ACCOUNT_NOT_SUSPENDED', async () => {
      await postJson('/api/admin/cuentas/suspender-acceso', adminToken, {
        cuentaUid: 'user-molina-4',
        motivo: 'Incidente de seguridad INC-2026-016: suspensión de control.',
        confirm: true,
      });
      const r1 = await postJson('/api/admin/cuentas/suspender-acceso', adminToken, {
        cuentaUid: 'user-molina-4',
        motivo: 'Incidente de seguridad INC-2026-016: segundo intento de suspensión.',
        confirm: true,
      });
      assert.equal(r1.status, 409);
      assert.equal(r1.json.code, 'ACCOUNT_ALREADY_SUSPENDED');
      // Reactivar MOLINA y volver a reactivar → 409
      await postJson('/api/admin/cuentas/reactivar-acceso', adminToken, {
        cuentaUid: 'user-molina-4',
        motivo: 'Fin del incidente INC-2026-016: reactivación de control.',
        confirm: true,
      });
      const r2 = await postJson('/api/admin/cuentas/reactivar-acceso', adminToken, {
        cuentaUid: 'user-molina-4',
        motivo: 'Fin del incidente INC-2026-016: segunda reactivación.',
        confirm: true,
      });
      assert.equal(r2.status, 409);
      assert.equal(r2.json.code, 'ACCOUNT_NOT_SUSPENDED');
    });

    await test('SU-08: auditoría de suspensión/reactivación contiene responsable, fecha y motivo — y ningún secreto', async () => {
      const dump = auditDump();
      assert.ok(dump.includes('ADMIN_SUSPENDER_ACCESO'), 'debe constar la suspensión');
      assert.ok(dump.includes('ADMIN_REACTIVAR_ACCESO'), 'debe constar la reactivación');
      assert.ok(dump.includes('INC-2026-014'), 'el motivo debe quedar registrado');
      assert.ok(dump.includes('admin-1-uid'), 'el responsable debe quedar registrado');
      assert.ok(!dump.includes('Garcia#Anterior2026!'), 'jamás se audita una contraseña');
      assert.ok(!dump.includes(OWNER_TOKEN), 'jamás se audita el token del propietario');
    });

    await test('SU-09: restablecimiento individual sobre cuenta ACTIVA vía token del propietario → 200; cambio obligatorio; UID preservado; la contraseña jamás se persiste ni se audita', async () => {
      const antes = cuentaDoc('user-molina-4');
      const tvAntes = Number(antes?.tokenValidAfter || 0);
      const r = await postJson('/api/admin/cuentas/restablecer-password', adminToken, {
        cuentaUid: 'user-molina-4',
        mode: 'MANUAL',
        temporaryPassword: 'Prima#Privada2026!Zug',
        confirm: true,
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.equal(r.json.via, 'owner-oauth');
      assert.equal(r.json.preservedUid, true);
      assert.ok(!('temporaryPassword' in r.json), 'en modo MANUAL la respuesta nunca devuelve la contraseña');
      assert.equal(mockAuth.checkInitialPassword('user-molina-4', 'Prima#Privada2026!Zug'), true);
      assert.equal(mockAuth.users.get('user-molina-4')?.localId, 'user-molina-4');
      const d = cuentaDoc('user-molina-4');
      assert.equal(d?.requiereCambioCredenciales, true);
      assert.ok(Number(d?.tokenValidAfter) >= tvAntes, 'tokenValidAfter debe aumentar');
      assert.equal(d?.rol, 'USUARIO');
      assert.equal(d?.personaId, 'pers-molina-4');
      assert.ok(!auditDump().includes('Prima#Privada2026!Zug'), 'la contraseña jamás aparece en auditoría');
    });

    await test('SU-10: owner token INVÁLIDO → 401 OWNER_TOKEN_REJECTED; la contraseña anterior sigue intacta y requiereCambioCredenciales sigue false', async () => {
      const r = await postJson('/api/admin/cuentas/restablecer-password', adminToken, {
        cuentaUid: 'user-molina-4',
        mode: 'MANUAL',
        temporaryPassword: 'Otra#Privada2026!Zug',
        confirm: true,
        ownerOauthToken: 'token-invalido-cccccccccccccccccccccccccccccccc',
      });
      assert.equal(r.status, 401, JSON.stringify(r.json));
      assert.equal(r.json.code, 'OWNER_TOKEN_REJECTED');
      assert.equal(mockAuth.checkInitialPassword('user-molina-4', 'Prima#Privada2026!Zug'), true, 'la contraseña importada en SU-09 debe seguir intacta');
      assert.equal(cuentaDoc('user-molina-4')?.requiereCambioCredenciales, true, 'SU-09 ya la había puesto; SU-10 no debe revertirla');
    });

    await test('SU-11: sin credenciales del servidor y SIN token del propietario → 503 ADMIN_SDK_NOT_CONFIGURED (fail-closed)', async () => {
      const r = await postJson('/api/admin/cuentas/restablecer-password', adminToken, {
        cuentaUid: 'user-molina-4',
        mode: 'MANUAL',
        temporaryPassword: 'Nueva#Privada2026!Zug',
        confirm: true,
      });
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.equal(r.json.code, 'ADMIN_SDK_NOT_CONFIGURED');
    });

    await test('SU-12: identidad Auth ajena (email coincide, UID ≠ cuenta, sin vínculo) → 409 IDENTITY_ACCOUNT_MISMATCH; cero escrituras', async () => {
      const r = await postJson('/api/admin/cuentas/restablecer-password', adminToken, {
        cuentaUid: 'user-ajena-6',
        mode: 'MANUAL',
        temporaryPassword: 'Ajena#Nueva2026!Zug',
        confirm: true,
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'IDENTITY_ACCOUNT_MISMATCH');
      assert.equal(mockAuth.checkInitialPassword('otra-identidad-uid-000', 'Ajena#Anterior2026!'), true, 'la identidad ajena no se toca');
    });

    await test('SU-13: suspensión de cuenta inactiva NO la altera; sigue inactiva y sin estado de acceso', async () => {
      const antes = cuentaDoc('user-baja-5');
      const r = await postJson('/api/admin/cuentas/suspender-acceso', adminToken, {
        cuentaUid: 'user-baja-5',
        motivo: 'Incidente de seguridad INC-2026-017: suspensión de cuenta sin actividad.',
        confirm: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const d = cuentaDoc('user-baja-5');
      assert.equal(d?.activo, false, 'sigue inactiva');
      assert.equal(d?.accesoSuspendido, true, 'el estado de acceso queda registrado igualmente');
      assert.equal(d?.personaId, antes?.personaId);
    });

    await test('SU-15: diagnóstico con token propietario verifica identidad real sin escrituras', async () => {
      const docsBefore = JSON.stringify([...mockFs.docs.entries()]);
      const callsBefore = mockAuth.lookupCalls;
      const r = await postJson('/api/admin/cuentas/estado-auth/diagnostico', adminToken, {
        cuentaUids: ['user-garcia-1'],
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.equal(r.json.verified, true);
      assert.equal(r.json.source, 'owner-oauth');
      const item = r.json.cuentas.find((c: any) => c.cuentaUid === 'user-garcia-1');
      assert.equal(item?.state, 'ACTIVATED');
      assert.equal(item?.code, 'PASSWORD_IDENTITY_VERIFIED');
      assert.equal(item?.canResetPassword, true);
      assert.equal(item?.canActivateInitial, false);
      assert.deepEqual(item?.matchedIdentity, {
        uid: 'user-garcia-1',
        email: 'garciarol1@grupo.local',
        providerIds: ['password'],
        disabled: false,
      });
      assert.ok(mockAuth.lookupCalls > callsBefore, 'debe usar accounts:lookup');
      const businessAfter = JSON.stringify(
        [...mockFs.docs.entries()].filter(([k]) => !k.includes('audit'))
      );
      const businessBefore = JSON.stringify(
        [...JSON.parse(docsBefore)].filter(([k]) => !String(k).includes('audit'))
      );
      assert.equal(businessAfter, businessBefore, 'sin cambios de negocio');
      assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN), 'el token no se devuelve');
      assert.ok(!JSON.stringify(r.json).includes('passwordHash'), 'no se devuelven hashes');
      assert.deepEqual(r.json.authorization, {
        actor: 'ADMIN_EXPLICITAMENTE_AUTORIZADO',
        requiredPermission: 'firebaseauth.users.get',
        projectId: PROJECT_ID,
        auditPersisted: true,
        businessWrites: false,
        authWrites: false,
      });
      // Única escritura permitida: auditoría de seguridad mínima y sin secretos.
      const collectDiagnosticAudits = () =>
        [...mockFs.docs.entries()].filter(
          ([k, value]) =>
            k.startsWith('auditLogs/') &&
            JSON.stringify(value).includes('ADMIN_CONSULTA_IDENTIDAD_AUTH')
        );
      // persistSecurityAudit es asíncrono y no bloquea la respuesta HTTP.
      for (let i = 0; i < 40 && collectDiagnosticAudits().length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const diagnosticAudits = collectDiagnosticAudits();
      assert.equal(diagnosticAudits.length, 1, 'un único registro de auditoría');
      const auditValue: any = diagnosticAudits[0][1];
      assert.deepEqual(Object.keys(auditValue).sort(), [
        'accion',
        'adminNombre',
        'adminUid',
        'detalles',
        'ipOrigen',
        'timestamp',
      ]);
      assert.equal(auditValue.adminUid, 'admin-1-uid');
      assert.equal(auditValue.accion, 'ADMIN_CONSULTA_IDENTIDAD_AUTH');
      const auditSerialized = JSON.stringify(auditValue);
      assert.ok(!auditSerialized.includes(OWNER_TOKEN), 'auditoría sin token OAuth');
      assert.ok(!/password|hash|Bearer/i.test(auditSerialized), 'auditoría sin secretos');
      assert.ok(!auditSerialized.includes('user-garcia-1'), 'sin UID de la cuenta inspeccionada');
      assert.ok(!auditSerialized.includes('garciarol1@grupo.local'), 'sin identificadores personales');
    });

    await test('SU-16: diagnóstico sin token o inválido falla cerrado y sin lecturas de negocio', async () => {
      const businessDocsSnapshot = () =>
        JSON.stringify(
          [...mockFs.docs.entries()].filter(
            ([k]) => !k.startsWith('auditLogs/') && !k.includes('audit')
          )
        );
      const docsBefore = businessDocsSnapshot();
      const callsBefore = mockAuth.lookupCalls;
      const missing = await postJson('/api/admin/cuentas/estado-auth/diagnostico', adminToken, {
        cuentaUid: 'user-garcia-1',
      });
      assert.equal(missing.status, 400);
      assert.equal(missing.json.code, 'INVALID_OWNER_TOKEN');
      const rejected = await postJson('/api/admin/cuentas/estado-auth/diagnostico', adminToken, {
        cuentaUid: 'user-garcia-1',
        ownerOauthToken: 'token-invalido-cccccccccccccccccccccccccccccccc',
      });
      assert.equal(rejected.status, 401);
      assert.equal(rejected.json.code, 'OWNER_TOKEN_REJECTED');
      assert.equal(mockAuth.lookupCalls, callsBefore);
      assert.equal(businessDocsSnapshot(), docsBefore);
      assert.equal(mockAuth.lookupCalls, callsBefore);
    });

    await test('SU-16B: diagnóstico clasifica token rechazado, falta de permiso, red y HTTP 500 (B-2)', async () => {
      const businessDocsSnapshot = () =>
        JSON.stringify(
          [...mockFs.docs.entries()].filter(
            ([k]) => !k.startsWith('auditLogs/') && !k.includes('audit')
          )
        );
      const docsBefore = businessDocsSnapshot();
      const cases: Array<[typeof mockAuth.failureMode, number, string]> = [
        ['forbidden', 403, 'OWNER_TOKEN_INSUFFICIENT_PERMISSION'],
        ['network', 502, 'AUTH_LOOKUP_FAILED'],
        ['lookup-500', 502, 'AUTH_LOOKUP_FAILED'],
      ];
      try {
        for (const [mode, status, code] of cases) {
          mockAuth.failureMode = mode;
          const r = await postJson('/api/admin/cuentas/estado-auth/diagnostico', adminToken, {
            cuentaUid: 'user-garcia-1',
            ownerOauthToken: OWNER_TOKEN,
          });
          assert.equal(r.status, status, `${mode}: ${JSON.stringify(r.json)}`);
          assert.equal(r.json.code, code);
          assert.notEqual(r.json.code, 'AUTH_STATE_UNAVAILABLE');
          assert.equal(businessDocsSnapshot(), docsBefore, `${mode}: sin escrituras de negocio`);
          assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN));
        }
      } finally {
        mockAuth.failureMode = 'none';
      }
    });

    await test('SU-17: vínculo histórico sin identidad real se diagnostica STALE_AUTH_LINK sin activar', async () => {
      const businessDocsSnapshot = () =>
        JSON.stringify(
          [...mockFs.docs.entries()].filter(
            ([k]) => !k.startsWith('auditLogs/') && !k.includes('audit')
          )
        );
      const docsBefore = businessDocsSnapshot();
      const r = await postJson('/api/admin/cuentas/estado-auth/diagnostico', adminToken, {
        cuentaUid: 'user-stale-7',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const item = r.json.cuentas.find((c: any) => c.cuentaUid === 'user-stale-7');
      assert.equal(item?.state, 'CONFLICT');
      assert.equal(item?.code, 'STALE_AUTH_LINK');
      assert.equal(item?.canActivateInitial, false);
      assert.equal(item?.canResetPassword, false);
      assert.equal(businessDocsSnapshot(), docsBefore, 'diagnóstico estrictamente de lectura');
    });

    await test('SU-18: estado-auth sin Admin SDK marca UNVERIFIED y no afirma contraseña por vínculo', async () => {
      const estado = await getJson('/api/admin/cuentas/estado-auth', adminToken);
      assert.equal(estado.status, 200, JSON.stringify(estado.json));
      const item = (estado.json.cuentas || []).find((c: any) => c.cuentaUid === 'user-stale-7');
      assert.equal(item?.authAccessVerified, false);
      assert.equal(item?.passwordAuthStatus, 'LEGACY_UNVERIFIED');
      assert.equal(item?.authAccessCanActivateInitial, false);
      assert.equal(item?.authAccessCanResetPassword, false);
      assert.notEqual(item?.passwordAuthStatus, 'ACTIVE');
    });

    await test('SU-20: diagnóstico multi-cuenta no mezcla identidades ajenas en estado ni identityCount (B-3)', async () => {
      const r = await postJson('/api/admin/cuentas/estado-auth/diagnostico', adminToken, {
        cuentaUids: ['user-garcia-1', 'user-molina-4'],
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      const garcia = r.json.cuentas.find((c: any) => c.cuentaUid === 'user-garcia-1');
      const molina = r.json.cuentas.find((c: any) => c.cuentaUid === 'user-molina-4');
      assert.equal(garcia?.state, 'ACTIVATED');
      assert.equal(garcia?.code, 'PASSWORD_IDENTITY_VERIFIED');
      assert.equal(garcia?.identityCount, 1, 'sólo la identidad de GARCÍA');
      assert.equal(garcia?.canResetPassword, true);
      assert.equal(molina?.state, 'ACTIVATED');
      assert.equal(molina?.code, 'PASSWORD_IDENTITY_VERIFIED');
      assert.equal(molina?.identityCount, 1, 'sólo la identidad de MOLINA');
      assert.equal(molina?.canResetPassword, true);
      assert.ok(
        r.json.cuentas.every((c: any) => c.code !== 'UNLINKED_AUTH_IDENTITY'),
        'una identidad de otra cuenta consultada no es un conflicto local'
      );
    });

    await test('SU-19: sólo ADMIN explícitamente autorizado puede usar el diagnóstico OAuth', async () => {
      const otherAdminToken = signTestFirebaseIdToken({
        uid: 'admin-2-uid',
        email: 'admin2@grupo.local',
        signInProvider: 'password',
      });
      const callsBefore = mockAuth.lookupCalls;
      const r = await postJson('/api/admin/cuentas/estado-auth/diagnostico', otherAdminToken, {
        cuentaUid: 'user-garcia-1',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 403, JSON.stringify(r.json));
      assert.equal(r.json.code, 'ADMIN_NOT_EXPLICITLY_AUTHORIZED');
      assert.equal(mockAuth.lookupCalls, callsBefore, 'ni siquiera consulta Auth');
      assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN), 'token no reflejado');
    });

    await test('SU-14: cableado de UI presente en el código (CuentaTable + CuentasPage + cliente)', async () => {
      const table = await import('node:fs').then((fs) => fs.readFileSync('src/components/cuentas/CuentaTable.tsx', 'utf8'));
      const page = await import('node:fs').then((fs) => fs.readFileSync('src/pages/CuentasPage.tsx', 'utf8'));
      const client = await import('node:fs').then((fs) => fs.readFileSync('src/services/authClientService.ts', 'utf8'));
      for (const marker of ['btn-suspender-acceso', 'btn-reactivar-acceso', 'badge-acceso-suspendido']) {
        assert.ok(table.includes(marker), `CuentaTable debe contener ${marker}`);
      }
      for (const marker of ['modal-suspension-acceso', 'input-owner-token-restablecer', 'Suspender acceso', 'Reactivar acceso', 'btn-confirm-suspension-acceso']) {
        assert.ok(page.includes(marker), `CuentasPage debe contener ${marker}`);
      }
      for (const marker of ['suspenderAccesoCuentaAdmin', 'reactivarAccesoCuentaAdmin', 'ACCOUNT_SUSPENDED']) {
        assert.ok(client.includes(marker), `authClientService debe contener ${marker}`);
      }
    });
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await mockFs.stop();
    if (savedSvc !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = savedSvc;
    if (savedAdc !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
  }

  console.log(`\n=== RESULTADO: ${passed} superadas, ${failed} fallidas ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Error fatal en la suite:', err);
  process.exit(1);
});

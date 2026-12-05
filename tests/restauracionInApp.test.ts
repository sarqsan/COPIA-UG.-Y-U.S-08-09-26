import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createServerApp } from '../server.js';
import { createZeroIamServerStore } from './helpers/legacyZeroIamStore.js';
import {
  PROTECCION_DATOS_AVISO_VERSION,
  PROTECCION_DATOS_TEXTO_ID,
} from '../src/constants/proteccionDatosAviso.js';
import { decodeFirestoreFields, encodeFirestoreFields } from '../server/firestoreRestClient.js';

/**
 * SUITE SINTÉTICA — RESTAURACIÓN DE CREDENCIALES INICIALES DESDE EL PANEL ADMIN
 * ==============================================================================
 * Flujo completo en dos pasos sellados (analisis → aplicar) con FAIL-CLOSED.
 * Mock RS256 + mock Firestore REST (con PATCH) + mock Identity Toolkit Admin REST
 * (accounts:batchGet / accounts:batchCreate con allowOverwrite + verificación PBKDF2).
 * El «token OAuth del propietario» es un valor sintético; el router mock lo EXIGE.
 * NINGUNA cuenta real ni dato real interviene.
 */

// El endpoint de producción lee el projectId/databaseId de variables de entorno (comportamiento real).
// El test fija las mismas variables para que apunten al proyecto sintético.
process.env.FIREBASE_PROJECT_ID = 'restauracion-inapp-test';
process.env.FIRESTORE_DATABASE_ID = '(default)';

const PROJECT_ID = 'restauracion-inapp-test';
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
        if (method === 'GET' && url.includes('accounts:batchGet')) {
          this.batchGetCalls += 1;
          return okJson({ users: [...this.users.values()].map(({ passwordHash, salt, rounds, ...u }) => u) });
        }
        if (method === 'POST' && url.includes('accounts:batchCreate')) {
          this.batchCreateCalls += 1;
          // Semántica real de accounts:batchCreate: allowOverwrite=false solo prohíbe
          // SOBRESCRIBIR identidades existentes; crear una nueva con allowOverwrite=false es válido.
          if (body?.allowOverwrite !== true) {
            for (const u of body?.users || []) {
              if (this.users.has(String(u.localId))) {
                return okJson({ error: { code: 400, message: 'OVERWRITE_REQUIRED' } }, 400);
              }
            }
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
  console.log('\n=== SUITE SINTÉTICA: RESTAURACIÓN GLOBAL DE CREDENCIALES DESDE EL PANEL ADMIN ===\n');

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

  // ADMIN 1 (actor) e ADMIN 2 (destinatario) — identidades directas
  cuenta('admin-1-uid', 'admin1', 'ADMIN', true);
  cuenta('admin-2-uid', 'admin2', 'ADMIN', true);
  aceptDp('admin-1-uid');
  aceptDp('admin-2-uid');
  mockAuth.seedPassword('admin-1-uid', 'admin1@grupo.local', 'Admin1#Anterior2026!');
  mockAuth.seedPassword('admin-2-uid', 'admin2@grupo.local', 'Admin2#Anterior2026!');

  // GARCÍA (Rol 1 U.G.) — identidad canónica existente; contraseña cambiada por el usuario
  persona('pers-garcia-1', 'GARCÍA', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-pers-garcia-1', 'garciarol1', 'USUARIO', true, 'pers-garcia-1', 'GUARDIA');
  aceptDp('user-pers-garcia-1');
  mockAuth.seedPassword('user-pers-garcia-1', 'garciarol1@grupo.local', 'Garcia#CambieSuClave2026!');

  // NAVARRO (Rol 1 U.S.) — RENOMBRADA: su identidad Auth tiene otro identificador
  persona('pers-navarro-2', 'NAVARRO', 'ROL 1', 'US_SEGURIDAD', 'US');
  cuenta('user-pers-navarro-2', 'nombreantiguorol1', 'USUARIO', true, 'pers-navarro-2', 'US');
  aceptDp('user-pers-navarro-2');
  mockAuth.seedPassword('user-pers-navarro-2', 'nombreantiguorol1@grupo.local', 'NombreAntiguo#Clave2026!');
  mockFs.docs.set('auth_links/user-pers-navarro-2', {
    firebaseUid: 'user-pers-navarro-2', cuentaUid: 'user-pers-navarro-2', personaId: 'pers-navarro-2',
    authMethod: 'PASSWORD_LOCAL', technicalEmail: 'nombreantiguorol1@grupo.local',
  });

  // AMBIGUAS: dos cuentas Rol 1 activas (una U.G. y una U.S.) derivan el MISMO identificador "reyesrol1"
  persona('pers-reyes-7', 'REYES', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-dup-ug', 'reyesrol1', 'USUARIO', true, 'pers-reyes-7', 'GUARDIA');
  aceptDp('user-dup-ug');
  persona('pers-reyes-8', 'REYES', 'ROL 1', 'US_SEGURIDAD', 'US');
  cuenta('user-dup-us', 'reyesrol1', 'USUARIO', true, 'pers-reyes-8', 'US');
  aceptDp('user-dup-us');

  // MOLINA (Rol 2 U.S.) — nunca tuvo identidad Auth (a crear con UID histórico)
  persona('pers-molina-4', 'MOLINA', 'ROL 2', 'US_SEGURIDAD', 'US');
  cuenta('user-pers-molina-4', 'molinarol2', 'USUARIO', true, 'pers-molina-4', 'US');
  aceptDp('user-pers-molina-4');

  // Inactiva y sin persona → excluidas siempre
  persona('pers-baja-5', 'BAJA', 'ROL 1', 'U.G.', 'GUARDIA');
  cuenta('user-pers-baja-5', 'bajarol1', 'USUARIO', false, 'pers-baja-5', 'GUARDIA');
  cuenta('user-huerfana-6', 'huerfano1', 'USUARIO', true, null, 'GUARDIA');

  // Testigo de preservación
  mockFs.docs.set('cuadrantes/cuad-test-1', { id: 'cuad-test-1', titulo: 'Cuadrante (sintético)', asignaciones: ['user-pers-garcia-1:G-2026-11-05'] });
  mockFs.docs.set('servicios/srv-test-1', { id: 'srv-test-1', cuentaUid: 'user-pers-garcia-1', tipoServicio: 'GUARDIA', fecha: '2026-11-05' });
  const cuadranteAntes = JSON.stringify(mockFs.docs.get('cuadrantes/cuad-test-1'));
  const servicioAntes = JSON.stringify(mockFs.docs.get('servicios/srv-test-1'));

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
  const usuarioToken = signTestFirebaseIdToken({ uid: 'user-pers-garcia-1', email: 'garciarol1@grupo.local', signInProvider: 'password' });

  const postJson = async (pathName: string, token: string | null, body: any) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${apiBase}${pathName}`, { method: 'POST', headers, body: JSON.stringify(body) });
    let json: any = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  };

  try {
    await test('RA-01: sin token de admin → análisis y aplicación rechazadas (401/403)', async () => {
      const a1 = await postJson('/api/admin/restauracion-credenciales/analisis', null, { ownerOauthToken: OWNER_TOKEN, includeRenamed: true });
      assert.ok(a1.status === 401 || a1.status === 403);
      const a2 = await postJson('/api/admin/restauracion-credenciales/aplicar', null, {});
      assert.ok(a2.status === 401 || a2.status === 403);
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('RA-02: token de USUARIO (no admin) → rechazado; cero escrituras', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/analisis', usuarioToken, { ownerOauthToken: OWNER_TOKEN, includeRenamed: true });
      assert.ok(r.status === 401 || r.status === 403, JSON.stringify(r.json));
      const r2 = await postJson('/api/admin/restauracion-credenciales/aplicar', usuarioToken, { ownerOauthToken: OWNER_TOKEN });
      assert.ok(r2.status === 401 || r2.status === 403);
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('RA-03: token del propietario INVÁLIDO en análisis → 401 OWNER_TOKEN_REJECTED; cero lecturas efectivas y ninguna escritura', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/analisis', adminToken, { ownerOauthToken: 'token-invalido-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', includeRenamed: true });
      assert.equal(r.status, 401, JSON.stringify(r.json));
      assert.equal(r.json.code, 'OWNER_TOKEN_REJECTED');
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    let analysis: any = null;
    await test('RA-04: análisis OK (solo lectura) → plan completo con conteos correctos + huella + respaldo descargable', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/analisis', adminToken, { ownerOauthToken: OWNER_TOKEN, includeRenamed: true });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      const s = r.json.summary;
      assert.equal(s.restoreReady, 1, `restoreReady=${s.restoreReady}`); // GARCÍA
      assert.equal(s.renamed, 1, `renamed=${s.renamed}`);                // NAVARRO
      assert.equal(s.ambiguous, 2, `ambiguous=${s.ambiguous}`);          // GARCIA x2
      assert.equal(s.restoreCreate, 1, `restoreCreate=${s.restoreCreate}`); // MOLINA
      assert.equal(s.inactive, 1);
      assert.equal(s.noPersona, 1);
      assert.equal(s.adminDecision, 2);
      assert.match(r.json.planSha256, /^[a-f0-9]{64}$/);
      assert.ok(r.json.backup?.cuentas?.length > 0, 'respaldo debe incluir /cuentas');
      assert.ok(r.json.backup?.authUsers?.length > 0, 'respaldo debe incluir identidades Auth');
      assert.equal(mockAuth.batchCreateCalls, 0, 'análisis jamás escribe');
      assert.equal(mockFs.patchCalls, 0, 'análisis jamás escribe');
      analysis = r.json;
    });

    await test('RA-05: aplicar sin frase o frase incorrecta → 400; cero red', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, {
        ownerOauthToken: OWNER_TOKEN, plan: analysis, confirmPhrase: 'restaurar', backupDownloaded: true, adminMode: 'identifier',
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.code, 'CONFIRMATION_PHRASE_MISMATCH');
      const r0 = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, { ownerOauthToken: OWNER_TOKEN, plan: analysis, backupDownloaded: true, adminMode: 'identifier' });
      assert.equal(r0.status, 400);
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('RA-06: aplicar sin constancia de respaldo → 400; cero red', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, {
        ownerOauthToken: OWNER_TOKEN, plan: analysis, confirmPhrase: 'RESTAURAR ACCESO ORIGINAL', adminMode: 'identifier',
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.code, 'BACKUP_NOT_DOWNLOADED');
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('RA-07: plan alterado por el cliente (huella) → 400 PLAN_FINGERPRINT_MISMATCH; cero red', async () => {
      const tampered = JSON.parse(JSON.stringify(analysis));
      const target = tampered.entries.find((e: any) => e.kind === 'RESTORE_READY');
      target.targetEmail = 'intruso@grupo.local';
      const r = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, {
        ownerOauthToken: OWNER_TOKEN, plan: tampered, confirmPhrase: 'RESTAURAR ACCESO ORIGINAL', backupDownloaded: true, adminMode: 'identifier',
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.code, 'PLAN_FINGERPRINT_MISMATCH');
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('RA-07bis: incluir renombradas de forma fraudulenta en el plan → 400 PLAN_FINGERPRINT_MISMATCH (includeRenamed está sellado por la huella)', async () => {
      const tampered = JSON.parse(JSON.stringify(analysis));
      tampered.includeRenamed = tampered.includeRenamed === true ? false : true;
      const r = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, {
        ownerOauthToken: OWNER_TOKEN, plan: tampered, confirmPhrase: 'RESTAURAR ACCESO ORIGINAL', backupDownloaded: true, adminMode: 'identifier',
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.code, 'PLAN_FINGERPRINT_MISMATCH');
      assert.equal(mockAuth.batchCreateCalls, 0);
    });

    await test('RA-08: token inválido en preflight de aplicación → 401 OWNER_TOKEN_REJECTED; cero escrituras', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, {
        ownerOauthToken: 'token-caducado-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', plan: analysis,
        confirmPhrase: 'RESTAURAR ACCESO ORIGINAL', backupDownloaded: true, adminMode: 'identifier',
      });
      assert.equal(r.status, 401);
      assert.equal(r.json.code, 'OWNER_TOKEN_REJECTED');
      assert.equal(mockAuth.batchCreateCalls, 0);
      assert.equal(mockFs.patchCalls, 0);
    });

    await test('RA-09: aplicación completa (adminMode=identifier) → conteos exactos; failed=0', async () => {
      const r = await postJson('/api/admin/restauracion-credenciales/aplicar', adminToken, {
        ownerOauthToken: OWNER_TOKEN, plan: analysis,
        confirmPhrase: 'RESTAURAR ACCESO ORIGINAL', backupDownloaded: true, adminMode: 'identifier',
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.equal(r.json.restored, 1, 'GARCÍA restaurada');
      assert.equal(r.json.created, 1, 'MOLINA creada con UID histórico');
      assert.equal(r.json.rebased, 1, 'NAVARRO renombrada revertida');
      assert.equal(r.json.adminsRestored, 2);
      assert.equal((r.json.failed || []).length, 0, JSON.stringify(r.json.failed));
      assert.ok(!r.json.adminTemporaryPasswords, 'identifier: sin temporales CSPRNG');
    });

    await test('RA-10: GARCÍA ahora autentica con la contraseña inicial "garciarol1"; UID conservado', async () => {
      assert.equal(mockAuth.checkInitialPassword('user-pers-garcia-1', 'garciarol1'), true);
      assert.equal(mockAuth.checkInitialPassword('user-pers-molina-4', 'molinarol2'), true);
      assert.equal(mockAuth.checkInitialPassword('user-pers-navarro-2', 'navarrorol1'), true);
      assert.equal(mockAuth.users.get('user-pers-garcia-1')?.localId, 'user-pers-garcia-1');
    });

    await test('RA-11: NAVARRO renombrada — email Auth rebasado a navarrorol1@grupo.local y auth_links.technicalEmail alineado', async () => {
      assert.equal(mockAuth.users.get('user-pers-navarro-2')?.email, 'navarrorol1@grupo.local');
      const link = mockFs.docs.get('auth_links/user-pers-navarro-2');
      assert.equal(link?.technicalEmail, 'navarrorol1@grupo.local');
    });

    await test('RA-12: ambiguas NO tocadas; inactiva y sin-persona NO tocadas', async () => {
      assert.equal(mockAuth.users.get('user-dup-ug'), undefined, 'no se crea identidad para una ambigua');
      assert.equal(mockAuth.users.get('user-dup-us'), undefined, 'no se crea identidad para la ambigua hermana');
      const baja = mockFs.docs.get('cuentas/user-pers-baja-5');
      assert.equal(baja?.requiereCambioCredenciales, false, 'inactiva intacta');
    });

    await test('RA-13: requiereCambioCredenciales=true e invalidación de sesiones en /cuentas; rol/unidad/personaId intactos', async () => {
      for (const uid of ['user-pers-garcia-1', 'user-pers-molina-4', 'user-pers-navarro-2', 'admin-1-uid', 'admin-2-uid']) {
        const doc = mockFs.docs.get(`cuentas/${uid}`);
        assert.equal(doc?.requiereCambioCredenciales, true, uid);
        assert.ok(Number(doc?.tokenValidAfter) > 1000, `${uid} tokenValidAfter debe aumentar`);
      }
      assert.equal(mockFs.docs.get('cuentas/user-pers-garcia-1')?.rol, 'USUARIO');
      assert.equal(mockFs.docs.get('cuentas/user-pers-garcia-1')?.personaId, 'pers-garcia-1');
      assert.equal(mockFs.docs.get('cuentas/user-pers-navarro-2')?.tipoServicio, 'US');
    });

    await test('RA-14: administradores autenticarán con su identificador histórico (admin1/admin2)', async () => {
      assert.equal(mockAuth.checkInitialPassword('admin-1-uid', 'admin1'), true);
      assert.equal(mockAuth.checkInitialPassword('admin-2-uid', 'admin2'), true);
    });

    await test('RA-15: cuadrantes/servicios intactos (testigo de preservación)', async () => {
      assert.equal(JSON.stringify(mockFs.docs.get('cuadrantes/cuad-test-1')), cuadranteAntes);
      assert.equal(JSON.stringify(mockFs.docs.get('servicios/srv-test-1')), servicioAntes);
    });

    await test('RA-16: auditoría persistida SIN token ni identificadores iniciales', async () => {
      const auditDump = [...mockFs.docs.entries()]
        .filter(([k]) => k.includes('audit'))
        .map(([, v]) => JSON.stringify(v))
        .join('\n');
      assert.ok(auditDump.includes('ADMIN_RESTAURACION_CREDENCIALES_ANALISIS'), 'debe constar la auditoría de análisis');
      assert.ok(auditDump.includes('ADMIN_RESTAURACION_CREDENCIALES_APLICADA'), 'debe constar la auditoría de aplicación');
      assert.ok(!auditDump.includes(OWNER_TOKEN), 'el token del propietario jamás puede auditarse');
      assert.ok(!auditDump.includes('garciarol1'), 'el identificador inicial jamás puede auditarse');
      assert.ok(!auditDump.includes('navarrorol1'), 'el identificador inicial jamás puede auditarse');
    });
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await mockFs.stop();
  }

  console.log(`\n=== RESULTADO: ${passed} superadas, ${failed} fallidas ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Error fatal en la suite:', err);
  process.exit(1);
});

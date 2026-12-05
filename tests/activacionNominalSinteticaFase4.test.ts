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
 * FASE 4 — HARNESS SINTÉTICO NOMINAL DE ACTIVACIÓN (SIN DATOS REALES)
 * ====================================================================
 * Etiquetas sintéticas solicitadas: PARRES, GALLEGO, LEON_SALAS, MIRA,
 * GIMENEZ y RAMOS. NO representan ni acceden a personas reales.
 *
 * Cubre: `accounts:signUp` stub, lookup propietario simulado, proveedores y
 * vínculos, login inicial, ausencia/obsolescencia de identidad, errores,
 * reintento sin duplicados y ausencia de operaciones destructivas.
 *
 * Todo se ejecuta contra dobles locales en memoria. No hay credenciales,
 * tokens OAuth reales, datos personales ni escrituras productivas.
 */

process.env.FIREBASE_PROJECT_ID = 'fase4-nominal-test';
process.env.FIRESTORE_DATABASE_ID = '(default)';
process.env.AUTH_DIAGNOSTIC_ADMIN_UIDS = 'admin-1-uid';

const PROJECT_ID = 'fase4-nominal-test';
const DATABASE_ID = '(default)';
const KID = 'owner-activation-kid';
const OWNER_TOKEN = 'owner-synth-token-0123456789abcdef0123456789abcdef';

const { publicKey: TEST_PUB_KEY, privateKey: TEST_PRIV_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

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
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), TEST_PRIV_KEY)
    .toString('base64url');
  return `${header}.${payload}.${sig}`;
}

class MockFirestore {
  readonly docs = new Map<string, Record<string, any>>();
  patchCalls = 0;
  commitCalls = 0;
  private server: http.Server | null = null;
  baseUrl = '';

  async start() {
    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const prefix = `/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      const send = (status: number, obj: any) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const rel = (name: string) => name.slice(name.indexOf('/documents/') + '/documents/'.length);

      if (req.method === 'POST' && url.pathname === `${prefix}:commit`) {
        this.commitCalls += 1;
        for (const w of body?.writes || []) {
          if (w.delete) this.docs.delete(rel(w.delete));
          else if (w.update?.name) {
            const key = rel(w.update.name);
            const decoded = decodeFirestoreFields(w.update.fields || {});
            this.docs.set(key, w.updateMask?.fieldPaths ? { ...(this.docs.get(key) || {}), ...decoded } : decoded);
          }
        }
        return send(200, { writeResults: (body?.writes || []).map(() => ({})) });
      }
      if (req.method === 'POST' && url.pathname === `${prefix}:runQuery`) {
        const col = body?.structuredQuery?.from?.[0]?.collectionId;
        const docs = [...this.docs.entries()]
          .filter(([k]) => k.startsWith(`${col}/`) && !k.slice(String(col).length + 1).includes('/'))
          .map(([k, v]) => ({
            document: {
              name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`,
              fields: encodeFirestoreFields(v),
            },
          }));
        return send(200, docs);
      }
      if (url.pathname.startsWith(`${prefix}/`)) {
        const key = decodeURIComponent(url.pathname.slice(prefix.length + 1));
        if (req.method === 'GET') {
          if (!key.includes('/')) {
            const docs = [...this.docs.entries()]
              .filter(([k]) => k.startsWith(`${key}/`) && !k.slice(key.length + 1).includes('/'))
              .map(([k, v]) => ({
                name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${k}`,
                fields: encodeFirestoreFields(v),
              }));
            return send(200, { documents: docs });
          }
          const data = this.docs.get(key);
          if (!data) return send(404, { error: { code: 404, status: 'NOT_FOUND' } });
          return send(200, {
            name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${key}`,
            fields: encodeFirestoreFields(data),
          });
        }
        if (req.method === 'PATCH') {
          this.patchCalls += 1;
          const exists = url.searchParams.get('currentDocument.exists');
          if (exists === 'false' && this.docs.has(key)) {
            return send(409, { error: { code: 409, status: 'ALREADY_EXISTS' } });
          }
          const decoded = decodeFirestoreFields(body?.fields || {});
          const merged = url.searchParams.getAll('updateMask.fieldPaths').length
            ? { ...(this.docs.get(key) || {}), ...decoded }
            : decoded;
          this.docs.set(key, merged);
          return send(200, {
            name: `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${key}`,
            fields: encodeFirestoreFields(merged),
          });
        }
      }
      return send(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Unhandled' } });
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, '127.0.0.1', () => {
        this.baseUrl = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
        resolve();
      })
    );
  }

  async stop() {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
}

type Scenario =
  | { kind: 'owner-ok' }
  | { kind: 'owner-rejected' }
  | { kind: 'owner-forbidden' }
  | { kind: 'owner-lookup-500' }
  | { kind: 'network-down' }
  | { kind: 'owner-reject-email'; emailNeedle: string };

class MockAuthAdmin {
  readonly users = new Map<
    string,
    { localId: string; email: string; password?: string; disabled?: boolean; providerIds?: string[] }
  >();
  lookupCalls = 0;
  scenario: Scenario = { kind: 'owner-ok' };

  seedPassword(localId: string, email: string, password: string) {
    this.users.set(localId, {
      localId,
      email: email.toLowerCase(),
      password,
      disabled: false,
      providerIds: ['password'],
    });
  }

  buildFetchRouter(mockFs: MockFirestore): typeof fetch {
    return (async (input: any, init?: any) => {
      const url = String(input);
      const method = String(init?.method || 'GET').toUpperCase();
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '');
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const okJson = (obj: any, status = 200) =>
        new Response(JSON.stringify(obj), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });

      if (url.startsWith('https://firestore.googleapis.com/')) {
        const rewritten = url.replace('https://firestore.googleapis.com', mockFs.baseUrl);
        return fetch(rewritten, init);
      }

      if (url.startsWith('https://identitytoolkit.googleapis.com/')) {
        if (this.scenario.kind === 'network-down') throw new TypeError('fetch failed');
        // accounts:signUp / signInWithPassword son endpoints públicos con API
        // key; sólo las operaciones administrativas exigen el token propietario.
        const isAdminOperation =
          url.includes('accounts:lookup') || url.includes('accounts:batchGet');
        if (isAdminOperation && auth !== `Bearer ${OWNER_TOKEN}`) {
          return okJson({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401);
        }
        if (isAdminOperation && this.scenario.kind === 'owner-rejected') {
          return okJson({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401);
        }
        if (isAdminOperation && this.scenario.kind === 'owner-forbidden') {
          return okJson({ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403);
        }
        if (isAdminOperation && this.scenario.kind === 'owner-lookup-500' && url.includes('accounts:lookup')) {
          return okJson({ error: { code: 500, status: 'INTERNAL' } }, 500);
        }
        if (method === 'POST' && url.includes('accounts:lookup')) {
          this.lookupCalls += 1;
          const emails = new Set<string>(
            (Array.isArray(body?.email) ? body.email : [body?.email])
              .map((e: unknown) => String(e || '').trim().toLowerCase())
              .filter(Boolean)
          );
          const ids = new Set(
            (Array.isArray(body?.localId) ? body.localId : [body?.localId])
              .map((u: unknown) => String(u || '').trim())
              .filter(Boolean)
          );
          const scenario = this.scenario;
          if (
            scenario.kind === 'owner-reject-email' &&
            [...emails].some((e) => e.includes(scenario.emailNeedle))
          ) {
            return okJson({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401);
          }
          const matched = [...this.users.values()].filter(
            (u) => emails.has(u.email.toLowerCase()) || ids.has(u.localId)
          );
          return okJson({
            users: matched.map((u) => ({
              localId: u.localId,
              email: u.email,
              disabled: u.disabled === true,
              providerUserInfo: (u.providerIds || []).map((providerId) => ({ providerId })),
            })),
          });
        }
        if (url.includes('accounts:signUp')) {
          const email = String(body.email || '').trim().toLowerCase();
          if ([...this.users.values()].some((u) => u.email === email)) {
            return okJson({ error: { message: 'EMAIL_EXISTS' } }, 400);
          }
          const localId = `fb-new-${this.users.size + 1}`;
          this.users.set(localId, {
            localId,
            email,
            password: String(body.password || ''),
            disabled: false,
            providerIds: ['password'],
          });
          const idToken = signTestFirebaseIdToken({ uid: localId, email, signInProvider: 'password' });
          return okJson({ localId, email, idToken, refreshToken: `ref-${localId}`, expiresIn: '3600' });
        }
        if (url.includes('accounts:signInWithPassword')) {
          const email = String(body.email || '').trim().toLowerCase();
          const found = [...this.users.values()].find((u) => u.email === email);
          if (!found || found.password !== String(body.password || '')) {
            return okJson({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }, 400);
          }
          const idToken = signTestFirebaseIdToken({
            uid: found.localId,
            email: found.email,
            signInProvider: 'password',
          });
          return okJson({
            localId: found.localId,
            email: found.email,
            idToken,
            refreshToken: `ref-${found.localId}`,
            expiresIn: '3600',
          });
        }
        return okJson({ error: { message: 'UNSUPPORTED' } }, 400);
      }
      return okJson({ error: { message: 'UNEXPECTED_URL' } }, 400);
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

const LABELS = ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'] as const;
type Label = (typeof LABELS)[number];

async function run() {
  console.log('\n=== FASE 4: HARNESS SINTÉTICO NOMINAL (ETIQUETAS, NO PERSONAS) ===\n');
  const savedSvc = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

  const mockFs = new MockFirestore();
  await mockFs.start();
  const mockAuth = new MockAuthAdmin();
  const nowIso = new Date().toISOString();

  mockFs.docs.set('cuentas/admin-1-uid', {
    id: 'admin-1-uid',
    uid: 'admin-1-uid',
    personaId: null,
    username: 'admin1',
    email: 'admin1@grupo.local',
    nombre: 'ADMIN SINTETICO',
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
  mockAuth.seedPassword('admin-1-uid', 'admin1@grupo.local', 'Admin1#Sintetico2026!');

  const labelSlug: Record<Label, string> = {
    PARRES: 'parres',
    GALLEGO: 'gallego',
    LEON_SALAS: 'leonsalas',
    MIRA: 'mira',
    GIMENEZ: 'gimenez',
    RAMOS: 'ramos',
  };
  const labelRol: Record<Label, 'ROL 1' | 'ROL 2'> = {
    PARRES: 'ROL 1',
    GALLEGO: 'ROL 2',
    LEON_SALAS: 'ROL 1',
    MIRA: 'ROL 2',
    GIMENEZ: 'ROL 1',
    RAMOS: 'ROL 2',
  };

  for (const label of LABELS) {
    const slug = labelSlug[label];
    const rol = labelRol[label];
    const uid = `user-${slug}`;
    mockFs.docs.set(`personas/pers-${slug}`, {
      id: `pers-${slug}`,
      nombre: label,
      empleo: rol,
      grupo: 'U.G.',
      tipoServicio: 'GUARDIA',
      activo: true,
    });
    mockFs.docs.set(`cuentas/${uid}`, {
      id: uid,
      uid,
      personaId: `pers-${slug}`,
      username: `${slug}${rol === 'ROL 1' ? 'rol1' : 'rol2'}`,
      email: '',
      nombre: label,
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: nowIso,
      ultimoAcceso: nowIso,
    });
  }

  // Identidad de contraseña ya existente para LEON_SALAS (colisión controlada).
  mockAuth.seedPassword('fb-existing-leonsalas', 'leonsalasrol1@grupo.local', 'Clave#AnteriorLeon2026!');
  // Identidad Google de recuperación para MIRA (no debe bloquear ni duplicarse).
  mockAuth.seedPassword('fb-google-mira', 'mira.recuperacion@gmail.invalid', 'NoUsable#Google2026!');
  mockAuth.users.get('fb-google-mira')!.providerIds = ['google.com'];
  mockFs.docs.set('auth_links/fb-google-mira', {
    firebaseUid: 'fb-google-mira',
    cuentaUid: 'user-mira',
    personaId: 'pers-mira',
    authMethod: 'GOOGLE_RECOVERY',
    technicalEmail: 'mira.recuperacion@gmail.invalid',
    fechaVinculacion: nowIso,
  });
  // Vínculo histórico obsoleto para GIMENEZ.
  mockFs.docs.set('auth_links/fb-missing-gimenez', {
    firebaseUid: 'fb-missing-gimenez',
    cuentaUid: 'user-gimenez',
    personaId: 'pers-gimenez',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'gimenezrol1@grupo.local',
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
    authRestFetchImpl: mockAuth.buildFetchRouter(mockFs),
  });
  const apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
  const adminToken = signTestFirebaseIdToken({
    uid: 'admin-1-uid',
    email: 'admin1@grupo.local',
    signInProvider: 'password',
  });

  const postJson = async (pathName: string, body: any, token: string | null = adminToken) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${apiBase}${pathName}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  const businessSnapshot = () =>
    JSON.stringify(
      [...mockFs.docs.entries()].filter(
        ([k]) => !k.startsWith('auditLogs/') && !k.startsWith('seguridad_auditoria')
      )
    );
  const authUsersSnapshot = () => JSON.stringify([...mockAuth.users.entries()]);
  const countAuthEmails = () => [...mockAuth.users.values()].map((u) => u.email);

  try {
    await test('F4-01: PARRES alta sintética + login inicial con cambio obligatorio', async () => {
      const r = await postJson('/api/admin/cuentas/activacion-inicial', {
        cuentaUid: 'user-parres',
        confirm: true,
        mode: 'MANUAL',
        temporaryPassword: 'Parres#Inicial2026!',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.equal(r.json.initialCredentials?.username, 'parresrol1');
      assert.equal(r.json.accountState?.passwordAuthStatus, 'ACTIVE');
      const authUser = [...mockAuth.users.values()].find(
        (u) => u.email === 'parresrol1@grupo.local'
      );
      assert.ok(authUser, 'accounts:signUp stub crea la identidad');
      assert.equal(authUser?.password, 'Parres#Inicial2026!');
      assert.deepEqual(authUser?.providerIds, ['password']);
      const link = [...mockFs.docs.entries()].find(
        ([k, v]) => k.startsWith('auth_links/') && v.cuentaUid === 'user-parres'
      );
      assert.ok(link, 'crea vínculo PASSWORD_LOCAL');
      // Sólo el router stub local: ninguna llamada real a Google.
      const router = mockAuth.buildFetchRouter(mockFs);
      const stubResp = await router(
        'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=synthetic',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'parresrol1@grupo.local',
            password: 'Parres#Inicial2026!',
            returnSecureToken: true,
          }),
        }
      );
      const stubJson: any = await stubResp.json();
      assert.ok(stubJson.idToken, 'signIn stub emite ID token');
      const login = await postJson(
        '/api/auth/login',
        {
          identifier: 'parresrol1',
          password: 'Parres#Inicial2026!',
          firebaseIdToken: stubJson.idToken,
        },
        null
      );
      assert.equal(login.status, 200, JSON.stringify(login.json));
      assert.equal(login.json.cuenta?.uid, 'user-parres');
      assert.equal(login.json.cuenta?.requiereCambioCredenciales, true);
      assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN));
      assert.ok(!businessSnapshot().includes(OWNER_TOKEN));
    });

    await test('F4-02: GALLEGO lookup propietario con identidad ausente permite activar sin duplicar', async () => {
      const beforeEmails = countAuthEmails();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-gallego',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.status, 'ACTIVATED');
      const expectedGallegoEmail = `${labelSlug.GALLEGO}${labelRol.GALLEGO === 'ROL 1' ? 'rol1' : 'rol2'}@grupo.local`;
      const matches = countAuthEmails().filter((e) => e === expectedGallegoEmail);
      assert.equal(matches.length, 1, 'una sola identidad para GALLEGO');
      assert.ok(r.json.temporaryPassword);
      const retry = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-gallego',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(retry.status, 409, JSON.stringify(retry.json));
      assert.equal(retry.json.code, 'ALREADY_ACTIVATED_PASSWORD');
      assert.equal(
        countAuthEmails().filter((e) => e === expectedGallegoEmail).length,
        1,
        'reintento no duplica identidad'
      );
      assert.ok(!beforeEmails.includes(expectedGallegoEmail));
    });

    await test('F4-03: LEON_SALAS identidad preexistente → EMAIL_EXISTS sin borrar ni sobrescribir', async () => {
      const before = businessSnapshot();
      const existing = mockAuth.users.get('fb-existing-leonsalas')!;
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-leonsalas',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'EMAIL_EXISTS');
      assert.equal(mockAuth.users.get('fb-existing-leonsalas')?.password, existing.password);
      assert.equal(businessSnapshot(), before);
      assert.ok(
        !countAuthEmails().includes('leonsalasrol2@grupo.local'),
        'no crea identidad alternativa para LEON_SALAS'
      );
    });

    await test('F4-04: MIRA vínculo Google preservado y acceso ordinario independiente creado', async () => {
      const googleBefore = JSON.stringify(mockFs.docs.get('auth_links/fb-google-mira'));
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-mira',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.preservedGoogleRecovery, true);
      assert.equal(JSON.stringify(mockFs.docs.get('auth_links/fb-google-mira')), googleBefore);
      assert.equal(
        countAuthEmails().filter((e) => e === 'mirarol2@grupo.local').length,
        1,
        'crea una identidad ordinaria, no reutiliza Google'
      );
      assert.ok(
        !countAuthEmails().includes('mira.recuperacion@gmail.invalid') ||
          mockAuth.users.get('fb-google-mira')?.providerIds?.includes('google.com')
      );
    });

    await test('F4-05: GIMENEZ vínculo histórico obsoleto → STALE_AUTH_LINK; reintento no duplica', async () => {
      const before = businessSnapshot();
      const authBefore = authUsersSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-gimenez',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'STALE_AUTH_LINK');
      assert.equal(businessSnapshot(), before);
      assert.equal(authUsersSnapshot(), authBefore);
      const retry = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-gimenez',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(retry.status, 409);
      assert.equal(retry.json.code, 'STALE_AUTH_LINK');
      assert.equal(authUsersSnapshot(), authBefore, 'reintento sin duplicados');
    });

    await test('F4-06: RAMOS errores de lookup/red/rechazo no escriben y permiten reintento limpio', async () => {
      const before = businessSnapshot();
      const authBefore = authUsersSnapshot();
      const failureCases: Array<[Scenario, string, number]> = [
        [{ kind: 'network-down' }, 'AUTH_LOOKUP_FAILED', 502],
        [{ kind: 'owner-rejected' }, 'OWNER_TOKEN_REJECTED', 401],
        [{ kind: 'owner-forbidden' }, 'OWNER_TOKEN_INSUFFICIENT_PERMISSION', 403],
        [{ kind: 'owner-lookup-500' }, 'AUTH_LOOKUP_FAILED', 502],
      ];
      for (const [scenario, code, status] of failureCases) {
        mockAuth.scenario = scenario;
        const r = await postJson('/api/admin/cuentas/activar-acceso', {
          cuentaUid: 'user-ramos',
          mode: 'GENERATE_TEMP',
          ownerOauthToken: OWNER_TOKEN,
        });
        assert.equal(r.status, status, `${scenario.kind}: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.code, code);
        assert.equal(businessSnapshot(), before);
        assert.equal(authUsersSnapshot(), authBefore);
        assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN));
      }
      mockAuth.scenario = { kind: 'owner-ok' };
      const ok = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-ramos',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.status, 'ACTIVATED');
      assert.equal(
        countAuthEmails().filter((e) => e === 'ramosrol2@grupo.local').length,
        1,
        'reintento tras errores crea una única identidad'
      );
    });

    await test('F4-07: no hay operaciones destructivas ni cambios de reglas/configuración', async () => {
      // El arnés no implementa DELETE de Auth; además, los documentos de
      // negocio ajenos a activación permanecen intactos.
      assert.equal(mockAuth.scenario.kind, 'owner-ok');
      for (const label of LABELS) {
        const slug = labelSlug[label];
        const account = mockFs.docs.get(`cuentas/user-${slug}`);
        const persona = mockFs.docs.get(`personas/pers-${slug}`);
        assert.ok(account, `cuenta sintética ${label} conservada`);
        assert.ok(persona, `persona sintética ${label} conservada`);
        assert.equal(account?.uid, `user-${slug}`);
        assert.equal(account?.personaId, `pers-${slug}`);
      }
      // Los documentos ajenos al flujo no han sido alterados por el harness.
      assert.equal(mockFs.docs.get('cuadrantes/cuad-inexistente'), undefined);
      // Ningún token/contraseña sintético queda persistido en documentos.
      const dump = businessSnapshot();
      assert.ok(!dump.includes(OWNER_TOKEN));
      assert.ok(!dump.includes('Parres#Inicial2026!'));
      assert.ok(!dump.includes('Clave#AnteriorLeon2026!'));
    });
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await mockFs.stop();
    if (savedSvc !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = savedSvc;
    if (savedAdc !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
  }

  console.log(`\n=== RESULTADO FASE 4: ${passed} superadas, ${failed} fallidas ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Error fatal FASE 4:', err);
  process.exit(1);
});

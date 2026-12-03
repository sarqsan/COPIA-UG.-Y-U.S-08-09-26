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
 * FASE 3 — ACTIVACIÓN CON TOKEN OAUTH2 DEL PROPIETARIO (100% SINTÉTICA)
 * ======================================================================
 * Verifica que `/activar-acceso`, `/activar-acceso-lote` y
 * `/activacion-inicial`:
 *   - aceptan y reenvían `ownerOauthToken` sin persistirlo ni devolverlo;
 *   - distinguen token inválido (400), rechazado (401), sin permiso (403),
 *     lookup/consulta fallida (502) y disponibilidad (503);
 *   - no convierten un fallo de consulta en «usuario inexistente»;
 *   - conservan el aislamiento de errores por cuenta en lote.
 *
 * Sin cuentas reales, credenciales reales ni datos personales. Todo es doble
 * local en memoria y nombres sintéticos.
 */

process.env.FIREBASE_PROJECT_ID = 'owner-activation-test';
process.env.FIRESTORE_DATABASE_ID = '(default)';
process.env.AUTH_DIAGNOSTIC_ADMIN_UIDS = 'admin-1-uid';

const PROJECT_ID = 'owner-activation-test';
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

async function run() {
  console.log('\n=== FASE 3: ACTIVACIÓN CON TOKEN OAUTH2 DEL PROPIETARIO (SINTÉTICA) ===\n');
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

  // Cuentas objetivo (nombres sintéticos, sin personas reales).
  for (const [uid, username, nombre, empleo, grupo, tipoServicio] of [
    ['user-owner-ok', 'ownerokrol1', 'OWNER OK', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-rejected', 'ownerrejectedrol1', 'OWNER REJECTED', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-forbidden', 'ownerforbiddenrol2', 'OWNER FORBIDDEN', 'ROL 2', 'U.G.', 'GUARDIA'],
    ['user-owner-500', 'owner500rol1', 'OWNER 500', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-net', 'ownernetrol2', 'OWNER NET', 'ROL 2', 'U.G.', 'GUARDIA'],
    ['user-owner-no-token', 'ownernotokenrol1', 'OWNER NO TOKEN', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-invalid', 'ownerinvalidrol1', 'OWNER INVALID', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-unlinked', 'ownerunlinkedrol1', 'OWNER UNLINKED', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-concurrent', 'ownerconcurrentrol1', 'OWNER CONCURRENT', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-stale', 'ownerstalerol1', 'OWNER STALE', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-lote-ok', 'ownerloteokrol2', 'OWNER LOTE OK', 'ROL 2', 'U.G.', 'GUARDIA'],
    ['user-owner-lote-bad', 'ownerlotebadrol1', 'OWNER LOTE BAD', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-owner-lote-c', 'ownerlotecrol2', 'OWNER LOTE C', 'ROL 2', 'U.G.', 'GUARDIA'],
    ['user-owner-lote-d', 'ownerlotedrol1', 'OWNER LOTE D', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-initial-ok', 'initialokrol1', 'INITIAL OK', 'ROL 1', 'U.G.', 'GUARDIA'],
    ['user-initial-rejected', 'initialrejectedrol1', 'INITIAL REJECTED', 'ROL 1', 'U.G.', 'GUARDIA'],
  ] as const) {
    mockFs.docs.set(`personas/pers-${uid}`, {
      id: `pers-${uid}`,
      nombre,
      empleo,
      grupo,
      tipoServicio,
      activo: true,
    });
    mockFs.docs.set(`cuentas/${uid}`, {
      id: uid,
      uid,
      personaId: `pers-${uid}`,
      username,
      email: '',
      nombre,
      rol: 'USUARIO',
      tipoServicio,
      activo: true,
      requiereCambioCredenciales: false,
      fechaCreacion: nowIso,
      ultimoAcceso: nowIso,
    });
  }

  // Identidad Auth existente para el UID de la cuenta, pero sin ningún
  // vínculo local: el alta ordinaria debe bloquearse (no se crea otra).
  mockAuth.seedPassword(
    'user-owner-unlinked',
    'identidad.ajena.sin-vinculo@externo.invalid',
    'ClaveAjena#NoVincular2026!'
  );

  // Vínculo histórico cuya identidad ya no existe: sin verificación real debe
  // bloquearse; con token propietario que confirma ausencia puede activarse.
  mockFs.docs.set('auth_links/fb-missing-owner-stale', {
    firebaseUid: 'fb-missing-owner-stale',
    cuentaUid: 'user-owner-stale',
    personaId: 'pers-user-owner-stale',
    authMethod: 'PASSWORD_LOCAL',
    technicalEmail: 'ownerstalerol1@grupo.local',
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

  const postJson = async (pathName: string, body: any) => {
    const res = await fetch(`${apiBase}${pathName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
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
  const authSnapshot = () => JSON.stringify([...mockAuth.users.entries()]);

  try {
    await test('F3-01: token propietario válido permite activar y no se refleja ni persiste', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const before = businessSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-ok',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.equal(r.json.status, 'ACTIVATED');
      assert.equal(r.json.accountState?.passwordAuthStatus, 'ACTIVE');
      assert.ok(r.json.temporaryPassword, 'entrega efímera de la temporal');
      assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN), 'token no devuelto');
      assert.ok(!businessSnapshot().includes(OWNER_TOKEN), 'token no persistido');
      assert.notEqual(businessSnapshot(), before, 'sí hay activación real simulada');
    });

    await test('F3-02: sin token ni Admin SDK, el alta se bloquea fail-closed (M-2)', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const before = businessSnapshot();
      const authBefore = authSnapshot();
      const callsBefore = mockAuth.lookupCalls;
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-no-token',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_STATE_UNVERIFIED');
      assert.equal(r.json.success, false);
      assert.match(String(r.json.error), /No hay verificación real/);
      assert.equal(mockAuth.lookupCalls, callsBefore, 'no intenta un lookup administrativo sin fuente');
      assert.equal(businessSnapshot(), before, 'no modifica /cuentas ni /auth_links');
      assert.equal(authSnapshot(), authBefore, 'no crea ni sobrescribe identidades');
    });

    await test('F3-02B: sin token, la activación inicial también falla cerrado sin escrituras', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const before = businessSnapshot();
      const authBefore = authSnapshot();
      const r = await postJson('/api/admin/cuentas/activacion-inicial', {
        cuentaUid: 'user-initial-ok',
        confirm: true,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_STATE_UNVERIFIED');
      assert.equal(businessSnapshot(), before);
      assert.equal(authSnapshot(), authBefore);
    });

    await test('F3-02C: identidad Auth existente sin vínculo local → 409 UNLINKED_AUTH_IDENTITY, sin altas', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const before = businessSnapshot();
      const authBefore = authSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-unlinked',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'UNLINKED_AUTH_IDENTITY');
      assert.equal(businessSnapshot(), before, 'no modifica cuenta ni crea vínculos');
      assert.equal(authSnapshot(), authBefore, 'no crea, borra ni sobrescribe identidades');
      const retry = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-unlinked',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(retry.status, 409);
      assert.equal(retry.json.code, 'UNLINKED_AUTH_IDENTITY');
      assert.equal(authSnapshot(), authBefore, 'el reintento no duplica');
    });

    await test('F3-02D: dos activaciones simultáneas de la misma cuenta → una sola identidad', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const before = businessSnapshot();
      const [a, b] = await Promise.all([
        postJson('/api/admin/cuentas/activar-acceso', {
          cuentaUid: 'user-owner-concurrent',
          mode: 'GENERATE_TEMP',
          ownerOauthToken: OWNER_TOKEN,
        }),
        postJson('/api/admin/cuentas/activar-acceso', {
          cuentaUid: 'user-owner-concurrent',
          mode: 'GENERATE_TEMP',
          ownerOauthToken: OWNER_TOKEN,
        }),
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, [200, 409], JSON.stringify([a.json, b.json]));
      const winner = a.status === 200 ? a : b;
      const loser = a.status === 200 ? b : a;
      assert.equal(winner.json.status, 'ACTIVATED');
      assert.equal(loser.json.code, 'ALREADY_ACTIVATED_PASSWORD');
      const email = 'ownerconcurrentrol1@grupo.local';
      assert.equal(
        [...mockAuth.users.values()].filter((u) => u.email === email).length,
        1,
        'una única identidad Auth para la cuenta'
      );
      const passwordLinks = [...mockFs.docs.entries()].filter(
        ([k, v]) =>
          k.startsWith('auth_links/') &&
          v.cuentaUid === 'user-owner-concurrent' &&
          v.authMethod === 'PASSWORD_LOCAL'
      );
      assert.equal(passwordLinks.length, 1, 'un único vínculo de contraseña');
      assert.notEqual(businessSnapshot(), before, 'la activación ganadora sí persiste');
    });

    await test('F3-03: token con formato inválido → 400 INVALID_OWNER_TOKEN, sin tocar Auth', async () => {
      const before = businessSnapshot();
      const calls = mockAuth.lookupCalls;
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-invalid',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: 'corto',
      });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(r.json.code, 'INVALID_OWNER_TOKEN');
      assert.equal(mockAuth.lookupCalls, calls);
      assert.equal(businessSnapshot(), before);
    });

    await test('F3-04: token rechazado → 401 OWNER_TOKEN_REJECTED, no se activa ni se suprime', async () => {
      mockAuth.scenario = { kind: 'owner-rejected' };
      const before = businessSnapshot();
      const authBefore = authSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-rejected',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 401, JSON.stringify(r.json));
      assert.equal(r.json.code, 'OWNER_TOKEN_REJECTED');
      assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN));
      assert.equal(businessSnapshot(), before);
      assert.equal(authSnapshot(), authBefore);
    });

    await test('F3-05: token sin permiso IAM → 403 OWNER_TOKEN_INSUFFICIENT_PERMISSION', async () => {
      mockAuth.scenario = { kind: 'owner-forbidden' };
      const before = businessSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-forbidden',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 403, JSON.stringify(r.json));
      assert.equal(r.json.code, 'OWNER_TOKEN_INSUFFICIENT_PERMISSION');
      assert.notEqual(r.json.code, 'AUTH_IDENTITY_NOT_FOUND');
      assert.equal(businessSnapshot(), before);
    });

    await test('F3-06: lookup HTTP 500 → 502 AUTH_LOOKUP_FAILED, cero escrituras', async () => {
      mockAuth.scenario = { kind: 'owner-lookup-500' };
      const before = businessSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-500',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 502, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_LOOKUP_FAILED');
      assert.notEqual(r.json.code, 'AUTH_IDENTITY_NOT_FOUND');
      assert.equal(businessSnapshot(), before);
    });

    await test('F3-07: caída de red en lookup → 502 AUTH_LOOKUP_FAILED, no se crea identidad', async () => {
      mockAuth.scenario = { kind: 'network-down' };
      const before = businessSnapshot();
      const authBefore = authSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-net',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 502, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_LOOKUP_FAILED');
      assert.equal(businessSnapshot(), before);
      assert.equal(authSnapshot(), authBefore);
    });

    await test('F3-08: lookup verificado distingue vínculo obsoleto (STALE_AUTH_LINK, sin activar)', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const before = businessSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-stale',
        mode: 'GENERATE_TEMP',
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'STALE_AUTH_LINK');
      assert.notEqual(r.json.code, 'AUTH_IDENTITY_UNVERIFIED');
      assert.equal(businessSnapshot(), before, 'no crea identidad ni modifica el vínculo');
    });

    await test('F3-09: lote reenvía token y aísla rechazo por cuenta; no expone el token', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const ok = await postJson('/api/admin/cuentas/activar-acceso-lote', {
        cuentaUids: ['user-owner-lote-ok', 'user-owner-lote-bad'],
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.summary?.activated, 2);
      assert.equal(ok.json.summary?.errors, 0);
      assert.ok(!JSON.stringify(ok.json).includes(OWNER_TOKEN));

      // Ahora se procesa un lote nuevo con un token que sólo es rechazado al
      // consultar una de las cuentas: esa cuenta falla, la otra se activa.
      mockAuth.scenario = { kind: 'owner-reject-email', emailNeedle: 'ownerloted' };
      const mixed = await postJson('/api/admin/cuentas/activar-acceso-lote', {
        cuentaUids: ['user-owner-lote-c', 'user-owner-lote-d'],
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(mixed.status, 200, JSON.stringify(mixed.json));
      assert.equal(mixed.json.summary?.activated, 1);
      assert.equal(mixed.json.summary?.errors, 1);
      const bad = (mixed.json.results || []).find(
        (r: any) => r.cuentaUid === 'user-owner-lote-d'
      );
      assert.equal(bad?.code, 'OWNER_TOKEN_REJECTED');
      const good = (mixed.json.results || []).find(
        (r: any) => r.cuentaUid === 'user-owner-lote-c'
      );
      assert.equal(good?.status, 'ACTIVATED');
      assert.ok(!JSON.stringify(mixed.json).includes(OWNER_TOKEN));
    });

    await test('F3-10: lote con token inválido → 400 y no procesa ninguna cuenta', async () => {
      const before = businessSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso-lote', {
        cuentaUids: ['user-owner-lote-ok', 'user-owner-lote-bad'],
        ownerOauthToken: 'x',
      });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(r.json.code, 'INVALID_OWNER_TOKEN');
      assert.equal(businessSnapshot(), before);
    });

    await test('F3-11: activación inicial con token válido funciona y no devuelve el token', async () => {
      mockAuth.scenario = { kind: 'owner-ok' };
      const r = await postJson('/api/admin/cuentas/activacion-inicial', {
        cuentaUid: 'user-initial-ok',
        confirm: true,
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.success, true);
      assert.ok(r.json.initialCredentials?.username);
      assert.ok(!JSON.stringify(r.json).includes(OWNER_TOKEN));
      assert.ok(!businessSnapshot().includes(OWNER_TOKEN));
    });

    await test('F3-12: activación inicial con token rechazado → 401, cero escrituras', async () => {
      mockAuth.scenario = { kind: 'owner-rejected' };
      const before = businessSnapshot();
      const r = await postJson('/api/admin/cuentas/activacion-inicial', {
        cuentaUid: 'user-initial-rejected',
        confirm: true,
        ownerOauthToken: OWNER_TOKEN,
      });
      assert.equal(r.status, 401, JSON.stringify(r.json));
      assert.equal(r.json.code, 'OWNER_TOKEN_REJECTED');
      assert.equal(businessSnapshot(), before);
    });

    await test('F3-14: sin token, un vínculo histórico exige verificación real y falla cerrado (no adivina)', async () => {
      const before = businessSnapshot();
      const authBefore = authSnapshot();
      const r = await postJson('/api/admin/cuentas/activar-acceso', {
        cuentaUid: 'user-owner-stale',
        mode: 'GENERATE_TEMP',
      });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.code, 'AUTH_STATE_UNVERIFIED');
      assert.equal(businessSnapshot(), before);
      assert.equal(authSnapshot(), authBefore);
    });

    await test('F3-13: cliente y UI exponen ownerOauthToken y limpieza en activación ordinaria/inicial/lote', async () => {
      const client = await import('node:fs').then((fs) =>
        fs.readFileSync('src/services/authClientService.ts', 'utf8')
      );
      const page = await import('node:fs').then((fs) =>
        fs.readFileSync('src/pages/CuentasPage.tsx', 'utf8')
      );
      for (const marker of [
        'ownerOauthToken?: string',
        'options?: { ownerOauthToken?: string }',
        'input-owner-token-activar',
        'input-owner-token-activacion-inicial',
        'btn-toggle-owner-token-activar',
        'btn-toggle-owner-token-activacion-inicial',
      ]) {
        assert.ok(client.includes(marker) || page.includes(marker), `falta marcador ${marker}`);
      }
      // El token se limpia antes de cualquier retorno de error.
      const activationBlock = page.slice(
        page.indexOf('const handleSubmitSingleActivation'),
        page.indexOf('const handleOpenResetPasswordModal')
      );
      const initialBlock = page.slice(
        page.indexOf('const handleSubmitInitialActivation'),
        page.indexOf('const handleToggleSelectBatch')
      );
      for (const [name, block] of [
        ['activation', activationBlock],
        ['initial', initialBlock],
      ] as const) {
        const callIndex = block.indexOf('ownerOauthToken: ownerToken');
        const clearIndex = block.indexOf('clearActivationOwnerToken()', callIndex);
        const clearInitialIndex = block.indexOf('clearInitialOwnerToken()', callIndex);
        assert.ok(callIndex >= 0, `${name}: envía token`);
        assert.ok(
          clearIndex >= 0 || clearInitialIndex >= 0,
          `${name}: limpia token tras la llamada (éxito o error)`
        );
      }
    });
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await mockFs.stop();
    if (savedSvc !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = savedSvc;
    if (savedAdc !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
  }

  console.log(`\n=== RESULTADO FASE 3: ${passed} superadas, ${failed} fallidas ===\n`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('Error fatal FASE 3:', err);
  process.exit(1);
});

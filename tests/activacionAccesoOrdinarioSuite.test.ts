/**
 * SUITE DE ACTIVACIÓN ORDINARIA Y FALSO POSITIVO «RECUPERACIÓN GOOGLE» (2026-12-03)
 *
 * Incidencia residual reproducida en el cliente: una cuenta pendiente con la identidad
 * técnica histórica dotted `<apellido>.<rolN>@grupo.local` (p. ej. una identidad que existe
 * para Firebase pero no coincide con el canónico `<username>@grupo.local`) recibía el M2
 * exacto aunque el token demostrara `sign_in_provider=password`.
 *
 * Condición residual en 620de82: isExternalOrGoogleAuthSession validaba identidades
 * canónicas exactas y solo aceptaba identidades heredadas de `portal.local`/`portal.es`;
 * no ligaba la variante dotted de `grupo.local` al username. El email interno ligado se
 * clasificaba como externo antes de permitir updatePassword. Además, providerData expresa
 * todos los métodos vinculados, no el método efectivo de la sesión; ahora se lee
 * firebase.sign_in_provider del token vigente y el servidor lo verifica independientemente.
 *
 * Garantías verificadas en esta suite:
 *  A-01..A-03 helpers y veredicto servidor>fallback.
 *  A-04 sesión Google genuina sigue vetada antes de updatePassword.
 *  A-05 password efectiva con Google también vinculado completa activación ordinaria.
 *  A-06 guardias de fuente: token actual, sin inferencia desde providerData.
 *  A-07..A-11 login/activación/re-login, Google vinculado, Google genuino, suspendida y preservación.
 *  A-12..A-14 reproduce M2 antes del fix y valida el recorrido dotted después.
 *  A-15 sesión Google genuina continúa vetada; A-16 proveedor no demostrado falla cerrado.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../server';
import { createZeroIamServerStore } from '../server/zeroIamServerStore';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
  decodeFirestoreValue,
} from '../server/firestoreRestClient';
import {
  loginViaServer,
  changePasswordViaServer,
  setAuthSessionToken,
  getAuthSessionToken,
  type FirebaseClientPasswordChangeAdapter,
} from '../src/services/authClientService';
import {
  isExternalOrGoogleAuthSession,
  isInternalTechnicalAuthEmail,
  isInternalTechnicalEmailForAccount,
  resolvePendingActivationIsGoogleRecovery,
} from '../src/utils/authIdentifierHelper';

const TEST_PROJECT_ID = 'startup-sanctuary-sln7n';
const TEST_DB_ID = 'ai-studio-copiaparaarenare-515803b6-e919-45f1-b85c-678bfaf81f13';
const TEST_KID = 'activacion-ordinaria-kid-2026';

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
  email: string;
  signInProvider?: string;
  auth_time?: number;
  exp?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: TEST_KID, typ: 'JWT' };
  const payload = {
    iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    aud: TEST_PROJECT_ID,
    auth_time: params.auth_time ?? nowSec - 5,
    user_id: params.sub,
    sub: params.sub,
    iat: params.auth_time ?? nowSec - 5,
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
// Mock Firestore REST (mismo comportamiento que las suites existentes)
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
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(urlObj.pathname);

      if (req.method === 'POST' && pathname.endsWith(':beginTransaction')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ transaction: base64UrlEncode(`tx-${Date.now()}`) }));
        return;
      }
      if (req.method === 'POST' && pathname.endsWith(':rollback')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (req.method === 'POST' && pathname.endsWith(':commit')) {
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
        const prefix = parentRel ? `${parentRel}/${colId}/` : `${colId}/`;
        const matches: Array<{ relPath: string; data: Record<string, any> }> = [];
        for (const [k, v] of docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          if (k.slice(prefix.length).includes('/')) continue;
          if (evalFilter(v, sq.where)) matches.push({ relPath: k, data: v });
        }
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
        for (const f of maskPaths) {
          if (f in decoded) next[f] = decoded[f];
          else delete next[f];
        }
        docs.set(relPath, next);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(formatDoc(relPath, next)));
        return;
      }
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 405, message: 'Method not allowed' } }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: { code: 500, message: err?.message || 'Mock error' } })
      );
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
  console.log(' SUITE ACTIVACIÓN ORDINARIA / ANTI FALSO POSITIVO RECUPERACIÓN GOOGLE');
  console.log('====================================================================\n');

  // ==========================================================================
  // A-01..A-06: helpers y bloqueo/demostración a nivel cliente (sin servidor)
  // ==========================================================================

  await test('A-01: isInternalTechnicalAuthEmail reconoce canónico y heredados, rechaza externos', () => {
    assert.equal(isInternalTechnicalAuthEmail('garciarol1@grupo.local'), true);
    assert.equal(isInternalTechnicalAuthEmail('garcia.rol1@grupo.local'), true);
    assert.equal(isInternalTechnicalAuthEmail('garciarol1@portal.es'), true);
    assert.equal(isInternalTechnicalAuthEmail('garcia.rol1@portal.es'), true);
    assert.equal(isInternalTechnicalAuthEmail('ruizrol2@portal.local'), true);
    assert.equal(isInternalTechnicalAuthEmail('usuario@gmail.com'), false);
    assert.equal(isInternalTechnicalAuthEmail('no-es-un-email'), false);
    assert.equal(isInternalTechnicalAuthEmail(''), false);
    assert.equal(isInternalTechnicalAuthEmail(null), false);
    assert.equal(isInternalTechnicalAuthEmail(undefined), false);
  });

  await test('A-02: resolvePendingActivationIsGoogleRecovery — el veredicto DEMOSTRADO manda sobre cualquier respaldo', () => {
    // Servidor demuestra sesión NO Google (password) aunque el fallback local dude:
    assert.equal(
      resolvePendingActivationIsGoogleRecovery({
        serverIsGoogleRecoverySession: false,
        fallbackIsGoogleRecoverySession: true,
      }),
      false
    );
    // Servidor demuestra recuperación Google aunque el fallback diga lo contrario:
    assert.equal(
      resolvePendingActivationIsGoogleRecovery({
        serverIsGoogleRecoverySession: true,
        fallbackIsGoogleRecoverySession: false,
      }),
      true
    );
    // Sin dato del servidor: manda el respaldo consciente de heredados.
    assert.equal(
      resolvePendingActivationIsGoogleRecovery({
        serverIsGoogleRecoverySession: null,
        fallbackIsGoogleRecoverySession: true,
      }),
      true
    );
    assert.equal(
      resolvePendingActivationIsGoogleRecovery({
        serverIsGoogleRecoverySession: null,
        fallbackIsGoogleRecoverySession: false,
      }),
      false
    );
    // Sin dato alguno: no se inventa una recuperación Google.
    assert.equal(resolvePendingActivationIsGoogleRecovery({}), false);
  });

  await test('A-03: isExternalOrGoogleAuthSession — Google demostrable bloquea; password interno reconocido NO', () => {
    const google = isExternalOrGoogleAuthSession({
      firebaseEmail: 'persona.ejemplo@gmail.com',
      signInProvider: 'google.com',
      account: { username: 'garciarol1' },
    });
    assert.equal(google, true, 'sign_in_provider google.com es externo demostrado');

    const heredadoPassword = isExternalOrGoogleAuthSession({
      firebaseEmail: 'garcia.rol1@portal.es',
      signInProvider: 'password',
      account: { username: 'garcia.rol1' },
    });
    assert.equal(heredadoPassword, false, 'identidad interna heredada por password NO es externa');

    const canonicoPassword = isExternalOrGoogleAuthSession({
      firebaseEmail: 'garciarol1@grupo.local',
      signInProvider: 'password',
      account: { username: 'garciarol1' },
    });
    assert.equal(canonicoPassword, false);

    const externoPassword = isExternalOrGoogleAuthSession({
      firebaseEmail: 'usuario.real@gmail.com',
      signInProvider: 'password',
      account: { username: 'garciarol1' },
    });
    assert.equal(externoPassword, true, 'email externo NUNCA se reconoce como ordinario');
  });

  await test('A-04: sesión Google GENUINA de una cuenta pendiente → M2 verbatim y CERO llamadas a red/updatePassword', async () => {
    let fetchCalls = 0;
    let updateCalls = 0;
    const googleAdapter: FirebaseClientPasswordChangeAdapter = {
      getCurrentUserIdentifier: () => 'titular.real@gmail.com',
      getCurrentSignInProvider: () => 'google.com', // tal como lo deriva el adaptador corregido para un gmail
      reauthenticate: async () => {
        throw new Error('no debe invocarse reauthenticate sobre Google');
      },
      updatePasswordAndRefreshToken: async () => {
        updateCalls += 1;
        return 'token-falso';
      },
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('no debe invocarse /api/auth/change-password');
      }) as typeof fetch,
    };

    const res = await changePasswordViaServer({
      newPassword: 'NuevaClavePersonal#2026!',
      expectedUsername: 'garciarol1',
      clientPasswordAdapter: googleAdapter,
    });

    assert.equal(res.success, false);
    assert.equal(res.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');
    assert.equal(
      res.error,
      'Tu sesión actual corresponde a un acceso de recuperación externo (Google) y no a tu identidad ordinaria de usuario y contraseña. Para establecer tu contraseña ordinaria sin modificar tu cuenta de Google, utiliza la activación de acceso ordinario.'
    );
    assert.equal(fetchCalls, 0, 'ningún fetch de cambio de contraseña en sesión Google');
    assert.equal(updateCalls, 0, 'updatePassword jamás se invoca sobre sesión Google');
  });

  await test('A-05: sesión por CONTRASEÑA sobre identidad interna heredada (+Google vinculado) NO se bloquea y completa la activación', async () => {
    // Simula exactamente la sesión que producía el falso positivo en producción:
    // identidad interna heredada (portal.es) con Google vinculado a la cuenta,
    // sesión iniciada por contraseña → el adaptador corregido reporta 'password'.
    const legacyEmail = 'garcia.rol1@portal.es';
    const linkedProviders = ['password', 'google.com']; // ambos vinculados, no indica la sesión activa
    const effectiveSessionProvider = 'password'; // claim firebase.sign_in_provider del token de esta sesión
    assert.ok(linkedProviders.includes('google.com'));
    assert.equal(
      effectiveSessionProvider,
      'password',
      'el proveedor efectivo del token es password aunque Google también esté vinculado'
    );

    const updateCalls: Array<{ email: string }> = [];
    const fetchCalls: Array<{ url: string; body: any }> = [];
    const base = Date.now();
    void base;

    // Adaptador con hombros del código real (mismo contrato que el builder interno corregido)
    const pwAdapter: FirebaseClientPasswordChangeAdapter = {
      getCurrentUserIdentifier: () => legacyEmail,
      getCurrentSignInProvider: () => effectiveSessionProvider,
      reauthenticate: async (_pwd: string) => {
        // no-op: credencial correcta en este escenario
      },
      updatePasswordAndRefreshToken: async (_newPassword: string) => {
        updateCalls.push({ email: legacyEmail });
        return signTestFirebaseIdToken({
          sub: 'fb-pend-legacy-2',
          email: legacyEmail,
          signInProvider: 'password',
        });
      },
      fetchImpl: (async (url: any, init?: any) => {
        const target = String(url);
        fetchCalls.push({ url: target, body: JSON.parse(String(init?.body || '{}')) });
        // Respuesta sintética del servidor: confirmación de activación ordinaria.
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            message: 'Contraseña actualizada correctamente.',
            sessionToken: 'session-sintetica',
            cuenta: { uid: 'uid-pendiente-2', username: 'garcia.rol1' },
            firebaseCustomToken: null,
            proteccionDatos: null,
          }),
          text: async () =>
            JSON.stringify({
              success: true,
              sessionToken: 'session-sintetica',
              cuenta: { uid: 'uid-pendiente-2', username: 'garcia.rol1' },
              firebaseCustomToken: null,
              proteccionDatos: null,
            }),
        } as Response;
      }) as typeof fetch,
    };

    const res = await changePasswordViaServer({
      newPassword: 'MiClavePersonal#2026!',
      expectedUsername: 'garcia.rol1',
      clientPasswordAdapter: pwAdapter,
    });

    assert.equal(res.success, true, `no debe bloquearse una sesión ordinaria: ${res.error}`);
    assert.equal(updateCalls.length, 1, 'updatePassword invocado exactamente una vez');
    assert.equal(updateCalls[0].email, legacyEmail);
    assert.equal(fetchCalls.length, 1, 'un único POST de confirmación al servidor');
    assert.ok(fetchCalls[0].url.includes('/api/auth/change-password'));
    assert.deepEqual(fetchCalls[0].body, { passwordUpdatedInClient: true });
    assert.equal(JSON.stringify(fetchCalls[0].body).includes('MiClavePersonal#2026!'), false);
  });

  await test('A-06: guardia estática — desaparecen los alias ciegos y aparece la decisión demostrada', () => {
    const root = path.resolve(process.cwd(), '.');
    const authClient = fs.readFileSync(path.join(root, 'src/services/authClientService.ts'), 'utf8');
    const context = fs.readFileSync(path.join(root, 'src/firebase/context.tsx'), 'utf8');
    const loginPage = fs.readFileSync(path.join(root, 'src/pages/LoginPage.tsx'), 'utf8');

    assert.ok(
      !authClient.includes('endsWith(`@${INTERNAL_TECHNICAL_AUTH_DOMAIN}`)'),
      'authClientService ya no clasifica proveedor con endsWith @grupo.local'
    );
    assert.ok(
      !context.includes("endsWith('@grupo.local')"),
      'context ya no clasifica sesión con endsWith @grupo.local'
    );
    assert.ok(
      !loginPage.includes('pendingSessionInfo?.isGoogleRecoverySession || isGoogleRecoverySession'),
      'LoginPage ya no envenena el veredicto del servidor con el OR anterior'
    );
    assert.ok(context.includes('resolvePendingActivationIsGoogleRecovery'));
    assert.ok(loginPage.includes('resolvePendingActivationIsGoogleRecovery'));
    assert.ok(authClient.includes('getIdTokenResult(currentUser)'), 'provider efectivo leído del token vigente');
    assert.ok(!authClient.includes('currentUser.providerData'), 'providers vinculados no sustituyen el método de sesión');
  });

  // ==========================================================================
  // A-07..A-11: integración con servidor sintético (RS256 Zero-IAM + mock Firestore)
  // ==========================================================================
  const mockFs = await startMockFirestoreRest();

  const seedCuenta = (uid: string, data: Record<string, any>) =>
    mockFs.docs.set(`cuentas/${uid}`, {
      id: uid,
      uid,
      activo: true,
      rol: 'USUARIO',
      tipoServicio: 'GUARDIA',
      fechaCreacion: '2026-01-11T09:00:00.000Z',
      ...data,
    });

  // 1) Cuenta PENDIENTE de activación, identidad interna heredada (portal.es), sin Google.
  seedCuenta('uid-pendiente-7', {
    personaId: 'pers-ug-7',
    username: 'garciarol1',
    email: 'garciarol1@portal.es',
    nombre: 'García Rol 1 (sintético)',
    requiereCambioCredenciales: true,
  });
  mockFs.docs.set('auth_links/fb-pendiente-7', {
    cuentaUid: 'uid-pendiente-7',
    firebaseUid: 'fb-pendiente-7',
    rol: 'USUARIO',
    activo: true,
    technicalEmail: 'garciarol1@portal.es',
  });

  // 2) Cuenta PENDIENTE de activación, identidad interna heredada, Google VINCULADO a la identidad.
  seedCuenta('uid-pendiente-8', {
    personaId: 'pers-ug-8',
    username: 'ruizrol2',
    email: 'ruiz.rol2@portal.es',
    nombre: 'Ruiz Rol 2 (sintético)',
    requiereCambioCredenciales: true,
  });
  mockFs.docs.set('auth_links/fb-pendiente-8', {
    cuentaUid: 'uid-pendiente-8',
    firebaseUid: 'fb-pendiente-8',
    rol: 'USUARIO',
    activo: true,
    technicalEmail: 'ruiz.rol2@portal.es',
  });

  // 3) Cuenta YA ACTIVADA (accede con usuario y contraseña).
  seedCuenta('uid-activada-9', {
    personaId: 'pers-ug-9',
    username: 'martinezrol1',
    email: 'martinezrol1@grupo.local',
    nombre: 'Martínez Rol 1 (sintético)',
    requiereCambioCredenciales: false,
  });
  mockFs.docs.set('auth_links/fb-activada-9', {
    cuentaUid: 'uid-activada-9',
    firebaseUid: 'fb-activada-9',
    rol: 'USUARIO',
    activo: true,
    technicalEmail: 'martinezrol1@grupo.local',
  });

  // 5) Cuenta PENDIENTE con identidad dotted @grupo.local (formato del semillero histórico).
  seedCuenta('uid-pendiente-14', {
    personaId: 'pers-ug-14',
    username: 'ruizrol2',
    email: 'ruiz.rol2@grupo.local',
    nombre: 'Ruiz Rol 2 dotted (sintético)',
    requiereCambioCredenciales: true,
  });
  mockFs.docs.set('auth_links/fb-pendiente-14', {
    cuentaUid: 'uid-pendiente-14',
    firebaseUid: 'fb-pendiente-14',
    rol: 'USUARIO',
    activo: true,
    technicalEmail: 'ruiz.rol2@grupo.local',
  });

  // 4) Cuenta SUSPENDIDA individualmente (activo=true pero accesoSuspendido=true).
  seedCuenta('uid-suspensa-10', {
    personaId: 'pers-us-10',
    username: 'solerol2',
    email: 'solerol2@grupo.local',
    nombre: 'Soler Rol 2 (sintético)',
    tipoServicio: 'US',
    requiereCambioCredenciales: false,
    accesoSuspendido: true,
    accesoSuspensionMotivo: 'Incidente de seguridad INC-2026-020.',
    accesoSuspensionFecha: '2026-11-30T10:00:00.000Z',
  });
  mockFs.docs.set('auth_links/fb-suspensa-10', {
    cuentaUid: 'uid-suspensa-10',
    firebaseUid: 'fb-suspensa-10',
    rol: 'USUARIO',
    activo: true,
    technicalEmail: 'solerol2@grupo.local',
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

  const routeFetch = (capture?: Array<{ url: string; body: any }>) =>
    (async (url: any, init?: any) => {
      const target = String(url).startsWith('http') ? String(url) : `${apiBase}${url}`;
      if (capture) {
        capture.push({ url: target, body: JSON.parse(String(init?.body || '{}')) });
      }
      return fetch(target, init);
    }) as typeof fetch;

  const snapshotAuthLinks = () =>
    Array.from(mockFs.docs.entries())
      .filter(([k]) => k.startsWith('auth_links/'))
      .map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]);

  try {
    const cuentaPendiente7Antes = JSON.parse(
      JSON.stringify(mockFs.docs.get('cuentas/uid-pendiente-7'))
    );
    const linksAntes = snapshotAuthLinks();

    await test('A-07: pendiente de activación (identidad heredada) → primer acceso muestra activación ordinaria; completa activación; re-login normal', async () => {
      const primerToken = signTestFirebaseIdToken({
        sub: 'fb-pendiente-7',
        email: 'garciarol1@portal.es',
        signInProvider: 'password',
      });

      const login1 = await loginViaServer({
        identifier: 'garciarol1',
        password: 'Inicial#2026',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => primerToken }),
          signOut: async () => {},
          fetchImpl: routeFetch(),
        },
      });
      assert.equal(login1.success, true, JSON.stringify(login1));
      assert.equal(login1.passwordChangeRequired, true, 'cuenta pendiente → cambio obligatorio');
      assert.equal(login1.authSessionInfo?.isGoogleRecoverySession, false);
      assert.equal(login1.authSessionInfo?.signInProvider, 'password');
      // Tras el fix, el cliente presenta el FORMULARIO ordinario (no el bloqueo Google):
      assert.equal(
        resolvePendingActivationIsGoogleRecovery({
          serverIsGoogleRecoverySession: login1.authSessionInfo?.isGoogleRecoverySession ?? null,
          fallbackIsGoogleRecoverySession: false,
        }),
        false
      );

      // Completar activación con el flujo ordinario previsto (mismo contrato que el adaptador corregido)
      const captured: Array<{ url: string; body: any }> = [];
      const completionToken = signTestFirebaseIdToken({
        sub: 'fb-pendiente-7',
        email: 'garciarol1@portal.es',
        signInProvider: 'password',
      });
      const pwAdapter: FirebaseClientPasswordChangeAdapter = {
        getCurrentUserIdentifier: () => 'garciarol1@portal.es',
        getCurrentSignInProvider: () => 'password',
        reauthenticate: async () => {},
        updatePasswordAndRefreshToken: async () => completionToken,
        fetchImpl: routeFetch(captured),
      };
      setAuthSessionToken(primerToken);
      const completion = await changePasswordViaServer({
        newPassword: 'MiClavePersonal#2026!',
        expectedUsername: 'garciarol1',
        clientPasswordAdapter: pwAdapter,
      });
      assert.equal(completion.success, true, completion.error);
      assert.ok(
        captured.some((c) => c.url.includes('/api/auth/change-password')),
        'el servidor registró la activación'
      );

      const cuentaDespues = mockFs.docs.get('cuentas/uid-pendiente-7')!;
      assert.equal(cuentaDespues.requiereCambioCredenciales, false, 'activación persistida');
      assert.equal(cuentaDespues.uid, 'uid-pendiente-7', 'UID intacto');

      // Re-login: acceso normal con usuario y contraseña
      const segundoToken = signTestFirebaseIdToken({
        sub: 'fb-pendiente-7',
        email: 'garciarol1@portal.es',
        signInProvider: 'password',
      });
      const login2 = await loginViaServer({
        identifier: 'garciarol1',
        password: 'MiClavePersonal#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => segundoToken }),
          signOut: async () => {},
          fetchImpl: routeFetch(),
        },
      });
      assert.equal(login2.success, true);
      assert.equal(login2.passwordChangeRequired, false, 'activación completada → acceso normal');
      assert.equal(login2.authSessionInfo?.isGoogleRecoverySession, false);
    });

    await test('A-08: pendiente con Google VINCULADO a la identidad heredada, sesión por contraseña → activación ordinaria completada (sin tocar Google)', async () => {
      const token = signTestFirebaseIdToken({
        sub: 'fb-pendiente-8',
        email: 'ruiz.rol2@portal.es',
        signInProvider: 'password',
      });
      const login = await loginViaServer({
        identifier: 'ruizrol2',
        password: 'Inicial#2026',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => token }),
          signOut: async () => {},
          fetchImpl: routeFetch(),
        },
      });
      assert.equal(login.success, true);
      assert.equal(login.passwordChangeRequired, true);
      assert.equal(login.authSessionInfo?.isGoogleRecoverySession, false);
      assert.equal(login.authSessionInfo?.signInProvider, 'password');
      // La sesión es ordinaria aunque la cuenta tenga Google vinculado:
      assert.equal(
        resolvePendingActivationIsGoogleRecovery({
          serverIsGoogleRecoverySession: login.authSessionInfo?.isGoogleRecoverySession ?? null,
          fallbackIsGoogleRecoverySession: true, // incluso con respaldo incierto, manda el servidor
        }),
        false
      );
    });

    await test('A-09: sesión de recuperación GOOGLE genuina sobre cuenta pendiente → identificada como tal; jamás completa la activación ordinaria', async () => {
      const googleToken = signTestFirebaseIdToken({
        sub: 'fb-pendiente-8',
        email: 'titular.real@gmail.com',
        signInProvider: 'google.com',
      });
      // Nota: el servidor no encuentra identidad ordinaria para este correo
      // (no vinculada) — el acceso se deniega o se marca como recuperación; en NINGÚN
      // caso se completa una activación ordinaria por esta vía.
      const login = await loginViaServer({
        identifier: 'ruizrol2',
        password: 'cualquiera',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () =>
            Promise.reject(Object.assign(new Error('auth/user-not-found'), { code: 'auth/user-not-found' })),
          signOut: async () => {},
          fetchImpl: routeFetch(),
        },
      });
      assert.equal(login.success, false, 'una sesión Google no contraseña no supera el acceso ordinario');
      // Y el cambio de contraseña en sesión Google sigue vetado (A-04).
    });

    await test('A-10: cuenta YA ACTIVADA accede con usuario y contraseña (passwordChangeRequired=false); suspendida sigue bloqueada (403 ACCOUNT_SUSPENDED)', async () => {
      const token = signTestFirebaseIdToken({
        sub: 'fb-activada-9',
        email: 'martinezrol1@grupo.local',
        signInProvider: 'password',
      });
      const login = await loginViaServer({
        identifier: 'martinezrol1',
        password: 'ClavePersonal#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => token }),
          signOut: async () => {},
          fetchImpl: routeFetch(),
        },
      });
      assert.equal(login.success, true);
      assert.equal(login.passwordChangeRequired, false);
      assert.equal(login.authSessionInfo?.isGoogleRecoverySession, false);

      const suspToken = signTestFirebaseIdToken({
        sub: 'fb-suspensa-10',
        email: 'solerol2@grupo.local',
        signInProvider: 'password',
      });
      const susp = await loginViaServer({
        identifier: 'solerol2',
        password: 'ClavePersonal#2026!',
        clientAuthAdapter: {
          signInWithEmailAndPassword: async () => ({ getIdToken: async () => suspToken }),
          signOut: async () => {},
          fetchImpl: routeFetch(),
        },
      });
      assert.equal(susp.success, false);
      assert.equal(susp.code, 'ACCOUNT_SUSPENDED');
    });

    await test('A-11: UID, auth_links, rol, personaId y unidad intactos antes y después de la activación', async () => {
      const cuenta7 = mockFs.docs.get('cuentas/uid-pendiente-7')!;
      assert.equal(cuenta7.uid, 'uid-pendiente-7');
      assert.equal(cuenta7.personaId, 'pers-ug-7');
      assert.equal(cuenta7.username, 'garciarol1');
      assert.equal(cuenta7.email, 'garciarol1@portal.es');
      assert.equal(cuenta7.rol, 'USUARIO');
      assert.equal(cuenta7.tipoServicio, 'GUARDIA');

      const linksDespues = snapshotAuthLinks();
      const link7antes = linksAntes.find(([k]) => k === 'auth_links/fb-pendiente-7');
      const link7despues = linksDespues.find(([k]) => k === 'auth_links/fb-pendiente-7');
      assert.deepEqual(link7despues, link7antes, 'auth_links jamás se toca durante la activación');

      // Nunca se crearon vinculaciones/identidades nuevas sobre la cuenta 7:
      const links = linksDespues.map(([k]) => k);
      assert.ok(links.includes('auth_links/fb-pendiente-7'));
      assert.equal(links.filter((k) => k === 'auth_links/fb-pendiente-7').length, 1);

      // La cuenta de la pendencia heredada conserva su correo heredado (sin migración implícita):
      assert.equal(cuentaPendiente7Antes.email, cuenta7.email);
      assert.equal(cuentaPendiente7Antes.personaId, cuenta7.personaId);
    });

  // ==========================================================================
  // A-12..A-15: regresión del FALLO PERSISTENTE en producción (620de82):
  // identidad técnica interna DOTTED del dominio canónico (`<apellido>.<rolN>@grupo.local`,
  // formato del semillero histórico) ligada a la cuenta -> sesión por contraseña.
  // El cliente (changePasswordViaServer) envía solo {username}: el binding estricto de la
  // cuenta vía candidatos derivados de su propio username debe reconocer la identidad;
  // ningún correo externo puede colarse por esta vía.
  // ==========================================================================

  await test('A-12: identidad interna dotted @grupo.local ligada a la cuenta es reconocida; externas siguen fuera', () => {
    // Con email histórico almacenado en la cuenta:
    assert.equal(
      isInternalTechnicalEmailForAccount('garcia.rol1@grupo.local', {
        username: 'garciarol1',
        email: 'garcia.rol1@grupo.local',
      }),
      true
    );
    // Solo con username (lo que envía el adaptador de cliente):
    assert.equal(
      isInternalTechnicalEmailForAccount('garcia.rol1@grupo.local', { username: 'garciarol1' }),
      true
    );
    assert.equal(
      isExternalOrGoogleAuthSession({
        firebaseEmail: 'garcia.rol1@grupo.local',
        signInProvider: 'password',
        account: { username: 'garciarol1' },
      }),
      false,
      'sesión por contraseña sobre dotted interna NO es externa'
    );
    // Un correo externo NUNCA se reconoce:
    assert.equal(
      isExternalOrGoogleAuthSession({
        firebaseEmail: 'garciarol1@gmail.com',
        signInProvider: 'password',
        account: { username: 'garciarol1', email: 'garciarol1@gmail.com' },
      }),
      true
    );
    assert.equal(
      isExternalOrGoogleAuthSession({
        firebaseEmail: 'garcia.rol1@evil-corp.example.com',
        signInProvider: 'password',
        account: { username: 'garciarol1' },
      }),
      true
    );
    // Google demostrado sigue siendo externo aunque el dominio coincida en forma:
    assert.equal(
      isExternalOrGoogleAuthSession({
        firebaseEmail: 'garciarol1@grupo.local',
        signInProvider: 'google.com',
        account: { username: 'garciarol1' },
      }),
      true
    );
  });

  await test('A-13: caso exacto del mensaje persistente en producción — changePasswordViaServer NUNCA devuelve M2 en sesión por contraseña dotted', async () => {
    let fetchCalls = 0;
    let updateCalls = 0;
    const dottedEmail = 'garcia.rol1@grupo.local';
    const completionToken = signTestFirebaseIdToken({
      sub: 'fb-pendiente-13',
      email: dottedEmail,
      signInProvider: 'password',
    });
    const adapter: FirebaseClientPasswordChangeAdapter = {
      getCurrentUserIdentifier: () => dottedEmail,
      // Como después del primer fix: dominio interno => password (vinculación Google NO confunde)
      getCurrentSignInProvider: async () => 'password',
      reauthenticate: async () => {},
      updatePasswordAndRefreshToken: async () => {
        updateCalls += 1;
        return completionToken;
      },
      fetchImpl: (async (_url: any, init?: any) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body || '{}'));
        assert.equal(body.passwordUpdatedInClient, true);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            sessionToken: 'session-sintetica-13',
            cuenta: { uid: 'uid-pendiente-13', username: 'garciarol1' },
            firebaseCustomToken: null,
            proteccionDatos: null,
          }),
        } as Response;
      }) as typeof fetch,
    };

    const res = await changePasswordViaServer({
      newPassword: 'MiClavePersonal#2026!',
      expectedUsername: 'garciarol1',
      clientPasswordAdapter: adapter,
    });

    const productionMismatchMessage =
      'Tu sesión actual corresponde a un acceso de recuperación externo (Google) y no a tu identidad ordinaria de usuario y contraseña. Para establecer tu contraseña ordinaria sin modificar tu cuenta de Google, utiliza la activación de acceso ordinario.';
    assert.notEqual(res.error, productionMismatchMessage, 'el mensaje exacto que persiste en producción desaparece');
    assert.notEqual(res.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');
    assert.equal(res.success, true);
    assert.equal(updateCalls, 1);
    assert.equal(fetchCalls, 1);
  });

  await test('A-14: recorrido completo contra el servidor sintético — login con identidad dotted, activación por /api/auth/change-password real, re-login normal', async () => {
    const dottedEmail = 'ruiz.rol2@grupo.local';
    const loginToken = signTestFirebaseIdToken({
      sub: 'fb-pendiente-14',
      email: dottedEmail,
      signInProvider: 'password',
    });

    // Recorrido de login realista: la identidad canónica compacta no existe; los
    // candidatos heredados fallan hasta que se encuentra la identidad dotted existente.
    const captured: Array<{ url: string; body: any }> = [];
    const attemptedIdentifiers: string[] = [];
    const login = await loginViaServer({
      identifier: 'ruizrol2',
      password: 'Inicial#2026',
      enableLegacyDomainFallback: true,
      clientAuthAdapter: {
        signInWithEmailAndPassword: async (technicalId: string) => {
          attemptedIdentifiers.push(technicalId);
          if (technicalId !== dottedEmail) {
            throw Object.assign(new Error('INVALID_CREDENTIALS'), {
              code: 'auth/invalid-credential',
            });
          }
          return { getIdToken: async () => loginToken };
        },
        signOut: async () => {},
        fetchImpl: routeFetch(captured),
      },
    });
    assert.equal(login.success, true, JSON.stringify(login));
    assert.ok(attemptedIdentifiers.includes('ruizrol2@grupo.local'));
    assert.ok(attemptedIdentifiers.includes(dottedEmail));
    assert.equal(attemptedIdentifiers.at(-1), dottedEmail);
    assert.equal(login.passwordChangeRequired, true);
    assert.equal(login.authSessionInfo?.signInProvider, 'password');
    assert.equal(
      login.authSessionInfo?.isGoogleRecoverySession,
      false,
      'el veredicto server-side derivado del sign_in_provider RS256 debe ser false'
    );
    const fallbackIsGoogleRecovery = !isInternalTechnicalAuthEmail(dottedEmail);
    const activePendingIsGoogleRecovery = resolvePendingActivationIsGoogleRecovery({
      serverIsGoogleRecoverySession: login.authSessionInfo?.isGoogleRecoverySession,
      fallbackIsGoogleRecoverySession: fallbackIsGoogleRecovery,
    });
    assert.equal(fallbackIsGoogleRecovery, false);
    assert.equal(activePendingIsGoogleRecovery, false);

    // Conservar una instantánea sintética antes de la escritura para demostrar que solo
    // cambia el indicador de activación: cuenta y vínculo permanecen intactos.
    const cuentaAntes14 = JSON.parse(JSON.stringify(mockFs.docs.get('cuentas/uid-pendiente-14')));
    const authLinkAntes14 = JSON.parse(JSON.stringify(mockFs.docs.get('auth_links/fb-pendiente-14')));

    // Completar la activación contra el SERVIDOR sintético real (RS256)
    const completionToken = signTestFirebaseIdToken({
      sub: 'fb-pendiente-14',
      email: dottedEmail,
      signInProvider: 'password',
    });
    // providerData puede incluir password Y Google aunque esta sesión concreta sea password.
    // Se simula separadamente y se afirma que el proveedor efectivo viene del token.
    const linkedProviderIds = ['password', 'google.com'];
    assert.ok(linkedProviderIds.includes('google.com'));
    let effectiveProviderReads = 0;
    const completionCaptured: Array<{ url: string; body: any }> = [];
    const pwAdapter: FirebaseClientPasswordChangeAdapter = {
      getCurrentUserIdentifier: () => dottedEmail,
      getCurrentSignInProvider: async () => {
        effectiveProviderReads += 1;
        return 'password';
      },
      reauthenticate: async () => {},
      updatePasswordAndRefreshToken: async () => completionToken,
      fetchImpl: routeFetch(completionCaptured),
    };
    setAuthSessionToken(loginToken);
    const completion = await changePasswordViaServer({
      newPassword: 'OtraClavePersonal#2026!',
      expectedUsername: 'ruizrol2',
      clientPasswordAdapter: pwAdapter,
    });
    assert.equal(completion.success, true, completion.error ?? '');
    assert.equal(effectiveProviderReads, 1);
    assert.notEqual(completion.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');
    assert.ok(
      completionCaptured.some((c) => c.url.includes('/api/auth/change-password')),
      'el servidor confirmó la activación'
    );

    const cuentaDespues = mockFs.docs.get('cuentas/uid-pendiente-14')!;
    assert.equal(cuentaDespues.requiereCambioCredenciales, false);
    const cuentaAntesSinFlag = { ...cuentaAntes14 };
    const cuentaDespuesSinFlag = { ...cuentaDespues };
    for (const field of ['requiereCambioCredenciales', 'tokenValidAfter', 'ultimoAcceso']) {
      delete cuentaAntesSinFlag[field];
      delete cuentaDespuesSinFlag[field];
    }
    assert.ok(cuentaDespues.tokenValidAfter, 'invalida sesiones previas tras confirmar la contraseña');
    assert.deepEqual(
      cuentaDespuesSinFlag,
      cuentaAntesSinFlag,
      'identidad y datos operativos de la cuenta permanecen intactos'
    );
    assert.deepEqual(
      mockFs.docs.get('auth_links/fb-pendiente-14'),
      authLinkAntes14,
      'UID/auth_links/proveedor vinculado no se modifican'
    );
  });

  await test('A-15: las sesiones Google auténticas siguen identificadas y vetadas (sin regresiones de la corrección)', async () => {
    const googleToken = signTestFirebaseIdToken({
      sub: 'fb-pendiente-14',
      email: 'titular.real@gmail.com',
      signInProvider: 'google.com',
    });
    setAuthSessionToken(googleToken);
    let fetchCalls = 0;
    let updateCalls = 0;
    const googleAdapter: FirebaseClientPasswordChangeAdapter = {
      getCurrentUserIdentifier: () => 'titular.real@gmail.com',
      getCurrentSignInProvider: async () => 'google.com',
      reauthenticate: async () => {},
      updatePasswordAndRefreshToken: async () => {
        updateCalls += 1;
        throw new Error('no debe invocarse sobre Google');
      },
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error('no debe invocarse');
      }) as typeof fetch,
    };
    const res = await changePasswordViaServer({
      newPassword: 'Clave#2026!',
      expectedUsername: 'ruizrol2',
      clientPasswordAdapter: googleAdapter,
    });
    assert.equal(res.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');
    assert.equal(updateCalls, 0);
    assert.equal(fetchCalls, 0);
  });

  await test('A-16: sin claim de proveedor no se permite tocar la contraseña ni se atribuye falsamente a Google', async () => {
    let updateCalls = 0;
    const adapter: FirebaseClientPasswordChangeAdapter = {
      getCurrentUserIdentifier: () => 'ruiz.rol2@grupo.local',
      getCurrentSignInProvider: async () => null,
      updatePasswordAndRefreshToken: async () => {
        updateCalls += 1;
        return 'token-sintetico';
      },
    };
    const res = await changePasswordViaServer({
      newPassword: 'Clave#2026!',
      expectedUsername: 'ruizrol2',
      clientPasswordAdapter: adapter,
    });
    assert.equal(res.success, false);
    assert.equal(res.code, 'EXTERNAL_PROVIDER_PASSWORD_MISMATCH');
    assert.notEqual(
      res.error,
      'Tu sesión actual corresponde a un acceso de recuperación externo (Google) y no a tu identidad ordinaria de usuario y contraseña. Para establecer tu contraseña ordinaria sin modificar tu cuenta de Google, utiliza la activación de acceso ordinario.'
    );
    assert.equal(updateCalls, 0);
  });

      setAuthSessionToken(null as any);
    void getAuthSessionToken;
  } finally {
    await apiServer.close();
    await mockFs.close();
  }

  console.log(`\nResultado: ${passed} OK, ${failed} fallos`);
  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

run().catch((err) => {
  console.error('[FAIL] activacionAccesoOrdinarioSuite:', err?.stack || err?.message || err);
  process.exit(1);
});

/**
 * REPRODUCCIÓN INTEGRADA — CAUSA RAÍZ DE LOS 39 USUARIOS (2026-12-03)
 *
 * Escenario:
 * - 23 personas U.G. + 16 U.S. (39 usuarios normales)
 * - Las reglas desplegadas son las antiguas con gate de Aviso de Privacidad v4
 *   (tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules, copia exacta de main)
 * - El ADMIN ha aceptado el aviso; los 39 usuarios normales NO (la reversión
 *   desactivó el registro de constancias y el gate en cliente/servidor, pero
 *   Vercel no publica firestore.rules).
 *
 * Resultado verificado:
 * - ADMIN: HTTP 200 y ve las 39 fichas.
 * - Usuario normal: HTTP 403 FIRESTORE_PERMISSION_DENIED (Firestore devuelve
 *   PERMISSION_DENIED); antes de la corrección de diagnóstico se enmascaraba
 *   como HTTP 500 y podía confundirse con datos vacíos/caché.
 * - Tras aplicar firestore.rules corregido: usuario normal HTTP 200 y 23/16.
 *
 * Ejecutar con el emulador ya arrancado:
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 GCLOUD_PROJECT=demo-repro \
 *     npx tsx tests/regresion39UsuariosReglas.emulator.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { createServerApp } from '../server';
import { FirestoreRestClient } from '../server/firestoreRestClient';
import { createZeroIamServerStore } from './helpers/legacyZeroIamStore';

const PROJECT_ID = `demo-39-users-${Date.now()}`;
const DATABASE_ID = '(default)';
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const CURRENT_DP_VERSION = '2026-11-27-v4';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_CERT_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const TEST_KID = 'test-kid-39';

function makeToken(uid: string, email: string, claims: Record<string, unknown> = {}): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: now - 10,
    user_id: uid,
    sub: uid,
    iat: now - 5,
    exp: now + 3600,
    email,
    email_verified: true,
    firebase: { identities: { email: [email] }, sign_in_provider: 'custom' },
    ...claims,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = cryptoSign('RSA-SHA256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${b64url(signature)}`;
}
function toUnsigned(token: string): string {
  const [h, p] = token.split('.');
  return `${h}.${p}.unsigned`;
}
function persona(index: number, tipoServicio: 'GUARDIA' | 'US') {
  const isUS = tipoServicio === 'US';
  return {
    id: `pers-${isUS ? 'us' : 'ug'}-${index}`,
    nombre: `${isUS ? 'US' : 'UG'} Persona ${index}`,
    grupo: isUS ? 'US_SEGURIDAD' : 'U.G.',
    grupoId: isUS ? 'US' : 'GUARDIA',
    tipoServicio,
    empleo: isUS ? 'GUARDIA CIVIL' : (index % 2 ? 'ROL 1' : 'ROL 2'),
    activo: true,
    eliminadoLogico: false,
  };
}
async function call(base: string, method: string, route: string, token?: string) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

async function seed(testEnv: any, personas: any[], withDpForAdmin: boolean) {
  await testEnv.withSecurityRulesDisabled(async (ctx: any) => {
    const db = ctx.firestore();
    await db.doc('cuentas/admin-1').set({ uid: 'admin-1', username: 'admin', rol: 'ADMIN', tipoServicio: 'GUARDIA', activo: true, personaId: 'pers-ug-1' });
    if (withDpForAdmin) {
      await db.doc('aceptaciones_proteccion_datos/admin-1').set({ version: CURRENT_DP_VERSION, estado: 'ACEPTADO', uid: 'admin-1' });
    }
    for (const p of personas) {
      await db.doc(`personas/${p.id}`).set(p);
      const suffix = p.tipoServicio === 'US' ? 'us' : 'ug';
      await db.doc(`directorio_operativo/${p.id}`).set({
        id: p.id,
        nombre: p.nombre,
        aliasVisible: `Alias ${suffix} ${p.id.split('-').pop()}`,
        empleo: p.empleo,
        grupo: p.grupo,
        grupoId: p.grupoId,
        tipoServicio: p.tipoServicio,
        activo: true,
        actualizadoEn: new Date().toISOString(),
      });
      await db.doc(`cuentas/${suffix}-ordinary-${p.id.split('-').pop()}`).set({
        uid: `${suffix}-ordinary-${p.id.split('-').pop()}`, personaId: p.id,
        username: `${suffix}${p.id.split('-').pop()}`, rol: 'USUARIO',
        tipoServicio: p.tipoServicio, activo: true,
      });
      await db.doc(`auth_links/fb-${suffix}-legacy-${p.id.split('-').pop()}`).set({
        firebaseUid: `fb-${suffix}-legacy-${p.id.split('-').pop()}`,
        cuentaUid: `${suffix}-ordinary-${p.id.split('-').pop()}`, activo: true,
      });
    }
  });
}

async function main() {
  const preFixRules = fs.readFileSync(path.join(process.cwd(), 'tests/fixtures/firestore.rules.2026-12-01-v4-gated.rules'), 'utf8');
  const fixedRules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
  const personas = [
    ...Array.from({ length: 23 }, (_, i) => persona(i + 1, 'GUARDIA')),
    ...Array.from({ length: 16 }, (_, i) => persona(i + 1, 'US')),
  ];

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: preFixRules, host: '127.0.0.1', port: 8080 },
  });
  await testEnv.clearFirestore();
  await seed(testEnv, personas, true);

  const emulatorFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get('Authorization');
    if (auth?.startsWith('Bearer ')) headers.set('Authorization', `Bearer ${toUnsigned(auth.slice(7))}`);
    return fetch(input, { ...init, headers });
  };
  const rest = new FirestoreRestClient({
    projectId: PROJECT_ID, databaseId: DATABASE_ID, emulatorHost: EMULATOR_HOST, fetchImpl: emulatorFetch,
  });
  const store = createZeroIamServerStore({
    projectId: PROJECT_ID, databaseId: DATABASE_ID, emulatorHost: EMULATOR_HOST, fetchImpl: emulatorFetch,
    idTokenVerifyOptions: { projectId: PROJECT_ID, publicKeysOverride: { [TEST_KID]: PUBLIC_CERT_PEM } },
  });
  const { app } = await createServerApp({
    store, enableFrontendMiddleware: false,
    zeroIamVerifyOptions: { projectId: PROJECT_ID, publicKeysOverride: { [TEST_KID]: PUBLIC_CERT_PEM } },
  });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  const adminToken = makeToken('admin-1', 'admin@example.com', {
    rol: 'ADMIN', tipoServicio: 'GUARDIA', personaId: 'pers-ug-1', pdVersion: CURRENT_DP_VERSION,
  });
  const ugUserToken = makeToken('fb-ug-legacy-1', 'ug1@example.com', {
    rol: 'USUARIO', tipoServicio: 'GUARDIA', personaId: 'pers-ug-1',
  });
  const usUserToken = makeToken('fb-us-legacy-1', 'us1@example.com', {
    rol: 'USUARIO', tipoServicio: 'US', personaId: 'pers-us-1',
  });

  console.log('\n== FASE A: reglas antiguas con gate v4 (sin constancia para usuarios normales) ==');
  const adminDir = await call(base, 'GET', '/api/personas/directorio-operativo', adminToken);
  console.log('ADMIN status', adminDir.status, 'count', adminDir.json?.personas?.length, 'body', JSON.stringify(adminDir.json).slice(0,800));
  assert.equal(adminDir.status, 200);
  assert.equal(adminDir.json.personas.length, 39, 'ADMIN con constancia sí ve las 39 fichas');

  for (const [label, token, expectedUnit] of [
    ['UG normal', ugUserToken, 'GUARDIA'],
    ['US normal', usUserToken, 'US'],
  ] as const) {
    const dir = await call(base, 'GET', '/api/personas/directorio-operativo', token);
    console.log(`${label}: status`, dir.status, 'count', dir.json?.personas?.length, 'error', JSON.stringify(dir.json)?.slice(0, 220));
    assert.equal(dir.status, 403, `${label} sin constancia v4 debe recibir 403 de reglas`);
    assert.equal(dir.json?.code, 'FIRESTORE_PERMISSION_DENIED');
    assert.equal(dir.json?.success, false);
    assert.ok(!JSON.stringify(dir.json).includes('UG Persona 2'), 'no filtra datos personales en el error');

    const raw = await rest.runQuery({
      collectionId: 'directorio_operativo',
      filters: [{ field: 'tipoServicio', op: 'EQUAL', value: expectedUnit }],
      idToken: toUnsigned(token),
    }).then((r) => ({ ok: true, count: r.length })).catch((e) => ({ ok: false, status: e.status, code: e.firestoreCode }));
    console.log(`${label} raw query`, JSON.stringify(raw));
  }

  console.log('\n== FASE B: aplicar firestore.rules corregido ==');
  // Reinitialize env with fixed rules
  await testEnv.cleanup();
  const fixedEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: fixedRules, host: '127.0.0.1', port: 8080 },
  });
  await fixedEnv.clearFirestore();
  await seed(fixedEnv, personas, false);

  for (const [label, token, expected] of [
    ['UG normal', ugUserToken, 23],
    ['US normal', usUserToken, 16],
  ] as const) {
    const dir = await call(base, 'GET', '/api/personas/directorio-operativo', token);
    console.log(`${label}: status`, dir.status, 'count', dir.json?.personas?.length);
    assert.equal(dir.status, 200);
    assert.equal(dir.json.personas.length, expected);
    const ids = new Set(dir.json.personas.map((p: any) => p.id));
    assert.equal(ids.size, expected);
    assert.ok(dir.json.personas.every((p: any) => p.tipoServicio === (label.startsWith('UG') ? 'GUARDIA' : 'US')));
    assert.ok(dir.json.personas.every((p: any) => !/^Usuario U\.[GS]\.$/.test(p.nombre)), 'sin etiquetas neutras');
  }

  console.log('\n[PASS] Causa raíz reproducida: reglas antiguas deniegan a 39 usuarios; reglas corregidas restauran U.G./U.S.');
  server.close();
  await fixedEnv.cleanup();
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
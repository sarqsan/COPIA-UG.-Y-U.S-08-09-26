/**
 * REGRESIÓN — Reparación de proyecciones neutras en /directorio_operativo.
 *
 * Reproduce el mecanismo por el que un usuario ordinario recibe HTTP 200 con
 * compañeros como «Usuario U.G.»/«Usuario U.S.» aunque las fichas origen sí
 * tengan datos identificativos. La sincronización ADMIN debe:
 *   1) detectar proyecciones neutras heredadas,
 *   2) repararlas desde /personas (alias o nombre enmascarado), y
 *   3) marcar el estado de identidad verificado para que el cliente distinga
 *      neutros legítimos de proyecciones degradadas.
 *
 * Además verifica que una ficha origen que pierda su nombre NO degrada una
 * identidad previamente verificada del directorio.
 *
 * Requiere emulador Firestore local (hidane o Firebase):
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx tsx tests/neutralProjectionRecovery.emulator.test.ts
 */
import assert from 'node:assert/strict';
import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { createServerApp } from '../server';
import { FirestoreRestClient } from '../server/firestoreRestClient';
import { createZeroIamServerStore } from '../server/zeroIamServerStore';

const PROJECT_ID = `demo-neutral-${Date.now()}`;
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_CERT_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const TEST_KID = 'neutral-kid';
const b64url = (x: Buffer | string) => Buffer.from(x).toString('base64url');

function token(uid: string, claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }));
  const p = b64url(
    JSON.stringify({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      auth_time: now - 10,
      user_id: uid,
      sub: uid,
      iat: now - 5,
      exp: now + 3600,
      email: `${uid}@x.test`,
      email_verified: true,
      firebase: { identities: { email: [`${uid}@x.test`] }, sign_in_provider: 'custom' },
      ...claims,
    })
  );
  const si = `${h}.${p}`;
  return `${si}.${b64url(cryptoSign('RSA-SHA256', Buffer.from(si), privateKey))}`;
}
const unsigned = (t: string) => {
  const [h, p] = t.split('.');
  return `${h}.${p}.unsigned`;
};
async function call(base: string, method: string, route: string, tok?: string) {
  const r = await fetch(base + route, {
    method,
    headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), 'Content-Type': 'application/json' },
  });
  const txt = await r.text();
  let j: any;
  try {
    j = JSON.parse(txt);
  } catch {
    j = txt;
  }
  return { status: r.status, json: j };
}

const personas = [
  { id: 'pers-ug-1', nombre: 'GARCIA', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', telefono: '', activo: true, fechaCreacion: '', fechaActualizacion: '' },
  { id: 'pers-ug-2', nombre: 'PEREZ', alias: 'Fenix', empleo: 'ROL 2', grupo: 'U.G.', tipoServicio: 'GUARDIA', telefono: '', activo: true, fechaCreacion: '', fechaActualizacion: '' },
  { id: 'pers-ug-3', nombre: 'LOPEZ', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', telefono: '', activo: true, fechaCreacion: '', fechaActualizacion: '' },
  { id: 'pers-us-1', nombre: 'RUIZ', empleo: 'ROL 1', grupo: 'US_SEGURIDAD', tipoServicio: 'US', telefono: '', activo: true, fechaCreacion: '', fechaActualizacion: '' },
];

async function main() {
  const env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: "rules_version = '2'; service cloud.firestore { match /databases/{database}/documents { match /{document=**} { allow read, write: if true; } } }",
      host: '127.0.0.1',
      port: 8080,
    },
  });
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx: any) => {
    const db = ctx.firestore();
    await db.doc('cuentas/admin-1').set({ uid: 'admin-1', rol: 'ADMIN', tipoServicio: 'GUARDIA', activo: true, personaId: 'pers-ug-1' });
    await db.doc('cuentas/ug-2').set({ uid: 'ug-2', rol: 'USUARIO', tipoServicio: 'GUARDIA', activo: true, personaId: 'pers-ug-2' });
    for (const p of personas) {
      await db.doc(`personas/${p.id}`).set(p);
      // Proyección heredada neutra: existe, pero no acredita identidad.
      await db.doc(`directorio_operativo/${p.id}`).set({
        id: p.id,
        nombre: p.tipoServicio === 'US' ? 'Usuario U.S.' : 'Usuario U.G.',
        aliasVisible: p.tipoServicio === 'US' ? 'Usuario U.S.' : 'Usuario U.G.',
        empleo: p.empleo,
        grupo: p.grupo,
        tipoServicio: p.tipoServicio,
        activo: true,
      });
    }
  });

  const emuFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const a = headers.get('Authorization');
    if (a?.startsWith('Bearer ')) headers.set('Authorization', `Bearer ${unsigned(a.slice(7))}`);
    return fetch(input, { ...init, headers });
  };
  const rest = new FirestoreRestClient({
    projectId: PROJECT_ID,
    databaseId: '(default)',
    emulatorHost: EMULATOR_HOST,
    fetchImpl: emuFetch,
  });
  const store = createZeroIamServerStore({
    projectId: PROJECT_ID,
    databaseId: '(default)',
    emulatorHost: EMULATOR_HOST,
    fetchImpl: emuFetch,
    idTokenVerifyOptions: { projectId: PROJECT_ID, publicKeysOverride: { [TEST_KID]: PUBLIC_CERT_PEM } },
  });
  const { app } = await createServerApp({
    store,
    enableFrontendMiddleware: false,
    zeroIamVerifyOptions: { projectId: PROJECT_ID, publicKeysOverride: { [TEST_KID]: PUBLIC_CERT_PEM } },
  });
  const srv = await new Promise<http.Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const admin = token('admin-1', { rol: 'ADMIN', tipoServicio: 'GUARDIA', personaId: 'pers-ug-1' });
  const ug = token('ug-2', { rol: 'USUARIO', tipoServicio: 'GUARDIA', personaId: 'pers-ug-2' });
  const adminUnsigned = unsigned(admin);

  // 1) Antes: directorio legible pero degradado.
  const before = await call(base, 'GET', '/api/personas/directorio-operativo', ug);
  assert.equal(before.status, 200);
  assert.deepEqual(
    before.json.personas.map((p: any) => p.nombre),
    ['Usuario U.G.', 'Fenix', 'Usuario U.G.']
  );
  assert.equal(before.json.directorioDegradadoCount, 2);
  assert.equal(before.json.code, 'DIRECTORIO_DEGRADADO');

  // 2) Sincronización ADMIN repara las proyecciones.
  const sync = await call(base, 'POST', '/api/admin/indices/sincronizar', admin);
  assert.equal(sync.status, 200);
  assert.equal(sync.json.success, true);
  assert.equal(sync.json.directorioCount, 4);
  assert.equal(sync.json.directorioActualizadosCount, 4);
  assert.equal(sync.json.directorioDegradadoCount, 0);

  const after = await call(base, 'GET', '/api/personas/directorio-operativo', ug);
  assert.equal(after.status, 200);
  assert.deepEqual(
    after.json.personas.map((p: any) => p.nombre),
    ['GAR***', 'Fenix', 'LOP**']
  );
  assert.equal(after.json.directorioDegradadoCount, 0);
  assert.equal(after.json.code, undefined);

  // 3) Persistencia real: estado de identidad verificado y sin PII.
  const raw = await rest.getDocument('directorio_operativo/pers-ug-1', adminUnsigned);
  assert.equal(raw.exists, true);
  assert.equal(raw.data.nombre, 'GAR***');
  assert.equal(raw.data.aliasVisible, 'GAR***');
  assert.equal(raw.data.identidadEstado, 'ok');
  assert.equal(raw.data.telefono, undefined);
  assert.equal(raw.data.email, undefined);

  // 4) Idempotencia: una segunda sincronización no reescribe.
  const sync2 = await call(base, 'POST', '/api/admin/indices/sincronizar', admin);
  assert.equal(sync2.status, 200);
  assert.equal(sync2.json.directorioActualizadosCount, 0);

  // 5) La ficha origen pierde el nombre: no se degrada la identidad verificada.
  await env.withSecurityRulesDisabled(async (ctx: any) => {
    await ctx.firestore().doc('personas/pers-ug-1').set(
      { nombre: '', alias: null, fechaActualizacion: new Date().toISOString() },
      { merge: true }
    );
  });
  const sync3 = await call(base, 'POST', '/api/admin/indices/sincronizar', admin);
  assert.equal(sync3.status, 200);
  assert.equal(sync3.json.directorioDegradadoCount, 0);
  const afterLoss = await call(base, 'GET', '/api/personas/directorio-operativo', ug);
  const preserved = afterLoss.json.personas.find((p: any) => p.id === 'pers-ug-1');
  assert.equal(preserved.nombre, 'GAR***', 'no debe volver a Usuario U.G.');
  assert.equal(preserved.identidadEstado, 'ok');

  // 6) Una ficha sin datos desde el origen produce neutro legítimo verificado.
  await env.withSecurityRulesDisabled(async (ctx: any) => {
    await ctx.firestore().doc('personas/pers-ug-1').set(
      { nombre: '', alias: null, identidadEstado: null },
      { merge: true }
    );
    await ctx.firestore().doc('directorio_operativo/pers-ug-1').delete();
  });
  const sync4 = await call(base, 'POST', '/api/admin/indices/sincronizar', admin);
  assert.equal(sync4.status, 200);
  const legit = await call(base, 'GET', '/api/personas/directorio-operativo', ug);
  const legitPersona = legit.json.personas.find((p: any) => p.id === 'pers-ug-1');
  assert.equal(legitPersona.nombre, 'Usuario U.G.');
  assert.equal(legitPersona.identidadEstado, 'sin_datos');
  assert.equal(legit.json.directorioDegradadoCount, 0);

  srv.close();
  await env.cleanup();
  console.log('[PASS] Proyecciones neutras detectadas, reparadas y protegidas sin degradar identidades verificadas.');
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
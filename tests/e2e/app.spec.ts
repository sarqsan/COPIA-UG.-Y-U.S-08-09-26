/**
 * E2E sintético contra el Emulador Oficial de Firestore (+ servidor de pruebas local).
 *
 * SIEMPRE sobre emulador/stubs locales: ninguna petición sale de 127.0.0.1.
 * Todos los datos son sintéticos y desechables (prefijos «ZZ E2E» / «e2e-*»).
 *
 * IMPORTANTE: estas pruebas NO acreditan el estado de producción (ni datos, ni reglas
 * publicadas, ni cuentas reales). Acreditan que el build definitivo, conectado a un
 * emulador con las reglas del repositorio, se comporta como se indica.
 */
import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import ExcelJS from 'exceljs';

const artifactDir = process.env.E2E_ARTIFACT_DIR;
if (!artifactDir || !fs.existsSync(path.join(artifactDir, 'manifest.json'))) {
  throw new Error('[e2e] Falta E2E_ARTIFACT_DIR/manifest.json. Ejecuta vía npm run test:e2e.');
}
const manifest: any = JSON.parse(fs.readFileSync(path.join(artifactDir, 'manifest.json'), 'utf8'));
const TOKENS: Record<string, any> = manifest.tokens;
const PROJECT_ID = manifest.projectId;
const MAINTENANCE_E2E = process.env.E2E_MAINTENANCE === 'true';
const ZERO_IAM_E2E = process.env.E2E_ZERO_IAM === 'true';
const EMULATOR_REST = `http://127.0.0.1:8080/v1/projects/${PROJECT_ID}/databases/${manifest.database}/documents`;

const FAKE_MOCK_NAMES = ['Administrador 1', 'Administrador 2', 'admin1', 'admin2'];

test.beforeEach(async ({ page }) => {
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      console.error('[browser-console]', msg.type(), String(msg.text()).slice(0, 500));
    }
  });
  page.on('pageerror', (err) => console.error('[pageerror]', String(err?.message || err).slice(0, 500)));
  page.on('requestfailed', (req) =>
    console.error('[requestfailed]', req.url(), String(req.failure()?.errorText || ''))
  );
  page.on('response', async (res) => {
    const url = res.url();
    const status = res.status();
    const isFirestore = url.includes('127.0.0.1:8080') || url.includes('google.firestore');
    if (status >= 400) {
      let body = '';
      try { body = (await res.text()).slice(0, 300); } catch { body = '(sin body)'; }
      console.error('[http]', status, res.request().method(), url.slice(0, 160), '::', body);
    } else if (isFirestore) {
      console.error('[http]', status, res.request().method(), url.slice(0, 160));
    }
  });
});

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== 'passed' && testInfo.status !== 'skipped') {
    try {
      const html = await page.content();
      const bodyText = await page.locator('body').innerText().catch(() => '(sin texto)');
      const dir = path.join('test-results');
      fs.mkdirSync(dir, { recursive: true });
      const base = `dump-${testInfo.testId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      fs.writeFileSync(path.join(dir, `${base}.html`), html);
      fs.writeFileSync(path.join(dir, `${base}.txt`), bodyText);
      console.error(`[e2e] volcado HTML en ${base}.html (${html.length} bytes). URL: ${page.url()}`);
      console.error('[e2e] TEXTO VISIBLE DE LA PAGINA (hasta 1500 chars):\n' + String(bodyText).slice(0, 1500));
    } catch (err: any) {
      console.error('[e2e] no se pudo capturar el volcado:', err?.message || err);
    }
  }
});

/**
 * Redirección del proveedor de identidad (stub local): ninguna llamada llega a Google.
 * El catch-all se registra PRIMERO (las rutas específicas, registradas después, ganan).
 */
const STUB_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '3600',
};

async function stubIdentityProvider(page) {
  await page.route('**/*.googleapis.com/**', (route) => route.abort());
  await page.route('**/www.google.com/**', (route) => route.abort());

  await page.route('**/v1/accounts:signInWithPassword**', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: STUB_CORS_HEADERS, body: '' });
    }
    const body = route.request().postDataJSON() || {};
    const acc = Object.values(TOKENS).find((a) => a.email === String(body.email || '').trim().toLowerCase());
    if (acc && body.password === acc.password) {
      return route.fulfill({
        status: 200,
        headers: STUB_CORS_HEADERS,
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'identitytoolkit#VerifyPasswordResponse',
          localId: acc.uid,
          email: acc.email,
          displayName: acc.nombre,
          idToken: acc.idToken,
          refreshToken: acc.refreshToken,
          expiresIn: '28800',
          registered: true,
        }),
      });
    }
    return route.fulfill({
      status: 400,
      headers: STUB_CORS_HEADERS,
      contentType: 'application/json',
      body: JSON.stringify({
        error: {
          code: 400,
          message: 'INVALID_LOGIN_CREDENTIALS',
          errors: [{ reason: 'INVALID_PASSWORD', domain: 'global', message: 'INVALID_LOGIN_CREDENTIALS' }],
        },
      }),
    });
  });

  await page.route('**/v1/accounts:lookup**', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: STUB_CORS_HEADERS, body: '' });
    }
    // El SDK de Auth siempre llama a accounts:lookup tras signInWithPassword
    // (_reloadWithoutSaving); sin respuesta sintética, el login se aborta con
    // auth/network-request-failed aunque la contraseña sea correcta.
    const body = route.request().postDataJSON() || {};
    const acc = Object.values(TOKENS).find((a) => a.idToken === body.idToken);
    if (!acc) {
      return route.fulfill({
        status: 400,
        headers: STUB_CORS_HEADERS,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 400, message: 'INVALID_ID_TOKEN', errors: [{ reason: 'auth/invalid-id-token', domain: 'global', message: 'INVALID_ID_TOKEN' }] },
        }),
      });
    }
    const nowMs = String(Date.now());
    return route.fulfill({
      status: 200,
      headers: STUB_CORS_HEADERS,
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'identitytoolkit#GetAccountInfoResponse',
        users: [
          {
            localId: acc.uid,
            email: acc.email,
            emailVerified: true,
            displayName: acc.nombre,
            providerUserInfo: [
              { providerId: 'password', federatedId: acc.email, rawId: acc.email, email: acc.email, displayName: acc.nombre },
            ],
            passwordHash: 'e2e-synthetic-password-hash',
            passwordUpdatedAt: Number(nowMs),
            createdAt: nowMs,
            lastLoginAt: nowMs,
            lastRefreshAt: new Date().toISOString(),
            validSince: '1700000000',
            disabled: false,
          },
        ],
      }),
    });
  });

  await page.route('**/v1/token**', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: STUB_CORS_HEADERS, body: '' });
    }
    const raw = route.request().postData() || '';
    const params = new URLSearchParams(raw);
    const rt = params.get('refresh_token');
    const acc = Object.values(TOKENS).find((a) => a.refreshToken === rt);
    if (acc && params.get('grant_type') === 'refresh_token') {
      return route.fulfill({
        status: 200,
        headers: STUB_CORS_HEADERS,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: acc.idToken,
          expires_in: '28800',
          token_type: 'Bearer',
          refresh_token: rt,
          id_token: acc.idToken,
          user_id: acc.uid,
          project_id: PROJECT_ID,
        }),
      });
    }
    return route.fulfill({ status: 400, headers: STUB_CORS_HEADERS, contentType: 'application/json', body: '{"error":"invalid_grant"}' });
  });
}

async function login(page, username, password) {
  await stubIdentityProvider(page);
  await page.goto('/');
  if (MAINTENANCE_E2E) {
    await page.getByRole('button', { name: /Acceso reservado a administración/i }).click();
  }
  await page.getByPlaceholder('Introduce tu usuario').fill(username);
  await page.getByPlaceholder('Introduce tu contraseña').fill(password);
  await page.getByRole('button', { name: /Iniciar Sesión/i }).click();
}

async function expectMockNamesAbsent(page) {
  for (const fake of FAKE_MOCK_NAMES) {
    await expect(page.getByText(fake, { exact: false })).toHaveCount(0);
  }
}

// Datos temporales exclusivamente para el recorrido interactivo de cambios.
async function withSyntheticChangeSchedule(unit: 'GUARDIA' | 'US', action: (db: import('firebase-admin/firestore').Firestore) => Promise<void>) {
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
    throw new Error('La prueba de cambios requiere el emulador local.');
  }
  const { initializeApp, deleteApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const app = initializeApp({ projectId: PROJECT_ID }, `e2e-changes-${unit}`);
  const db = getFirestore(app);
  const cuadranteId = `e2e-change-${unit.toLowerCase()}`;
  const candidateId = `e2e-change-candidate-${unit.toLowerCase()}`;
  const candidateName = unit === 'US' ? 'Leonor Sintetica Privada' : 'Mariana Sintetica Privada';
  const alias = unit === 'US' ? 'LinceUSX' : 'FaroUnoX';
  const ownId = unit === 'US' ? 'e2e-p-us1' : 'e2e-p-gu1';
  const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const slot = { personaIdOriginal: ownId, personaIdReal: ownId, empleoRequerido: 'ROL 1', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO' };
  const cuadrante = db.collection('cuadrantes').doc(cuadranteId);
  const persona = db.collection('personas').doc(candidateId);
  const service = cuadrante.collection('servicios').doc('e2e-change-own');
  const batch = db.batch();
  batch.set(persona, { id: candidateId, nombre: candidateName, alias, empleo: 'ROL 1',
    grupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.', tipoServicio: unit, activo: true, cicloId: 'E2E-2026-A' });
  batch.set(cuadrante, { id: cuadranteId, cicloId: 'E2E-2026-A', nombre: 'ZZ E2E Cuadrante para cambios',
    tipoServicio: unit, grupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.', fechaInicio: day(0), fechaFin: day(45),
    totalDias: 46, totalPersonas: 2, totalRol1: 2, totalRol2: 0, estado: 'CONFIRMADO', metricasEquilibrio: {},
    fechaCreacion: new Date().toISOString(), creadoPorUid: 'e2e-uid-admin' });
  batch.set(service, { id: 'e2e-change-own', cuadranteId, fecha: day(10), diaSemana: 1, esFinDeSemana: false,
    ...(unit === 'US' ? { diurno: { titulares: [slot] }, nocturno: { titulares: [] }, imaginaria: null }
      : { titulares: { rol1: [slot], rol2: [] }, imaginarias: {} }),
    tieneModificacionesManuales: false, ultimaActualizacion: new Date().toISOString() });
  await batch.commit();
  try { await action(db); } finally {
    const clean = db.batch();
    for (const collection of ['solicitudes_cambio', 'notificaciones']) {
      const docs = await db.collection(collection).where('cuadranteId', '==', cuadranteId).get();
      docs.forEach((item) => clean.delete(item.ref));
    }
    clean.delete(service); clean.delete(cuadrante); clean.delete(persona);
    await clean.commit();
    await deleteApp(app);
  }
}

test.describe('E2E gratuito Zero-IAM — Firestore REST bajo reglas', () => {
  test.skip(!ZERO_IAM_E2E || MAINTENANCE_E2E, 'Solo el servidor Zero-IAM con reglas normales.');
  for (const [unit, loginName] of [['GUARDIA', 'e2euguno'], ['US', 'e2euspe1']] as const) {
    test(`portal ${unit}: acceso real sin credenciales Admin`, async ({ page }) => {
      await withSyntheticChangeSchedule(unit, async db => {
        const service = db.collection('cuadrantes').doc(`e2e-change-${unit.toLowerCase()}`).collection('servicios').doc('e2e-change-own');
        const day = (await service.get()).data()!.fecha;
        await login(page, loginName, TOKENS[loginName].password);
        await expect(page.locator('h4').filter({ hasText: day })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: /Solicitar Permuta/ }).first()).toBeVisible();
      });
    });
  }
  for (const [unit, one, two, ownId, otherId, outsider] of [
    ['GUARDIA', 'e2euguno', 'e2eugdos', 'e2e-p-gu1', 'e2e-p-gu2', 'e2euspe1'],
    ['US', 'e2euspe1', 'e2euspe2', 'e2e-p-us1', 'e2e-p-us2', 'e2euguno'],
  ] as const) {
  test(`dos participantes ${unit} revisan y confirman términos sin IAM`, async ({ page, request }) => {
    await withSyntheticChangeSchedule(unit, async db => {
      const id = `e2e-zero-acuerdo-${unit.toLowerCase()}`;
      const ref = db.collection('solicitudes_cambio').doc(id);
      await ref.set({ id, estado: 'PENDIENTE_ADMIN', tipoServicio: unit, modalidad: 'CAMBIO_INDIVIDUAL',
        cuadranteId: `e2e-change-${unit.toLowerCase()}`, servicioId: 'e2e-change-own', fechaServicio: '2099-01-05',
        slotTipo: unit === 'US' ? 'diurno_1' : 'rol1_1', tipoCambio: 'SERVICIO', solicitantePersonaId: ownId, destinatarioPersonaId: otherId,
        solicitanteNombre: 'ZZ E2E Uno', destinatarioNombre: 'ZZ E2E Dos', solicitanteGrupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.', destinatarioGrupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.',
        fechaSolicitud: new Date().toISOString(), fechaExpiracion: new Date(Date.now() + 48 * 3600000).toISOString() });
      const headers = (name: string) => ({ Authorization: `Bearer ${TOKENS[name].idToken}` });
      try {
        const url = `/api/cambios/${id}/acuerdo`;
        expect((await request.get(url, { headers: headers(outsider) })).status()).not.toBe(200);
        const first = await request.get(url, { headers: headers(one) });
        expect(first.status(), await first.text()).toBe(200);
        const firstData = await first.json();
        expect(firstData.confirmado).toBe(false);
        await login(page, one, TOKENS[one].password);
        await page.getByRole('button', { name: /^Permutas/ }).click();
        await page.getByRole('button', { name: 'Revisar y confirmar términos' }).click();
        const dialog = page.getByRole('dialog', { name: 'Revisar y confirmar los términos' });
        await expect(dialog.getByRole('button', { name: 'Confirmar estos términos' })).toBeDisabled();
        await dialog.getByRole('checkbox').check();
        await dialog.getByRole('button', { name: 'Confirmar estos términos' }).click();
        await expect(dialog.getByText(/Tu confirmación para estos términos está registrada/)).toBeVisible();
        const second = await request.get(url, { headers: headers(two) });
        expect(second.status(), await second.text()).toBe(200);
        const data = await second.json();
        const confirmations = await Promise.all([0, 1].map(() => request.post(`${url}/confirmar`, { headers: headers(two), data: { confirmacionExplicita: true, huellaMostrada: data.huellaAcuerdo } })));
        for (const response of confirmations) expect(response.status(), await response.text()).toBe(200);
        expect((await ref.collection('aceptaciones_acuerdo').get()).size).toBe(2);
        expect((await ref.collection('historial_aceptaciones_acuerdo').get()).size).toBe(2);
        const receiptPath = `${EMULATOR_REST}/solicitudes_cambio/${id}/aceptaciones_acuerdo/destinatario`;
        expect((await request.get(receiptPath, { headers: headers(one) })).status()).toBe(403);
        expect((await request.delete(receiptPath, { headers: headers(two) })).status()).toBe(403);
        const history = await ref.collection('historial_aceptaciones_acuerdo').get();
        const historyPath = `${EMULATOR_REST}/solicitudes_cambio/${id}/historial_aceptaciones_acuerdo/${history.docs[0].id}`;
        expect((await request.delete(historyPath, { headers: headers(one) })).status()).toBe(403);
        await ref.update({ motivo: 'Términos cambiados' });
        const stale = await request.post(`${url}/confirmar`, { headers: headers(two), data: { confirmacionExplicita: true, huellaMostrada: data.huellaAcuerdo } });
        expect(stale.status()).toBe(409);
        for (const who of [one, two]) {
          const fresh = await request.get(url, { headers: headers(who) });
          expect(fresh.status()).toBe(200);
          const current = await fresh.json();
          expect(current.confirmado).toBe(false);
          expect((await request.post(`${url}/confirmar`, { headers: headers(who), data: { confirmacionExplicita: true, huellaMostrada: current.huellaAcuerdo } })).status()).toBe(200);
        }
        expect((await ref.collection('historial_aceptaciones_acuerdo').get()).size).toBe(4);
        expect((await ref.get()).data()?.estado).toBe('PENDIENTE_ADMIN');
      } finally {
        for (const col of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) {
          const docs = await ref.collection(col).get(); await Promise.all(docs.docs.map(d => d.ref.delete()));
        }
        await ref.delete();
      }
    });
  });
  }
  test('acuerdo con cuenta histórica vinculada sin credenciales Admin', async ({ request }) => {
    await withSyntheticChangeSchedule('GUARDIA', async db => {
      const direct = db.collection('cuentas').doc('e2e-uid-gu1');
      const legacy = db.collection('cuentas').doc('e2e-zero-legacy');
      const link = db.collection('auth_links').doc('e2e-uid-gu1');
      const original = (await direct.get()).data()!;
      const ref = db.collection('solicitudes_cambio').doc('e2e-zero-legacy-sol');
      const headers = { Authorization: `Bearer ${TOKENS.e2euguno.idToken}` };
      const url = `/api/cambios/${ref.id}/acuerdo`;
      try {
        const seed = db.batch(); seed.delete(direct); seed.set(legacy, { ...original, id: legacy.id, uid: legacy.id });
        seed.set(link, { firebaseUid: direct.id, cuentaUid: legacy.id, activo: true });
        seed.set(ref, { id: ref.id, estado: 'PENDIENTE_ADMIN', tipoServicio: 'GUARDIA', cuadranteId: 'e2e-change-guardia',
          servicioId: 'e2e-change-own', fechaServicio: '2099-01-05', slotTipo: 'rol1_1', solicitantePersonaId: 'e2e-p-gu1',
          destinatarioPersonaId: 'e2e-p-gu2', fechaExpiracion: new Date(Date.now() + 48 * 3600000).toISOString() });
        await seed.commit();
        const terms = await request.get(url, { headers });
        expect(terms.status(), await terms.text()).toBe(200);
        const payload = { confirmacionExplicita: true, huellaMostrada: (await terms.json()).huellaAcuerdo };
        const { FirestoreRestClient } = await import('../../server/firestoreRestClient');
        const { acuerdoCambioZeroIam } = await import('../../server/zeroIamAcuerdoCambio');
        const { runWithZeroIamAuthContext } = await import('../../server/firebaseRequestContext');
        let intercepted = false;
        const raceClient = new FirestoreRestClient({ projectId: PROJECT_ID, databaseId: manifest.database, emulatorHost: '127.0.0.1:8080',
          fetchImpl: async (input, init) => {
            if (!intercepted && String(input).includes(':commit')) { intercepted = true; await link.update({ activo: false }); }
            return fetch(input, init);
          } });
        await expect(runWithZeroIamAuthContext({ firebaseUid: direct.id, cuentaUid: legacy.id, firebaseIdToken: TOKENS.e2euguno.idToken },
          () => acuerdoCambioZeroIam(raceClient, { solicitudId: ref.id, cuentaUid: legacy.id, firebaseUid: direct.id }, payload.huellaMostrada))).rejects.toThrow();
        expect(intercepted).toBe(true);
        expect((await ref.collection('aceptaciones_acuerdo').get()).empty).toBe(true);
        await link.update({ activo: true });
        const first = await request.post(`${url}/confirmar`, { headers, data: payload });
        expect(first.status(), await first.text()).toBe(200);
        const second = await request.post(`${url}/confirmar`, { headers, data: payload });
        expect(second.status(), await second.text()).toBe(200);
        expect((await ref.collection('historial_aceptaciones_acuerdo').get()).size).toBe(1);
        expect((await ref.collection('aceptaciones_acuerdo').doc('solicitante').get()).data()?.cuentaUid).toBe(legacy.id);
      } finally {
        await direct.set(original); await link.delete(); await legacy.delete();
        for (const col of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) {
          const docs = await ref.collection(col).get(); await Promise.all(docs.docs.map(d => d.ref.delete()));
        }
        await ref.delete();
      }
    });
  });
  test('acuerdos: carreras, suplantación y constancias falsas fallan cerradas', async ({ request }) => {
    const { FirestoreRestClient } = await import('../../server/firestoreRestClient');
    const { acuerdoCambioZeroIam } = await import('../../server/zeroIamAcuerdoCambio');
    const { runWithZeroIamAuthContext } = await import('../../server/firebaseRequestContext');
    await withSyntheticChangeSchedule('GUARDIA', async db => {
      const ref = db.collection('solicitudes_cambio').doc('e2e-zero-races');
      const uid = 'e2e-uid-gu1';
      const personId = 'e2e-p-gu1';
      const base = { id: ref.id, estado: 'PENDIENTE_ADMIN', tipoServicio: 'GUARDIA', modalidad: 'CAMBIO_INDIVIDUAL',
        cuadranteId: 'e2e-change-guardia', servicioId: 'e2e-change-own', fechaServicio: '2099-01-05', slotTipo: 'rol1_1',
        solicitantePersonaId: personId, destinatarioPersonaId: 'e2e-p-gu2', fechaExpiracion: new Date(Date.now() + 48 * 3600000).toISOString() };
      const accountRef = db.collection('cuentas').doc(uid);
      const personRef = db.collection('personas').doc(personId);
      const originalAccount = (await accountRef.get()).data()!;
      const originalPerson = (await personRef.get()).data()!;
      const auth = { firebaseIdToken: TOKENS.e2euguno.idToken, firebaseUid: uid, cuentaUid: uid };
      const plain = new FirestoreRestClient({ projectId: PROJECT_ID, databaseId: manifest.database, emulatorHost: '127.0.0.1:8080' });
      try {
        for (const target of ['solicitud', 'cuenta', 'persona', 'restauracion'] as const) {
          await ref.set(base);
          const terms = await runWithZeroIamAuthContext(auth, () => acuerdoCambioZeroIam(plain, { solicitudId: ref.id, cuentaUid: uid, firebaseUid: uid }));
          let intercepted = false;
          const client = new FirestoreRestClient({ projectId: PROJECT_ID, databaseId: manifest.database, emulatorHost: '127.0.0.1:8080',
            fetchImpl: async (input, init) => {
              if (!intercepted && String(input).includes(':commit')) {
                intercepted = true;
                if (target === 'solicitud') await ref.update({ motivo: 'Cambio concurrente' });
                if (target === 'cuenta') await accountRef.update({ activo: false });
                if (target === 'persona') await personRef.update({ activo: false });
                if (target === 'restauracion') await db.collection('operaciones_criticas').doc('restauracion').set({ estado: 'EJECUTANDO' });
              }
              return fetch(input, init);
            } });
          await expect(runWithZeroIamAuthContext(auth, () => acuerdoCambioZeroIam(client, { solicitudId: ref.id, cuentaUid: uid, firebaseUid: uid }, terms.huellaAcuerdo))).rejects.toThrow();
          expect(intercepted).toBe(true);
          expect((await ref.collection('aceptaciones_acuerdo').get()).empty).toBe(true);
          expect((await ref.collection('historial_aceptaciones_acuerdo').get()).empty).toBe(true);
          await accountRef.set(originalAccount); await personRef.set(originalPerson);
          await db.collection('operaciones_criticas').doc('restauracion').delete();
        }
        await ref.set(base);
        const fake = { version: 1, solicitudId: ref.id, personaId: 'e2e-p-gu2', cuentaUid: 'e2e-uid-gu2', parte: 'DESTINATARIO',
          huellaAcuerdo: 'a'.repeat(64), aceptadoEn: new Date().toISOString(), sello: 'a'.repeat(64) };
        const { encodeFirestoreFields } = await import('../../server/firestoreRestClient');
        const denied = await request.patch(`${EMULATOR_REST}/solicitudes_cambio/${ref.id}/aceptaciones_acuerdo/destinatario`, {
          headers: { Authorization: `Bearer ${TOKENS.e2euguno.idToken}` }, data: { fields: encodeFirestoreFields(fake) },
        });
        expect(denied.status()).toBe(403);
        // Un participante puede introducir un registro propio falso directamente,
        // pero el servidor jamás lo considera una aceptación válida sin el HMAC.
        const genuineTerms = await request.get(`/api/cambios/${ref.id}/acuerdo`, { headers: { Authorization: `Bearer ${TOKENS.e2euguno.idToken}` } });
        expect(genuineTerms.status()).toBe(200);
        const forged = { ...fake, personaId: personId, cuentaUid: uid, parte: 'SOLICITANTE', huellaAcuerdo: (await genuineTerms.json()).huellaAcuerdo };
        const ownWrite = await request.patch(`${EMULATOR_REST}/solicitudes_cambio/${ref.id}/aceptaciones_acuerdo/solicitante`, {
          headers: { Authorization: `Bearer ${TOKENS.e2euguno.idToken}` }, data: { fields: encodeFirestoreFields(forged) },
        });
        expect(ownWrite.status()).toBe(200);
        const result = await request.get(`/api/cambios/${ref.id}/acuerdo`, { headers: { Authorization: `Bearer ${TOKENS.e2euguno.idToken}` } });
        expect(result.status()).toBe(200);
        expect((await result.json()).confirmado).toBe(false);
      } finally {
        await accountRef.set(originalAccount); await personRef.set(originalPerson);
        await db.collection('operaciones_criticas').doc('restauracion').delete();
        for (const col of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) {
          const docs = await ref.collection(col).get(); await Promise.all(docs.docs.map(d => d.ref.delete()));
        }
        await ref.delete();
      }
    });
  });
  test('las reglas impiden aprobar directamente incluso con cuenta administradora', async ({ request }) => {
    await withSyntheticChangeSchedule('GUARDIA', async db => {
      const ref = db.collection('solicitudes_cambio').doc('e2e-free-no-bypass');
      await ref.set({ id: ref.id, estado: 'PENDIENTE_ADMIN', tipoServicio: 'GUARDIA',
        cuadranteId: 'e2e-change-guardia', servicioId: 'e2e-change-own',
        solicitantePersonaId: 'e2e-p-gu1', destinatarioPersonaId: 'e2e-p-gu2' });
      try {
        const result = await request.patch(`${EMULATOR_REST}/solicitudes_cambio/${ref.id}?updateMask.fieldPaths=estado`, {
          headers: { Authorization: `Bearer ${TOKENS.e2eadmin.idToken}` },
          data: { fields: { estado: { stringValue: 'APROBADA_ADMIN' } } },
        });
        expect(result.status()).toBe(403);
        expect((await ref.get()).data()?.estado).toBe('PENDIENTE_ADMIN');
      } finally { await ref.delete(); }
    });
  });
  test('las operaciones privilegiadas no soportadas rechazan sin escribir', async ({ request }) => {
    const admin = { Authorization: `Bearer ${TOKENS.e2eadmin.idToken}` };
    const noAuth = await request.get('/api/auth/me');
    expect(noAuth.status()).toBe(401);
    const approval = await request.post('/api/admin/cambios/e2e-inexistente/aprobar', { headers: admin, data: {} });
    expect(approval.status()).toBe(503);
    expect((await approval.json()).code).toBe('APROBACION_CAMBIO_NO_DISPONIBLE');
    const restore = await request.post('/api/admin/respaldos/restaurar', { headers: admin, data: { backupId: 'e2e-inexistente' } });
    expect(restore.status()).toBe(503);
    const result = await restore.json();
    expect(result.code).toBe('RESTAURACION_NO_DISPONIBLE');
    expect(result.datosModificados).toBe(false);
  });
});

test.describe('E2E sintético (emulador) — incidencia acceso U.G./U.S.', () => {
  test.skip(MAINTENANCE_E2E, 'Esta suite comprueba el modo normal.');
  test('el directorio Admin identifica compañeros desde las fichas aunque las proyecciones antiguas no tengan nombres', async ({ request }) => {
    for (const [login, unit, expectedId, unexpectedId, realName] of [
      ['e2euguno', 'GUARDIA', 'e2e-p-gu2', 'e2e-p-us2', 'ZZ E2E Guardia Dos'],
      ['e2euspe1', 'US', 'e2e-p-us2', 'e2e-p-gu2', 'ZZ E2E Uso Dos'],
    ]) {
      const response = await request.get('/api/personas/directorio-operativo', {
        headers: { Authorization: `Bearer ${TOKENS[login].idToken}` },
      });
      expect(response.status()).toBe(200);
      const body = await response.json();
      expect(body.directorioDegradadoCount).toBe(0);
      expect(body.personas.every((p) => p.tipoServicio === unit)).toBe(true);
      const companion = body.personas.find((p) => p.id === expectedId);
      expect(companion).toBeTruthy();
      expect(companion.nombre).toContain('*');
      expect(companion.nombre).not.toMatch(/^Usuario U\.[GS]\.$/i);
      expect(JSON.stringify(body)).not.toContain(realName);
      expect(body.personas.find((p) => p.id === unexpectedId)).toBeUndefined();
      expect(companion.telefono || '').toBe('');
    }
  });

  for (const [unit, loginName] of [['GUARDIA', 'e2euguno'], ['US', 'e2euspe1']] as const) {
    test(`portal completo ${unit}: aprobación remota y recuperación tras desconexión`, async ({ page, context }) => {
      test.setTimeout(120_000);
      const deniedUGReads: string[] = [];
      page.on('console', msg => {
        if (/Lectura de incidencias de Firestore diferida|Error al cargar patrullas desde Firestore/i.test(msg.text())) deniedUGReads.push(msg.text());
      });
      await withSyntheticChangeSchedule(unit, async db => {
        const cid = `e2e-change-${unit.toLowerCase()}`;
        const own = unit === 'US' ? 'e2e-p-us1' : 'e2e-p-gu1';
        const other = `e2e-change-candidate-${unit.toLowerCase()}`;
        const service = db.collection('cuadrantes').doc(cid).collection('servicios').doc('e2e-change-own');
        const original = (await service.get()).data()!;
        const fecha = original.fecha as string;
        const requestRef = db.collection('solicitudes_cambio').doc(`e2e-snapshot-${unit.toLowerCase()}`);
        const returnRef = db.collection('solicitudes_cambio').doc(`e2e-snapshot-return-${unit.toLowerCase()}`);
        await requestRef.set({ id: requestRef.id, estado: 'PENDIENTE_ADMIN', tipoServicio: unit,
          cuadranteId: cid, servicioId: service.id, fechaServicio: fecha,
          solicitantePersonaId: own, destinatarioPersonaId: other,
          solicitanteGrupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.',
          tipoCambio: 'SERVICIO', fechaSolicitud: new Date().toISOString(), motivo: 'Prueba sintética de conexión' });
        const fechaEnServicios = page.locator('h4').filter({ hasText: fecha });
        const btnServicios = page.getByRole('button', { name: /^Mis Servicios/ });
        try {
          await login(page, loginName, TOKENS[loginName].password);
          await expect(fechaEnServicios).toBeVisible({ timeout: 30_000 });
          await page.getByRole('button', { name: /^Permutas/ }).click();
          await expect(page.getByText('PENDIENTE_ADMIN', { exact: true })).toBeVisible({ timeout: 30_000 });
          await btnServicios.click();
          await expect(fechaEnServicios).toBeVisible();

          // Emula una aprobación ya confirmada en otra sesión: la transacción
          // del servidor se verifica por separado con el emulador oficial.
          // Aquí se observa el portal real sin recargar el navegador.
          await context.setOffline(true);
          const assigned = unit === 'US'
            ? { ...original, diurno: { ...original.diurno, titulares: [{ ...original.diurno.titulares[0], personaIdReal: other }] } }
            : { ...original, titulares: { ...original.titulares, rol1: [{ ...original.titulares.rol1[0], personaIdReal: other }] } };
          const batch = db.batch();
          batch.set(service, { ...assigned, tieneModificacionesManuales: true, ultimaActualizacion: new Date().toISOString() });
          batch.update(requestRef, { estado: 'APROBADA_ADMIN' });
          await batch.commit();
          await expect(fechaEnServicios).toBeVisible(); // la sesión desconectada aún no ha recibido el cambio
          await context.setOffline(false);
          await expect(fechaEnServicios).toHaveCount(0, { timeout: 45_000 });
          await page.getByRole('button', { name: /^Permutas/ }).click();
          await expect(page.getByText('APROBADA_ADMIN', { exact: true })).toBeVisible({ timeout: 30_000 });
          await btnServicios.click();
          await expect(fechaEnServicios).toHaveCount(0);

          // Una segunda aprobación, recibida con la conexión activa, devuelve
          // el servicio. Comprueba también que la recarga no solo elimina filas.
          await returnRef.set({ id: returnRef.id, estado: 'PENDIENTE_ADMIN', tipoServicio: unit,
            cuadranteId: cid, servicioId: service.id, fechaServicio: fecha,
            solicitantePersonaId: other, destinatarioPersonaId: own,
            solicitanteGrupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.',
            tipoCambio: 'SERVICIO', fechaSolicitud: new Date().toISOString() });
          await page.getByRole('button', { name: /^Permutas/ }).click();
          await expect(page.getByText('PENDIENTE_ADMIN', { exact: true })).toBeVisible({ timeout: 30_000 });
          await btnServicios.click();
          const returnBatch = db.batch();
          returnBatch.set(service, { ...original, tieneModificacionesManuales: true, ultimaActualizacion: new Date().toISOString() });
          returnBatch.update(returnRef, { estado: 'APROBADA_ADMIN' });
          await returnBatch.commit();
          await expect(fechaEnServicios).toBeVisible({ timeout: 30_000 });
          await page.reload();
          await expect(fechaEnServicios).toBeVisible({ timeout: 30_000 });
          if (unit === 'US') expect(deniedUGReads).toEqual([]);
        } finally {
          await context.setOffline(false);
          await requestRef.delete();
          await returnRef.delete();
        }
      });
    });
  }

  for (const [unit, userOne, userTwo, ownId, otherId] of [
    ['GUARDIA', 'e2euguno', 'e2eugdos', 'e2e-p-gu1', 'e2e-p-gu2'],
    ['US', 'e2euspe1', 'e2euspe2', 'e2e-p-us1', 'e2e-p-us2'],
  ] as const) {
    test(`portal ${unit}: aprobación transaccional real en otra sesión actualiza la pantalla`, async ({ page, request }) => {
      test.setTimeout(120_000);
      await withSyntheticChangeSchedule(unit, async db => {
        const cid = `e2e-change-${unit.toLowerCase()}`;
        const service = db.collection('cuadrantes').doc(cid).collection('servicios').doc('e2e-change-own');
        const own = (await service.get()).data()!;
        const other = db.collection('personas').doc(otherId);
        const previous = (await other.get()).data()!;
        const ref = db.collection('solicitudes_cambio').doc(`e2e-portal-aprobacion-real-${unit.toLowerCase()}`);
        const neighboring = [-1, 1].map(offset => {
          const date = new Date(`${own.fecha}T12:00:00Z`);
          date.setUTCDate(date.getUTCDate() + offset);
          return date.toISOString().slice(0, 10);
        });
        const adjacent = neighboring.map((fecha, i) => ({ fecha, ref: service.parent.doc(`e2e-adyacente-${i}`) }));
        const stamp = new Date(Date.now() - 60_000).toISOString();
        let documentId: string | undefined;
        try {
          const setup = db.batch();
          setup.update(other, { empleo: 'ROL 1' });
          setup.update(db.collection('cuadrantes').doc(cid), { fechaInicio: neighboring[0], fechaFin: neighboring[1], totalDias: 3 });
          for (const day of adjacent) setup.set(day.ref, { ...own, id: day.ref.id, fecha: day.fecha,
            ...(unit === 'US' ? { diurno: { titulares: [] }, nocturno: { titulares: [] }, imaginaria: null }
              : { titulares: { rol1: [], rol2: [] }, imaginarias: {} }) });
          setup.set(ref, { id: ref.id, estado: 'PENDIENTE_ADMIN', tipoServicio: unit, modalidad: 'CAMBIO_INDIVIDUAL',
            cuadranteId: cid, servicioId: service.id, fechaServicio: own.fecha, slotTipo: unit === 'US' ? 'diurno_1' : 'rol1_1', tipoCambio: 'SERVICIO',
            solicitantePersonaId: ownId, destinatarioPersonaId: otherId, solicitanteGrupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.', destinatarioGrupo: unit === 'US' ? 'US_SEGURIDAD' : 'U.G.',
            firmaSolicitante: 'firma-sintetica-a', firmaDestinatario: 'firma-sintetica-b',
            fechaFirmaSolicitante: stamp, fechaFirmaDestinatario: stamp, fechaSolicitud: stamp,
            fechaExpiracion: new Date(Date.now() + 24 * 3600000).toISOString(), motivo: 'Prueba sintética portal' });
          await setup.commit();
          const headers = (who: string) => ({ Authorization: `Bearer ${TOKENS[who].idToken}` });
          for (const who of [userOne, userTwo]) {
            const terms = await request.get(`/api/cambios/${ref.id}/acuerdo`, { headers: headers(who) });
            expect(terms.status()).toBe(200);
            const result = await terms.json();
            const confirm = await request.post(`/api/cambios/${ref.id}/acuerdo/confirmar`, {
              headers: headers(who), data: { confirmacionExplicita: true, huellaMostrada: result.huellaAcuerdo },
            });
            expect(confirm.status()).toBe(200);
          }
          await login(page, userOne, TOKENS[userOne].password);
          const row = page.locator('h4').filter({ hasText: own.fecha });
          await expect(row).toBeVisible({ timeout: 30_000 });
          await page.getByRole('button', { name: /^Permutas/ }).click();
          await expect(page.getByText('PENDIENTE_ADMIN', { exact: true })).toBeVisible();
          await page.getByRole('button', { name: /^Mis Servicios/ }).click();
          const approval = await request.post(`/api/admin/cambios/${ref.id}/aprobar`, { headers: headers('e2eadmin'), data: {} });
          const body = await approval.json();
          expect(approval.status(), JSON.stringify(body)).toBe(200);
          documentId = body.documentoId;
          expect(body.success).toBe(true);
          expect((await ref.get()).data()?.estado).toBe('APROBADA_ADMIN');
          const actualizado = (await service.get()).data()!;
          expect((unit === 'US' ? actualizado.diurno.titulares[0] : actualizado.titulares.rol1[0]).personaIdReal).toBe(otherId);
          await expect(row).toHaveCount(0, { timeout: 30_000 });
          await page.getByRole('button', { name: /^Permutas/ }).click();
          await expect(page.getByText('APROBADA_ADMIN', { exact: true })).toBeVisible();
        } finally {
          await other.set(previous);
          for (const day of adjacent) await day.ref.delete();
          for (const col of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) {
            const docs = await ref.collection(col).get();
            await Promise.all(docs.docs.map(d => d.ref.delete()));
          }
          await ref.delete();
          if (documentId) await db.collection('documentos_cambios_firmados').doc(documentId).delete();
        }
      });
    });
  }

  test('reconfirmación de términos históricos por ambas personas, sin autorizar el cambio', async ({ page, request }) => {
    await withSyntheticChangeSchedule('GUARDIA', async db => {
      const id = 'e2e-historico-confirmacion';
      const ref = db.collection('solicitudes_cambio').doc(id);
      const fecha = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
      await ref.set({ id, estado: 'PENDIENTE_ADMIN', tipoServicio: 'GUARDIA', modalidad: 'CAMBIO_INDIVIDUAL',
        cuadranteId: 'e2e-change-guardia', servicioId: 'e2e-change-own', fechaServicio: fecha,
        puesto: 'ROL 1', slotTipo: 'rol1_1', tipoCambio: 'SERVICIO',
        solicitantePersonaId: 'e2e-p-gu1', destinatarioPersonaId: 'e2e-p-gu2',
        solicitanteNombre: 'ZZ E2E Uno', destinatarioNombre: 'ZZ E2E Dos', solicitanteGrupo: 'U.G.', destinatarioGrupo: 'U.G.',
        fechaSolicitud: new Date().toISOString(), fechaExpiracion: new Date(Date.now() + 48 * 3600000).toISOString(),
        firmaSolicitante: 'firma-antigua-a', firmaDestinatario: 'firma-antigua-b' });
      try {
        const url = `/api/cambios/${id}/acuerdo`;
        const headers = (name: string) => ({ Authorization: `Bearer ${TOKENS[name].idToken}` });
        expect((await request.get(url, { headers: headers('e2euspe1') })).status()).not.toBe(200);
        const one = await request.get(url, { headers: headers('e2euguno') });
        expect(one.status()).toBe(200);
        expect((await one.json()).confirmado).toBe(false);
        await login(page, 'e2euguno', TOKENS.e2euguno.password);
        await page.getByRole('button', { name: /^Permutas/ }).click();
        const review = page.getByRole('button', { name: 'Revisar y confirmar términos' });
        await expect(review).toBeVisible({ timeout: 30000 });
        await review.click();
        const dialog = page.getByRole('dialog', { name: 'Revisar y confirmar los términos' });
        await expect(dialog.getByText(id, { exact: true })).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'Confirmar estos términos' })).toBeDisabled();
        await dialog.getByRole('checkbox').check();
        await dialog.getByRole('button', { name: 'Confirmar estos términos' }).click();
        await expect(dialog.getByText(/Tu confirmación para estos términos está registrada/)).toBeVisible();
        const two = await request.get(url, { headers: headers('e2eugdos') });
        expect(two.status()).toBe(200);
        const other = await two.json();
        const confirm = await request.post(`${url}/confirmar`, { headers: headers('e2eugdos'), data: { confirmacionExplicita: true, huellaMostrada: other.huellaAcuerdo } });
        expect(confirm.status()).toBe(200);
        expect((await ref.collection('aceptaciones_acuerdo').get()).size).toBe(2);
        expect((await ref.collection('historial_aceptaciones_acuerdo').get()).size).toBe(2);
        expect((await ref.get()).data()?.estado).toBe('PENDIENTE_ADMIN');
        const approval = await request.post(`/api/admin/cambios/${id}/aprobar`, { headers: headers('e2eadmin'), data: {} });
        const approvalResult = await approval.json();
        expect(approval.status()).toBe(409);
        expect(approvalResult.code).toBe('APROBACION_CAMBIO_RECHAZADA');
        expect(approvalResult.error).toMatch(/Faltan las aceptaciones de ambas personas/);
        expect((await ref.get()).data()?.estado).toBe('PENDIENTE_ADMIN');
      } finally {
        for (const col of ['aceptaciones_acuerdo', 'historial_aceptaciones_acuerdo']) {
          const docs = await ref.collection(col).get();
          await Promise.all(docs.docs.map(d => d.ref.delete()));
        }
        await ref.delete();
      }
    });
  });

  for (const [unit, loginName, masked, candidateId] of [
    ['GUARDIA', 'e2euguno', 'Far*****', 'e2e-change-candidate-guardia'],
    ['US', 'e2euspe1', 'Lin*****', 'e2e-change-candidate-us'],
  ] as const) {
    test(`solicitud interactiva ${unit}: compañero identificable y seleccionable`, async ({ page }) => {
      await withSyntheticChangeSchedule(unit, async (db) => {
        await login(page, loginName, TOKENS[loginName].password);
        await expect(page.getByRole('button', { name: /Solicitar Permuta/i }).first()).toBeVisible({ timeout: 30000 });
        await page.getByRole('button', { name: /Solicitar Permuta/i }).first().click();
        await expect(page.getByRole('button', { name: /Cambio Individual/i })).toBeVisible({ timeout: 30000 });
        await page.getByRole('button', { name: /Cambio Individual/i }).click();
        if (unit === 'GUARDIA') {
          const selector = page.locator(`select:has(option[value="${candidateId}"])`);
          await expect(selector).toBeVisible({ timeout: 30000 });
          await expect(selector.locator(`option[value="${candidateId}"]`)).toContainText(masked);
          await selector.selectOption(candidateId);
          await expect(selector).toHaveValue(candidateId);
        } else {
          const label = page.getByText(masked, { exact: true });
          await expect(label).toBeVisible({ timeout: 30000 });
          await label.click();
          await expect(label.locator('xpath=../../..').locator('input[type=radio]')).toBeChecked();
        }
        const content = await page.locator('body').innerText();
        expect(content).not.toContain(unit === 'US' ? 'Leonor Sintetica Privada' : 'Mariana Sintetica Privada');
        expect(content).not.toContain(unit === 'US' ? 'LinceUSX' : 'FaroUnoX');
        await page.getByPlaceholder(/Asuntos propios/).fill('Petición exclusivamente sintética');
        await page.getByText(/Firmar electrónicamente como/).click();
        await page.getByRole('button', { name: 'Firmar y Enviar Solicitud' }).click();
        await expect(page.getByText('¡Solicitud de Cambio Enviada Correctamente!')).toBeVisible({ timeout: 30000 });
        const cuadranteId = `e2e-change-${unit.toLowerCase()}`;
        const solicitudes = await db.collection('solicitudes_cambio').where('cuadranteId', '==', cuadranteId).get();
        expect(solicitudes.size).toBe(1);
        expect(solicitudes.docs[0].data().destinatarioPersonaId).toBe(candidateId);
        const avisos = await db.collection('notificaciones').where('cuadranteId', '==', cuadranteId).get();
        const enviados = avisos.docs.map((d) => d.data()).filter((n) => n.referenciaId === solicitudes.docs[0].id);
        expect(enviados).toHaveLength(2);
        expect(enviados.some((n) => n.destinatarioPersonaId === candidateId)).toBe(true);

      });
    });
  }

  for (const [unit, loginName] of [['GUARDIA', 'e2euguno'], ['US', 'e2euspe1']] as const) {
    test(`contraoferta interactiva ${unit}: solo puestos propios y persistencia confirmada`, async ({ page }) => {
      await withSyntheticChangeSchedule(unit, async (db) => {
        const cid = `e2e-change-${unit.toLowerCase()}`;
        const candidato = `e2e-change-candidate-${unit.toLowerCase()}`;
        const propio = unit === 'US' ? 'e2e-p-us1' : 'e2e-p-gu1';
        const grupo = unit === 'US' ? 'US_SEGURIDAD' : 'U.G.';
        const fecha = (dias: number) => new Date(Date.now() + dias * 86400000).toISOString().slice(0, 10);
        const id = `e2e-counter-${unit.toLowerCase()}`;
        const service = db.collection('cuadrantes').doc(cid).collection('servicios').doc('e2e-change-solicitante');
        const actorSlot = { personaIdReal: candidato, personaIdOriginal: candidato, empleoRequerido: 'ROL 1', estadoAsignacion: 'PROGRAMADO', tipoOrigen: 'GENERADO' };
        try {
          await service.set({ id: service.id, cuadranteId: cid, fecha: fecha(5), diaSemana: 1, esFinDeSemana: false,
            ...(unit === 'US' ? { diurno: { titulares: [actorSlot] }, nocturno: { titulares: [] }, imaginaria: null }
              : { titulares: { rol1: [actorSlot], rol2: [] }, imaginarias: {} }),
            tieneModificacionesManuales: false, ultimaActualizacion: new Date().toISOString() });
          await db.collection('solicitudes_cambio').doc(id).set({ id, cuadranteId: cid, tipoServicio: unit,
            servicioId: service.id, fechaServicio: fecha(5), puesto: 'ROL 1', slotTipo: unit === 'US' ? 'diurno_1' : 'rol1_1',
            tipoCambio: 'SERVICIO', modalidad: 'CAMBIO_INDIVIDUAL', solicitantePersonaId: candidato,
            solicitanteNombre: 'Alias Sintético', solicitanteEmpleo: 'ROL 1', solicitanteGrupo: grupo,
            destinatarioPersonaId: propio, destinatarioNombre: 'Usuario Sintético', destinatarioEmpleo: 'ROL 1', destinatarioGrupo: grupo,
            firmaSolicitante: 'firma-sintetica', fechaSolicitud: new Date().toISOString(),
            fechaExpiracion: new Date(Date.now() + 48 * 3600000).toISOString(), estado: 'PENDIENTE_COMPAÑERO' });
          await login(page, loginName, TOKENS[loginName].password);
          await page.getByRole('button', { name: /^Permutas/ }).click();
          const responseButton = page.getByRole('button', { name: 'Responder / Contraofertar' });
          await expect(responseButton).toBeVisible({ timeout: 30000 });
          await responseButton.click();
          await page.getByRole('button', { name: 'Contraoferta', exact: true }).click();
          const selector = page.locator('select:has(option:text("-- Seleccionar servicio y puesto --"))');
          await expect(selector).toBeVisible();
          const opciones = await selector.locator('option').allTextContents();
          expect(opciones).toHaveLength(2);
          expect(opciones[1]).toContain(fecha(10));
          expect(opciones[1]).not.toContain(fecha(5));
          await selector.selectOption({ index: 1 });
          await page.getByText(/Confirmo y firmo esta propuesta como/).click();
          page.once('dialog', dialog => dialog.accept());
          await page.getByRole('button', { name: 'Enviar Contraoferta' }).click();
          const ref = db.collection('solicitudes_cambio').doc(id);
          await expect.poll(async () => (await ref.get()).data()?.estado, { timeout: 30000 }).toBe('CONTRAOFERTA_COMPAÑERO');
          const saved = (await ref.get()).data()!;
          expect(saved.servicioDevolucionId).toBe('e2e-change-own');
          expect(saved.servicioDevolucionCuadranteId).toBe(cid);
          expect(saved.servicioDevolucionSlot).toBe(unit === 'US' ? 'diurno_1' : 'rol1_1');
          const avisos = await db.collection('notificaciones').where('referenciaId', '==', id).get();
          expect(avisos.docs.filter(d => d.data().destinatarioPersonaId === candidato)).toHaveLength(1);
        } finally {
          await service.delete();
        }
      });
    });
  }

  test('ADMIN inicia sesión, ve cuentas sintéticas de U.G. y U.S. (aisladas por pestaña) y nunca ficticias', async ({ page, request }) => {
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);

    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
    const accountStatus = await request.get('/api/admin/cuentas/estado-auth', {
      headers: { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}` },
    });
    expect(accountStatus.status()).toBe(200);
    expect((await accountStatus.json()).success).toBe(true);

    await page.getByRole('button', { name: /Cuentas de Acceso/i }).click();

    // Grupo por defecto: Guardia (U.G.)
    await page.locator('#btn-switch-guardia').click();
    await expect(page.locator('#row-cuenta-e2e-uid-gu1')).toBeVisible();
    await expect(page.locator('#row-cuenta-e2e-uid-gu2')).toBeVisible();
    await expect(page.locator('#row-cuenta-e2e-uid-us1')).toHaveCount(0);
    await expect(page.locator('#row-cuenta-e2e-uid-gu1')).toContainText('ZZ*E');
    await expect(page.getByText('ZZ E2E Guardia Uno')).toHaveCount(0);

    // Grupo U.S.: deben verse las sintéticas de U.S. y NO las de U.G.
    await page.locator('#btn-switch-us').click();
    await expect(page.locator('#row-cuenta-e2e-uid-us1')).toBeVisible();
    await expect(page.locator('#row-cuenta-e2e-uid-us2')).toBeVisible();
    await expect(page.locator('#row-cuenta-e2e-uid-gu1')).toHaveCount(0);
    await expect(page.getByText('ZZ E2E Uso Uno')).toHaveCount(0);

    // Volver a U.G.
    await page.locator('#btn-switch-guardia').click();
    await expect(page.locator('#row-cuenta-e2e-uid-gu1')).toBeVisible();

    await expectMockNamesAbsent(page);
  });

  test('USUARIO U.G. (Rol 1) entra al portal sin consola de administración ni datos de U.S.', async ({ page }) => {
    await login(page, 'e2euguno', TOKENS['e2euguno'].password);

    // No vuelve a la pantalla de acceso y no ve la consola admin
    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
    await expect(page.getByText('Cuentas de Acceso')).toHaveCount(0);
    await expect(page.getByText('Panel Principal')).toHaveCount(0);

    // Portal de usuario: marcador estructural estable
    await expect(page.getByRole('button', { name: /Salir/i })).toBeVisible({ timeout: 30000 });

    // Aislamiento bilateral: ningún dato de U.S. en pantalla
    await expect(page.getByText('ZZ E2E Uso Uno')).toHaveCount(0);
    await expect(page.getByText('ZZ E2E Uso Dos')).toHaveCount(0);

    await expectMockNamesAbsent(page);
  });

  test('USUARIO U.G. (Rol 2) también entra al portal (Rol 1 y Rol 2 cubiertos)', async ({ page }) => {
    await login(page, 'e2eugdos', TOKENS['e2eugdos'].password);
    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Salir/i })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('ZZ E2E Uso Uno')).toHaveCount(0);
    await expect(page.getByText('ZZ E2E Uso Dos')).toHaveCount(0);
    await expectMockNamesAbsent(page);
  });

  test('USUARIO U.S. (Rol 1) entra al portal sin consola de administración ni datos de U.G.', async ({ page }) => {
    await login(page, 'e2euspe1', TOKENS['e2euspe1'].password);

    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
    await expect(page.getByText('Cuentas de Acceso')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Salir/i })).toBeVisible({ timeout: 30000 });

    await expect(page.getByText('ZZ E2E Guardia Uno')).toHaveCount(0);
    await expect(page.getByText('ZZ E2E Guardia Dos')).toHaveCount(0);
    await expect(page.getByText('ZZ E2E Suspendido Uno')).toHaveCount(0);

    await expectMockNamesAbsent(page);
  });

  test('USUARIO U.S. (Rol 2) también entra al portal (Rol 1 y Rol 2 cubiertos)', async ({ page }) => {
    await login(page, 'e2euspe2', TOKENS['e2euspe2'].password);
    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Salir/i })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('ZZ E2E Guardia Uno')).toHaveCount(0);
    await expectMockNamesAbsent(page);
  });

  test('cuenta SUSPENDIDA es bloqueada por el servidor con mensaje claro y no accede al portal', async ({ page }) => {
    await login(page, 'e2esus1', TOKENS['e2esus1'].password);

    await expect(
      page.getByText(/Tu acceso se encuentra suspendido por decisión administrativa/i)
    ).toBeVisible({ timeout: 30000 });

    // No se renderiza la consola ni el portal
    await expect(page.getByText('Panel Principal')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Salir/i })).toHaveCount(0);
    await expect(page.getByText('Cuentas de Acceso')).toHaveCount(0);
  });

  test('restauración de sesión tras recarga SIN constancia v4 (portón v4 desactivado en build)', async ({ page }) => {
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });

    await page.reload();

    // La sesión persiste (IndexedDB) y no aparece ningún portón bloqueante de Aviso v4
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(/Lectura obligatoria del Aviso de Privacidad/i)).toHaveCount(0);
    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
  });

  test('reglas (REST con tokens de usuario): aislamiento bilateral, admin permitido, suspendido denegado', async ({ request }) => {
    const runQuery = (token, collectionId, field, value, valueType = 'stringValue') =>
      request.post(`${EMULATOR_REST}:runQuery`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: {
          structuredQuery: {
            from: [{ collectionId }],
            where: {
              fieldFilter: {
                field: { fieldPath: field },
                op: 'EQUAL',
                value: { [valueType]: value },
              },
            },
          },
        },
      });

    const adminToken = TOKENS['e2eadmin'].idToken;
    const ugToken = TOKENS['e2euguno'].idToken;
    const ug2Token = TOKENS['e2eugdos'].idToken;
    const usToken = TOKENS['e2euspe1'].idToken;
    const susToken = TOKENS['e2esus1'].idToken;

    const countDocs = async (res) => {
      const body = await res.json().catch((e) => ({ parseError: String(e?.message || e) }));
      const n = Array.isArray(body) ? body.filter((e) => e.document).length : -1;
      if (n < 0) console.error('[rest] respuesta inesperada (no array):', JSON.stringify(body)?.slice(0, 600));
      return n;
    };

    // ADMIN: lista cuentas (6 sintéticas) — 200
    const adminCuentas = await runQuery(adminToken, 'cuentas', 'activo', true, 'booleanValue');
    const adminCuentasBody = await adminCuentas.text();
    fs.writeFileSync(path.join('test-results', 'rest-adminCuentas.json'), adminCuentasBody);
    console.error('[rest] adminCuentas status', adminCuentas.status(), 'body bytes', adminCuentasBody.length);
    expect(adminCuentas.status()).toBe(200);
    expect((Array.isArray(JSON.parse(adminCuentasBody)) ? JSON.parse(adminCuentasBody) : []).filter((e) => e.document).length).toBe(6);

    // USUARIO U.G.: listado de /cuentas denegado por las reglas — 403
    const ugCuentas = await runQuery(ugToken, 'cuentas', 'activo', true, 'booleanValue');
    expect(ugCuentas.status()).toBe(403);

    // USUARIO U.G. Rol 2: listado de /cuentas denegado igualmente — 403
    const ug2Cuentas = await runQuery(ug2Token, 'cuentas', 'activo', true, 'booleanValue');
    expect(ug2Cuentas.status()).toBe(403);

    // USUARIO U.S.: listado de /cuentas denegado igualmente — 403
    const usCuentas = await runQuery(usToken, 'cuentas', 'activo', true, 'booleanValue');
    expect(usCuentas.status()).toBe(403);

    // USUARIO U.G.: no puede listar fichas completas de personas — 403
    const ugPersonas = await runQuery(ugToken, 'personas', 'activo', true, 'booleanValue');
    expect(ugPersonas.status()).toBe(403);

    // Directorio operativo: U.G. ve 4 entradas U.G. (admin, Guardia Uno/Dos y Suspendido Uno); U.S. ve 2; cruces denegados
    const ugDirUG = await runQuery(ugToken, 'directorio_operativo', 'tipoServicio', 'GUARDIA');
    const ugDirUGBody = await ugDirUG.text();
    fs.writeFileSync(path.join('test-results', 'rest-ugDirUG.json'), ugDirUGBody);
    console.error('[rest] ugDirUG status', ugDirUG.status());
    console.error('[rest] ugDirUG body completo (bytes ' + ugDirUGBody.length + '):', ugDirUGBody.slice(0, 3000));
    expect(ugDirUG.status()).toBe(200);
    expect((Array.isArray(JSON.parse(ugDirUGBody)) ? JSON.parse(ugDirUGBody) : []).filter((e) => e.document).length).toBe(4);

    const ugDirUS = await runQuery(ugToken, 'directorio_operativo', 'tipoServicio', 'US');
    expect(ugDirUS.status()).toBe(403);

    const usDirUS = await runQuery(usToken, 'directorio_operativo', 'tipoServicio', 'US');
    expect(usDirUS.status()).toBe(200);
    expect(await countDocs(usDirUS)).toBe(2);

    const usDirUG = await runQuery(usToken, 'directorio_operativo', 'tipoServicio', 'GUARDIA');
    expect(usDirUG.status()).toBe(403);

    // ADMIN sobre el directorio: permitido en ambas unidades
    const adminDirUS = await runQuery(adminToken, 'directorio_operativo', 'tipoServicio', 'US');
    expect(adminDirUS.status()).toBe(200);
    expect(await countDocs(adminDirUS)).toBe(2);

    // Cuadrantes: consulta U.G. permitida (vacía), cruce U.S. denegado
    const ugQuadUG = await runQuery(ugToken, 'cuadrantes', 'tipoServicio', 'GUARDIA');
    expect(ugQuadUG.status()).toBe(200);
    const ugQuadUS = await runQuery(ugToken, 'cuadrantes', 'tipoServicio', 'US');
    expect(ugQuadUS.status()).toBe(403);

    // Cuenta SUSPENDIDA: cualquier consulta operativa denegada (reglas isActiveUser())
    const susDir = await runQuery(susToken, 'directorio_operativo', 'tipoServicio', 'GUARDIA');
    expect(susDir.status()).toBe(403);
    // Lectura de la PROPIA cuenta: permitida por diseño (el cliente necesita conocer su estado);
    // no expone datos de terceros ni habilita nada operativo.
    const susOwnCuenta = await request.get(`${EMULATOR_REST}/cuentas/e2e-uid-sus`, {
      headers: { Authorization: `Bearer ${susToken}` },
    });
    expect([200, 403]).toContain(susOwnCuenta.status());
    if (susOwnCuenta.status() === 200) {
      const selfDoc = await susOwnCuenta.json();
      expect(selfDoc.fields?.uid?.stringValue).toBe('e2e-uid-sus');
    }
  });

  test('/api/auth/login responde 403 ACCOUNT_SUSPENDED para la cuenta suspendida (contrato de API)', async ({ request }) => {
    const res = await request.post('/api/auth/login', {
      headers: {
        Authorization: `Bearer ${TOKENS['e2esus1'].idToken}`,
        'Content-Type': 'application/json',
      },
      data: { firebaseIdToken: TOKENS['e2esus1'].idToken },
    });
    expect(res.status()).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('ACCOUNT_SUSPENDED');
    expect(String(body.error || '')).toContain('suspendido');

    const okRes = await request.post('/api/auth/login', {
      headers: {
        Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`,
        'Content-Type': 'application/json',
      },
      data: { firebaseIdToken: TOKENS['e2eadmin'].idToken },
    });
    expect(okRes.status()).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.success).toBe(true);
    expect(okBody.cuenta?.uid).toBe('e2e-uid-admin');
    expect(okBody.cuenta?.rol).toBe('ADMIN');
    // Sin rastro de contraseñas ni hashes en la respuesta al cliente
    expect(okBody.cuenta?.passwordHash).toBeUndefined();
    expect(okBody.cuenta?.password).toBeUndefined();
  });

  test('una lista vacía de personal confirmada no produce error ni datos de caché', async ({ page }) => {
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuentas de Acceso/i }).click();
    await expect(page.locator('#row-cuenta-e2e-uid-gu1')).toBeVisible({ timeout: 30000 });

    // El borrado es exclusivamente de datos sintéticos del emulador local.
    // Abortamos antes de crear el cliente si no se cumplen ambas condiciones.
    if (!/^(127\.0\.0\.1|localhost):8080$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') ||
        PROJECT_ID !== 'startup-sanctuary-sln7n') {
      throw new Error('Prueba de vacío rechazada: no se ha acreditado el emulador local.');
    }
    const { initializeApp, deleteApp } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');
    const app = initializeApp({ projectId: PROJECT_ID }, 'e2e-personas-empty');
    try {
      const db = getFirestore(app);
      const snapshot = await db.collection('personas').get();
      for (const item of snapshot.docs) {
        if (!item.id.startsWith('e2e-')) throw new Error('Documento no sintético en emulador; abortando.');
      }
      const batch = db.batch();
      snapshot.docs.forEach((item) => batch.delete(item.ref));
      await batch.commit();
    } finally {
      await deleteApp(app);
    }
    await page.reload();
    await expect(page.getByText('No hay documentos que mostrar')).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('ZZ E2E Guardia Uno')).toHaveCount(0);
  });

});


test.describe('E2E sintético — mantenimiento modalidad 2', () => {
  test.skip(!MAINTENANCE_E2E, 'Esta suite requiere el build y las reglas de mantenimiento.');

  test('pendientes de mantenimiento usan servidor y no reescriben desde caché antigua', async ({ page, request }) => {
    const id = 'e2e-solicitud-cached';
    const url = `${EMULATOR_REST}/solicitudes_cambio/${id}`;
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`, 'Content-Type': 'application/json' };
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
      throw new Error('La siembra de pruebas requiere el emulador local.');
    }
    const { initializeApp, deleteApp } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');
    const app = initializeApp({ projectId: PROJECT_ID }, 'e2e-pendiente-maintenance');
    const ref = getFirestore(app).collection('solicitudes_cambio').doc(id);
    const data = {
      id, estado: 'PENDIENTE_ADMIN', tipoServicio: 'GUARDIA', fechaServicio: '2027-04-20',
      fechaSolicitud: '2026-01-01T00:00:00.000Z', solicitanteNombre: 'ZZ E2E SOLICITANTE',
      destinatarioNombre: 'ZZ E2E DESTINATARIO', solicitantePersonaId: 'e2e-p-gu1', destinatarioPersonaId: 'e2e-p-gu2',
    };
    // Semilla y limpieza privilegiadas, únicamente en el emulador. La prueba
    // sigue leyendo a través del token ADMIN y verificando que no reescribe.
    await ref.set(data);
    try {
      await page.addInitScript(() => localStorage.setItem('solicitudes_cambio_store_v2', JSON.stringify([
        { id: 'e2e-solicitud-cached', estado: 'APROBADA_ADMIN', tipoServicio: 'GUARDIA', fechaServicio: '2027-04-20', fechaSolicitud: '2026-01-01T00:00:00.000Z' },
        { id: 'e2e-solo-cache', estado: 'PENDIENTE_ADMIN', tipoServicio: 'GUARDIA', fechaServicio: '2027-04-21', fechaSolicitud: '2026-01-01T00:00:00.000Z' },
      ])));
      await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
      await expect(page.getByText('Guardia del 2027-04-20', { exact: true })).toBeVisible({ timeout: 30000 });
      await expect(page.getByText('Guardia del 2027-04-21', { exact: true })).toHaveCount(0);
      const actual = await request.get(url, { headers });
      expect(actual.status()).toBe(200);
      const fields = (await actual.json()).fields;
      expect(Object.fromEntries(Object.entries(fields).map(([key, value]: [string, any]) => [key, value.stringValue]))).toEqual(data);
      expect((await ref.get()).data()).toEqual(data);
    } finally {
      await ref.delete();
      await deleteApp(app);
    }
  });

  test('visitante ve el cartel antes de acceder', async ({ page, request }) => {
    const status = await request.get('/api/maintenance/status');
    expect((await status.json()).enabled).toBe(true);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Aplicación en mantenimiento' })).toBeVisible();
    await expect(page.getByPlaceholder('Introduce tu usuario')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Acceso reservado a administración/i })).toBeVisible();
  });

  test('usuario y otro ADMIN quedan fuera, incluso con token Firebase válido', async ({ page, request }) => {
    for (const username of ['e2euguno', 'e2eotheradmin']) {
      const token = TOKENS[username].idToken;
      const loginRes = await request.post('/api/auth/login', { data: { firebaseIdToken: token } });
      expect(loginRes.status()).toBe(403);
      const perfil = await request.get('/api/perfil', { headers: { Authorization: `Bearer ${token}` } });
      expect(perfil.status()).toBe(403);
      const dbDoc = await request.get(`${EMULATOR_REST}/cuadrantes/e2e-maint-cuadrante`, { headers: { Authorization: `Bearer ${token}` } });
      expect(dbDoc.status()).toBe(403);
    }
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Aplicación en mantenimiento' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Aplicación en mantenimiento' })).toBeVisible();
  });

  test('ADMIN consulta datos confirmados sin confundirlos con caché antigua', async ({ page }) => {
    const syncRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/admin/indices/sincronizar')) syncRequests.push(req.url());
    });
    await page.addInitScript(() => {
      localStorage.setItem('cuadrantes_maestros_cache_v9', JSON.stringify([{
        id: 'e2e-local-antiguo', nombre: 'ZZ E2E Cuadrante solo en caché', tipoServicio: 'GUARDIA',
        fechaInicio: '2026-01-01', fechaFin: '2026-01-01', fechaCreacion: '2026-01-01T00:00:00Z',
        totalDias: 1, totalPersonas: 1, totalRol1: 1, totalRol2: 0, estado: 'ACTIVO',
      }]));
      localStorage.setItem('patrullas_cache_v1', JSON.stringify([{
        id: 'e2e-patrulla-local-antigua', numeroSecuencial: 22222,
        fecha: new Date().toISOString().slice(0, 10), hora: '17:00', tipoJornada: 'NOCHE',
        personaId: 'e2e-p-gu1', personaNombre: 'ZZ E2E Patrulla solo en caché',
        personaEmpleo: 'ROL 1', estado: 'PROGRAMADA',
      }]));
    });
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('Modo mantenimiento activo')).toBeVisible();
    await expect(page.getByText('Mantenimiento de datos incompleto')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Reintentar sincronización' })).toHaveCount(0);
    expect(syncRequests).toHaveLength(0);
    await page.getByRole('button', { name: /Cuentas de Acceso/i }).click();
    await page.locator('#btn-switch-guardia').click();
    await expect(page.locator('#row-cuenta-e2e-uid-gu1')).toBeVisible();
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante actualizado' })).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante solo en caché' })).toHaveCount(0);
    await page.getByRole('button', { name: /Patrullas U.G./i }).click();
    await expect(page.getByText('#12345', { exact: true })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('ZZ E2E Patrulla actual', { exact: true })).toHaveCount(0);
    await expect(page.getByText('ZZ E2E Patrulla solo en caché')).toHaveCount(0);
    await expect(page.getByText(/Lectura obligatoria del Aviso de Privacidad/i)).toHaveCount(0);
    expect(syncRequests).toHaveLength(0);
  });

  test('si se pierde la conexión no presenta la caché como cuadrante verificado', async ({ page, context }) => {
    await page.addInitScript(() => {
      localStorage.setItem('cuadrantes_maestros_cache_v9', JSON.stringify([{
        id: 'e2e-local-sin-red', nombre: 'ZZ E2E Caché sin conexión', tipoServicio: 'GUARDIA',
        fechaInicio: '2026-01-01', fechaFin: '2026-01-01', fechaCreacion: '2026-01-01T00:00:00Z',
        totalDias: 1, totalPersonas: 1, totalRol1: 1, totalRol2: 0, estado: 'ACTIVO',
      }]));
    });
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante actualizado' })).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuentas de Acceso/i }).click();
    await context.setOffline(true);
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'No se han podido consultar los documentos' })).toBeVisible({ timeout: 45000 });
    await expect(page.getByRole('heading', { name: 'ZZ E2E Caché sin conexión' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante actualizado' })).toHaveCount(0);
    await context.setOffline(false);
  });

  test('ADMIN edita un servicio del cuadrante desde la interfaz y confirma su persistencia', async ({ page, request }) => {
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante actualizado' })).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Consultar Cuadrante' }).click();
    const slot = page.getByTitle(/GUARDIA TITULAR 24h.*Clic para editar asignación/i).first();
    await expect(slot).toBeVisible({ timeout: 30000 });
    await slot.click();
    const select = page.locator('select').filter({ has: page.locator('option[value="e2e-p-sus"]') });
    await select.selectOption('e2e-p-sus');
    await page.getByPlaceholder(/Permuta manual autorizada/).fill('Cambio sintético para verificar persistencia');
    await page.getByRole('button', { name: 'Aplicar Modificación' }).click();
    await expect(page.getByRole('heading', { name: 'Modificación Manual de Asignación' })).toHaveCount(0, { timeout: 30000 });
    const res = await request.get(`${EMULATOR_REST}/cuadrantes/e2e-maint-cuadrante/servicios/e2e-servicio`, {
      headers: { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}` },
    });
    expect(res.status()).toBe(200);
    const data = await res.json();
    expect(data.fields.titulares.mapValue.fields.rol1.arrayValue.values[0].mapValue.fields.personaIdReal.stringValue).toBe('e2e-p-sus');
  });

  test('ADMIN programa una patrulla desde la interfaz y queda guardada en servidor', async ({ page, request }) => {
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Patrullas U.G./i }).click();
    await expect(page.getByText('#12345', { exact: true })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('ZZ E2E Patrulla actual', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Programar Patrulla', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Programar Patrulla U.G.' })).toBeVisible();
    await page.getByPlaceholder('Ej: Zona asignada o motivo específico').fill('ZZ E2E creada desde interfaz');
    const confirm = page.getByRole('button', { name: 'Confirmar Patrulla' });
    await expect(confirm).toBeEnabled({ timeout: 30000 });
    await confirm.click();
    await expect(page.getByRole('heading', { name: 'Programar Patrulla U.G.' })).toHaveCount(0, { timeout: 30000 });
    const query = await request.post(`${EMULATOR_REST}:runQuery`, {
      headers: { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`, 'Content-Type': 'application/json' },
      data: { structuredQuery: { from: [{ collectionId: 'patrullas' }], where: {
        fieldFilter: { field: { fieldPath: 'observaciones' }, op: 'EQUAL', value: { stringValue: 'ZZ E2E creada desde interfaz' } },
      } } },
    });
    expect(query.status()).toBe(200);
    const result = await query.json();
    expect(result.filter((row) => row.document?.fields?.observaciones?.stringValue === 'ZZ E2E creada desde interfaz')).toHaveLength(1);
  });

  test('ADMIN permuta servicio e imaginaria desde la interfaz y queda confirmado', async ({ page, request }) => {
    const url = `${EMULATOR_REST}/cuadrantes/e2e-maint-cuadrante/servicios/e2e-servicio`;
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}` };
    const before = await request.get(url, { headers });
    expect(before.status()).toBe(200);
    const doc = await before.json();
    const fields = doc.fields;
    const rol2 = fields.titulares.mapValue.fields.rol2.arrayValue.values[0].mapValue.fields;
    const imag = fields.imaginarias.mapValue.fields.rol2.mapValue.fields;
    for (const [target, id] of [[rol2, 'e2e-p-admin'], [imag, 'e2e-p-gu2']] as const) {
      target.personaIdOriginal = { stringValue: id };
      target.personaIdReal = { stringValue: id };
    }
    const seeded = await request.patch(url, { headers, data: { fields } });
    expect(seeded.status()).toBe(200);
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante actualizado' })).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Consultar Cuadrante' }).click();
    await page.getByRole('button', { name: 'Permutar Servicio ↔ Imaginaria', exact: true }).click();
    const modal = page.locator('form').filter({ hasText: 'Permuta Directa Administrativa' });
    await expect(modal).toBeVisible();
    const submit = modal.getByRole('button', { name: 'Permutar Servicio ↔ Imaginaria', exact: true });
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(modal).toHaveCount(0, { timeout: 30000 });
    const res = await request.get(`${EMULATOR_REST}/cuadrantes/e2e-maint-cuadrante/servicios/e2e-servicio`, {
      headers: { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}` },
    });
    expect(res.status()).toBe(200);
    const data = await res.json();
    expect(data.fields.titulares.mapValue.fields.rol2.arrayValue.values[0].mapValue.fields.personaIdReal.stringValue).toBe('e2e-p-gu2');
    expect(data.fields.imaginarias.mapValue.fields.rol2.mapValue.fields.personaIdReal.stringValue).toBe('e2e-p-admin');
  });

  test('ADMIN modifica cuadrantes y patrullas; usuario y anónimo no acceden', async ({ request }) => {
    const admin = TOKENS['e2eadmin'].idToken;
    const user = TOKENS['e2euguno'].idToken;
    const headers = (token) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
    for (const path of ['cuadrantes/e2e-maint-cuadrante', 'patrullas/e2e-maint-patrulla']) {
      const doc = `${EMULATOR_REST}/${path}`;
      const before = await request.get(doc, { headers: headers(admin) });
      expect(before.status()).toBe(200);
      expect((await request.get(doc, { headers: headers(user) })).status()).toBe(403);
      expect((await request.get(doc)).status()).toBe(403);
      const data = { fields: { observaciones: { stringValue: 'ZZ E2E edición ADMIN' } } };
      expect((await request.patch(`${doc}?updateMask.fieldPaths=observaciones`, { headers: headers(user), data })).status()).toBe(403);
      expect((await request.patch(`${doc}?updateMask.fieldPaths=observaciones`, { headers: headers(admin), data })).status()).toBe(200);
      const after = await request.get(doc, { headers: headers(admin) });
      expect((await after.json()).fields.observaciones.stringValue).toBe('ZZ E2E edición ADMIN');
    }
    const apiWrite = await request.post('/api/admin/indices/sincronizar', { headers: headers(admin), data: {} });
    expect(apiWrite.status()).toBe(200);
    expect((await apiWrite.json()).success).toBe(true);
    expect((await request.post('/api/admin/indices/sincronizar', { headers: headers(user), data: {} })).status()).toBe(403);
  });

  test('ADMIN archiva un cuadrante desde la interfaz sin borrar sus servicios', async ({ page, request }) => {
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E Cuadrante actualizado' })).toBeVisible({ timeout: 30000 });
    await page.getByTitle('Eliminar este cuadrante').first().click();
    await expect(page.getByRole('heading', { name: '¿Eliminar este Cuadrante?' })).toBeVisible();
    await page.getByRole('button', { name: 'Eliminar Cuadrante', exact: true }).click();
    await expect(page.getByRole('heading', { name: '¿Eliminar este Cuadrante?' })).toHaveCount(0, { timeout: 30000 });
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}` };
    const doc = await request.get(`${EMULATOR_REST}/cuadrantes/e2e-maint-cuadrante`, { headers });
    expect(doc.status()).toBe(200);
    expect((await doc.json()).fields.eliminadoLogico.booleanValue).toBe(true);
    expect((await request.get(`${EMULATOR_REST}/cuadrantes/e2e-maint-cuadrante/servicios/e2e-servicio`, { headers })).status()).toBe(200);
  });

  test('baja masiva U.G. conserva servicios y no modifica U.S.', async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`, 'Content-Type': 'application/json' };
    const ids = ['e2e-baja-ug-1', 'e2e-baja-ug-2', 'e2e-baja-us-1'];
    const now = new Date().toISOString();
    const str = (value: string) => ({ stringValue: value });
    for (const id of ids) {
      const us = id.includes('-us-');
      const fields = {
        id: str(id), nombre: str(`ZZ E2E ${id}`), cicloId: str('E2E-2026-A'),
        tipoServicio: str(us ? 'US' : 'GUARDIA'), grupo: str(us ? 'US_SEGURIDAD' : 'U.G.'),
        fechaInicio: str(now.slice(0, 10)), fechaFin: str(now.slice(0, 10)),
        fechaCreacion: str(now), estado: str('CONFIRMADO'),
        totalDias: { integerValue: '1' }, totalPersonas: { integerValue: '1' },
        totalRol1: { integerValue: '1' }, totalRol2: { integerValue: '0' },
        metricasEquilibrio: { mapValue: { fields: {} } },
      };
      expect((await request.patch(`${EMULATOR_REST}/cuadrantes/${id}`, { headers, data: { fields } })).status()).toBe(200);
      const service = { fields: { id: str('e2e-historico'), cuadranteId: str(id), observaciones: str('ZZ E2E servicio preservado') } };
      expect((await request.patch(`${EMULATOR_REST}/cuadrantes/${id}/servicios/e2e-historico`, { headers, data: service })).status()).toBe(200);
    }
    const usBefore = await (await request.get(`${EMULATOR_REST}/cuadrantes/${ids[2]}`, { headers })).json();
    const servicesBefore = await Promise.all(ids.map(async (id) =>
      (await (await request.get(`${EMULATOR_REST}/cuadrantes/${id}/servicios/e2e-historico`, { headers })).json()).fields
    ));

    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E e2e-baja-ug-1' })).toBeVisible({ timeout: 30000 });
    await page.getByTitle('Eliminar todos los cuadrantes existentes').click();
    await expect(page.getByRole('heading', { name: '¿Limpiar todos los cuadrantes?' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
    for (const id of ids.slice(0, 2)) {
      const before = await request.get(`${EMULATOR_REST}/cuadrantes/${id}`, { headers });
      expect((await before.json()).fields.eliminadoLogico?.booleanValue).not.toBe(true);
    }
    await page.getByTitle('Eliminar todos los cuadrantes existentes').click();
    await page.getByRole('button', { name: 'Eliminar Todos', exact: true }).click();
    await expect(page.getByRole('heading', { name: '¿Limpiar todos los cuadrantes?' })).toHaveCount(0, { timeout: 30000 });
    for (const id of ids.slice(0, 2)) {
      const after = await request.get(`${EMULATOR_REST}/cuadrantes/${id}`, { headers });
      expect(after.status()).toBe(200);
      const fields = (await after.json()).fields;
      expect(fields.eliminadoLogico.booleanValue).toBe(true);
      expect(fields.estado.stringValue).toBe('ARCHIVADO');
    }
    const usAfter = await request.get(`${EMULATOR_REST}/cuadrantes/${ids[2]}`, { headers });
    expect(usAfter.status()).toBe(200);
    expect((await usAfter.json()).fields).toEqual(usBefore.fields);
    for (const [index, id] of ids.entries()) {
      const after = await request.get(`${EMULATOR_REST}/cuadrantes/${id}/servicios/e2e-historico`, { headers });
      expect(after.status()).toBe(200);
      expect((await after.json()).fields).toEqual(servicesBefore[index]);
    }
  });

  test('ADMIN cambia una asignación U.S. durante mantenimiento y conserva el resto del servicio', async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`, 'Content-Type': 'application/json' };
    const str = (value: string) => ({ stringValue: value });
    const id = 'e2e-edicion-us';
    const today = new Date().toISOString();
    const fecha = today.slice(0, 10);
    const docUrl = `${EMULATOR_REST}/cuadrantes/${id}`;
    const serviceUrl = `${docUrl}/servicios/e2e-dia`;
    const fields = {
      id: str(id), nombre: str('ZZ E2E Edición U.S.'), cicloId: str('E2E-2026-A'),
      tipoServicio: str('US'), grupo: str('US_SEGURIDAD'), fechaInicio: str(fecha), fechaFin: str(fecha),
      fechaCreacion: str(today), estado: str('CONFIRMADO'),
      totalDias: { integerValue: '1' }, totalPersonas: { integerValue: '1' },
      totalRol1: { integerValue: '1' }, totalRol2: { integerValue: '0' },
      metricasEquilibrio: { mapValue: { fields: {} } },
    };
    expect((await request.patch(docUrl, { headers, data: { fields } })).status()).toBe(200);
    const slot = { mapValue: { fields: { personaIdOriginal: str('e2e-p-us1'), personaIdReal: str('e2e-p-us1'), estadoAsignacion: str('PROGRAMADO'), tipoOrigen: str('GENERADO') } } };
    const serviceFields = {
      id: str('e2e-dia'), cuadranteId: str(id), fecha: str(fecha),
      esLaborable: { booleanValue: true }, esFinDeSemana: { booleanValue: false },
      diurno: { mapValue: { fields: { titulares: { arrayValue: { values: [slot] } } } } },
      nocturno: { mapValue: { fields: { titulares: { arrayValue: { values: [] } } } } },
      presentes: { arrayValue: { values: [] } }, ausencias: { arrayValue: { values: [] } },
      observaciones: str('ZZ E2E dato histórico conservado'),
    };
    expect((await request.patch(serviceUrl, { headers, data: { fields: serviceFields } })).status()).toBe(200);
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.locator('#btn-switch-us').click();
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await expect(page.getByRole('heading', { name: 'ZZ E2E Edición U.S.' })).toBeVisible({ timeout: 30000 });
    const card = page.getByRole('heading', { name: 'ZZ E2E Edición U.S.' }).locator('..').locator('..');
    await card.getByRole('button', { name: 'Consultar Cuadrante' }).click();
    await page.getByRole('button', { name: 'Vista Tarjetas / Diarios' }).click();
    await page.getByTitle('Editar asignación manual de este día').click();
    const modal = page.locator('div.fixed').filter({ has: page.getByRole('heading', { name: 'Edición de Asignación U.S. (12 Horas)' }) });
    await expect(modal).toBeVisible();
    await modal.locator('select').first().selectOption('e2e-p-us2');
    await modal.getByPlaceholder(/Cobertura por necesidad del servicio/).fill('Ajuste sintético autorizado');
    await modal.getByRole('button', { name: 'Guardar Ajuste' }).click();
    await expect(modal).toHaveCount(0, { timeout: 30000 });
    const after = (await (await request.get(serviceUrl, { headers })).json()).fields;
    expect(after.diurno.mapValue.fields.titulares.arrayValue.values[0].mapValue.fields.personaIdReal.stringValue).toBe('e2e-p-us2');
    expect(after.observaciones.stringValue).toBe('ZZ E2E dato histórico conservado');

    // Otra pestaña modifica el puesto mientras el formulario está abierto.
    await page.getByTitle('Editar asignación manual de este día').click();
    await expect(modal).toBeVisible();
    await modal.locator('select').first().selectOption('e2e-p-us1');
    await modal.getByPlaceholder(/Cobertura por necesidad del servicio/).fill('Segundo ajuste sintético');
    after.diurno.mapValue.fields.titulares.arrayValue.values[0].mapValue.fields.personaIdReal = str('e2e-p-us1');
    after.observaciones = str('ZZ E2E modificación concurrente');
    expect((await request.patch(serviceUrl, { headers, data: { fields: after } })).status()).toBe(200);
    const dialogPromise = page.waitForEvent('dialog');
    await modal.getByRole('button', { name: 'Guardar Ajuste' }).click();
    const dialog = await dialogPromise;
    expect(dialog.message()).toMatch(/ha cambiado.*Recarga/i);
    await dialog.accept();
    await expect(modal).toBeVisible();
    const conflictAfter = (await (await request.get(serviceUrl, { headers })).json()).fields;
    expect(conflictAfter).toEqual(after);
  });

  test('Excel U.G. publica tras revisión sin modificar personas ni cuentas durante mantenimiento', async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`, 'Content-Type': 'application/json' };
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Plantilla');
    sheet.addRow(['ROL', 'APELLIDO']);
    const ids: string[] = [];
    for (let i = 0; i < 22; i++) {
      const role = i < 11 ? 'ROL 1' : 'ROL 2';
      const id = `e2e-revision-${String(i).padStart(2, '0')}`;
      const nombre = `ZZ E2E REVISION ${String(i).padStart(2, '0')}`;
      ids.push(id);
      sheet.addRow([role, nombre]);
      const fields = {
        id: { stringValue: id }, nombre: { stringValue: nombre }, empleo: { stringValue: role },
        grupo: { stringValue: 'U.G.' }, tipoServicio: { stringValue: 'GUARDIA' },
        activo: { booleanValue: true }, ordenRotacion: { integerValue: String(i + 1) },
        fechaCreacion: { stringValue: '2026-01-01T00:00:00.000Z' },
        fechaActualizacion: { stringValue: '2026-01-01T00:00:00.000Z' },
      };
      expect((await request.patch(`${EMULATOR_REST}/personas/${id}`, { headers, data: { fields } })).status()).toBe(200);
    }
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await expect(page.getByText('Panel Principal').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await page.getByRole('button', { name: 'Nuevo Cuadrante con Excel' }).click();
    await page.locator('input[type=file]').setInputFiles({
      name: 'plantilla-sintetica.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
    });
    const review = page.getByRole('region', { name: 'Revisión de identidades de la plantilla' });
    await expect(review).toBeVisible({ timeout: 30000 });
    const selects = review.locator('select');
    await expect(selects).toHaveCount(22);
    const simulate = page.getByRole('button', { name: 'Generar Simulación en Memoria' });
    await expect(simulate).toBeDisabled();
    for (const [index, id] of ids.entries()) await selects.nth(index).selectOption(id);
    await expect(simulate).toBeEnabled();
    const dates = page.locator('input[type=date]');
    await dates.nth(0).fill('2027-03-01');
    await dates.nth(1).fill('2027-03-02');
    await simulate.click();
    const confirm = page.getByRole('button', { name: 'Confirmar y Guardar Cuadrante' });
    await expect(confirm).toBeEnabled({ timeout: 30000 });
    const snapshot = async (collection: string) => {
      const res = await request.get(`${EMULATOR_REST}/${collection}`, { headers });
      expect(res.status()).toBe(200);
      return ((await res.json()).documents || []).map((d) => ({ name: d.name, fields: d.fields })).sort((a, b) => a.name.localeCompare(b.name));
    };
    const before = await Promise.all(['personas', 'cuentas', 'cuadrantes'].map(snapshot));
    await confirm.click();
    await expect.poll(async () => (await snapshot('cuadrantes')).length, { timeout: 30000 }).toBe(before[2].length + 1);
    const after = await Promise.all(['personas', 'cuentas', 'cuadrantes'].map(snapshot));
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toHaveLength(before[2].length + 1);
    for (const existing of before[2]) expect(after[2]).toContainEqual(existing);

    // La importación histórica también queda contenida y muestra el motivo en UI.
    await page.getByRole('button', { name: /Importar Personal Excel/i }).click();
    await expect(page.getByRole('status').filter({ hasText: 'La importación de personal' })).toBeVisible();
    await page.locator('input[type=file]').setInputFiles({
      name: 'plantilla-sintetica.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
    });
    const importButton = page.locator('#btn-confirm-excel-import');
    await expect(importButton).toBeEnabled({ timeout: 30000 });
    const beforeImport = await Promise.all(['personas', 'cuentas', 'cuadrantes', 'solicitudes_cambio', 'ausencias_us'].map(snapshot));
    await importButton.click();
    await expect(page.getByText('Error en la Importación')).toBeVisible();
    const afterImport = await Promise.all(['personas', 'cuentas', 'cuadrantes', 'solicitudes_cambio', 'ausencias_us'].map(snapshot));
    expect(afterImport).toEqual(beforeImport);
  });

  test('U.S. publica servicios y compensación sin modificar personal ni cuentas', async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${TOKENS['e2eadmin'].idToken}`, 'Content-Type': 'application/json' };
    const str = (value: string) => ({ stringValue: value });
    const snapshot = async (collection: string) => {
      const res = await request.get(`${EMULATOR_REST}/${collection}`, { headers });
      expect(res.status()).toBe(200);
      return ((await res.json()).documents || []).map(d => ({ name: d.name, fields: d.fields })).sort((a, b) => a.name.localeCompare(b.name));
    };
    for (let i = 0; i < 16; i++) {
      const id = `e2e-us-nueva-${String(i).padStart(2, '0')}`;
      const fields = {
        id: str(id), nombre: str(`ZZ E2E US NUEVA ${i}`), empleo: str(i < 8 ? 'ROL 1' : 'ROL 2'),
        grupo: str('US_SEGURIDAD'), tipoServicio: str('US'), activo: { booleanValue: true },
        ordenRotacion: { integerValue: String(i + 1) }, fechaCreacion: str('2026-01-01T00:00:00Z'),
        fechaActualizacion: str('2026-01-01T00:00:00Z'),
      };
      expect((await request.patch(`${EMULATOR_REST}/personas/${id}`, { headers, data: { fields } })).status()).toBe(200);
    }
    const absenceId = 'e2e-ausencia-confirmada';
    const absenceFields = {
      id: str(absenceId), personaId: str('e2e-us-nueva-01'), personaNombre: str('ZZ E2E US NUEVA 1'),
      tipoAusencia: str('VACACIONES'), fechaInicio: str('2027-03-05'), fechaFin: str('2027-03-05'),
      fechasAfectadas: { arrayValue: { values: [str('2027-03-05')] } },
      estado: str('APROBADA'), fechaSolicitud: str('2026-01-01T00:00:00.000Z'),
    };
    expect((await request.patch(`${EMULATOR_REST}/ausencias_us/${absenceId}`, { headers, data: { fields: absenceFields } })).status()).toBe(200);
    const compensationId = 'e2e-compensacion-pendiente';
    const compensationUrl = `${EMULATOR_REST}/imaginarias_activadas_us/${compensationId}`;
    const compensationFields = {
      id: str(compensationId), personaId: str('e2e-us-nueva-00'), personaNombre: str('ZZ E2E US NUEVA 0'),
      fechaImaginariaActivada: str('2027-02-20'), fechaActivacion: str('2027-02-20T09:00:00Z'),
      compensada: { booleanValue: false },
    };
    expect((await request.patch(compensationUrl, { headers, data: { fields: compensationFields } })).status()).toBe(200);
    await login(page, 'e2eadmin', TOKENS['e2eadmin'].password);
    await page.locator('#btn-switch-us').click();
    await page.getByRole('button', { name: /Cuadrante Maestro/i }).click();
    await page.getByRole('button', { name: 'Nuevo Cuadrante U.S. (12h)' }).click();
    const dates = page.locator('input[type=date]');
    await dates.nth(0).fill('2027-03-01');
    await dates.nth(1).fill('2027-03-14');
    await page.getByRole('button', { name: 'Generar Cuadrante U.S. (12h)' }).click();
    const confirm = page.getByRole('button', { name: 'Confirmar y Activar Cuadrante' });
    await expect(confirm).toBeEnabled({ timeout: 30000 });
    const [personas, cuentas, cuadrantes] = await Promise.all(['personas', 'cuentas', 'cuadrantes'].map(snapshot));
    // Otra sesión rechaza la ausencia después de simular. No se debe publicar
    // un cuadrante que usó la aprobación anterior.
    const absenceUrl = `${EMULATOR_REST}/ausencias_us/${absenceId}`;
    expect((await request.patch(`${absenceUrl}?updateMask.fieldPaths=estado`, {
      headers, data: { fields: { estado: str('RECHAZADA') } },
    })).status()).toBe(200);
    await confirm.click();
    await expect(page.getByText(/Las ausencias U.S. han cambiado desde la simulación/)).toBeVisible({ timeout: 30000 });
    expect(await snapshot('cuadrantes')).toEqual(cuadrantes);
    expect(await snapshot('personas')).toEqual(personas);
    expect(await snapshot('cuentas')).toEqual(cuentas);
    expect((await request.patch(`${absenceUrl}?updateMask.fieldPaths=estado`, {
      headers, data: { fields: { estado: str('APROBADA') } },
    })).status()).toBe(200);
    // La compensación fue consumida por otra sesión tras la simulación: la
    // publicación completa debe fallar sin crear cuadrante ni servicios.
    expect((await request.patch(`${compensationUrl}?updateMask.fieldPaths=compensada`, {
      headers, data: { fields: { compensada: { booleanValue: true } } },
    })).status()).toBe(200);
    await confirm.click();
    await expect(page.getByText(/Una compensación ha cambiado o ya no está pendiente/)).toBeVisible({ timeout: 30000 });
    expect(await snapshot('cuadrantes')).toEqual(cuadrantes);
    expect(await snapshot('personas')).toEqual(personas);
    expect(await snapshot('cuentas')).toEqual(cuentas);
    expect((await request.patch(`${compensationUrl}?updateMask.fieldPaths=compensada`, {
      headers, data: { fields: { compensada: { booleanValue: false } } },
    })).status()).toBe(200);
    await confirm.click();
    await expect.poll(async () => (await snapshot('cuadrantes')).length, { timeout: 30000 }).toBe(cuadrantes.length + 1);
    expect(await snapshot('personas')).toEqual(personas);
    expect(await snapshot('cuentas')).toEqual(cuentas);
    const comp = (await (await request.get(compensationUrl, { headers })).json()).fields;
    expect(comp.compensada.booleanValue).toBe(true);
    expect(comp.cuadranteCompensacionId.stringValue).toBeTruthy();
    expect(comp.fechaCompensacion.stringValue).toMatch(/^2027-03-/);
    const services = await request.get(`${EMULATOR_REST}/cuadrantes/${comp.cuadranteCompensacionId.stringValue}/servicios`, { headers });
    expect(services.status()).toBe(200);
    const documents = (await services.json()).documents || [];
    expect(documents).toHaveLength(14);
    const matchingDay = documents.find(d => d.fields.fecha.stringValue === comp.fechaCompensacion.stringValue);
    expect(matchingDay.fields.ausencias.arrayValue.values.some(a => a.mapValue.fields.personaId.stringValue === 'e2e-us-nueva-00')).toBe(true);
    const vacationDay = documents.find(d => d.fields.fecha.stringValue === '2027-03-05');
    expect(vacationDay.fields.ausencias.arrayValue.values.some(a => a.mapValue.fields.personaId.stringValue === 'e2e-us-nueva-01' && a.mapValue.fields.solicitudId.stringValue === absenceId)).toBe(true);
  });

});

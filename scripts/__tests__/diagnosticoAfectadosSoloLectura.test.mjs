import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'scripts', 'diagnosticoA9UsSoloLectura.mjs');

function run(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  });
}

function syntheticDoc(collection, id, fields) {
  return {
    name: `projects/synthetic-project/databases/(default)/documents/${collection}/${id}`,
    fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => {
      if (value === null) return [key, { nullValue: null }];
      if (typeof value === 'boolean') return [key, { booleanValue: value }];
      if (typeof value === 'number') return [key, { integerValue: String(value) }];
      return [key, { stringValue: String(value) }];
    })),
  };
}

test('selftest integrado termina 0 y reporta ausencia de red/producción/escrituras', () => {
  const result = run(['--selftest']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SELFTEST OK/);
  assert.match(result.stdout, /sinRed: true/);
  assert.match(result.stdout, /sinProduccion: true/);
  assert.match(result.stdout, /sinEscrituras: true/);
  assert.match(result.stdout, /consultasFirestore: \d+ GET de documentos exactos/);
  assert.doesNotMatch(result.stdout, /PARRES|GALLEGO|LEON_SALAS|GIMENEZ|RAMOS/);
  assert.doesNotMatch(result.stdout, /syn-account-|synthetic\.uno@|@example\.com/);
});

test('modos heredados quedan bloqueados y no inician sesión con gcloud', () => {
  for (const args of [
    [],
    ['--precheck-b'],
    ['--modo-operador'],
    ['--modo-operador', '--confirmo-operador'],
    ['--afectados', '--precheck-b'],
    ['--afectados', '--unidad=todas'],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Sólo se permite --afectados/);
    assert.doesNotMatch(result.stdout, /@grupo\.local|@portal\./);
  }
});

test('manifiesto y snapshot no válidos fallan antes de consultar Firestore', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-afectados-test-'));
  const manifestPath = path.join(tempDir, 'manifest.json');
  const snapshotPath = path.join(tempDir, 'snapshot.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    projectId: 'synthetic-project',
    casos: Array.from({ length: 6 }, (_, index) => ({
      caso: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'][index],
      cuentaUid: `uid-invalido ${index}`,
    })),
  }));
  fs.writeFileSync(snapshotPath, JSON.stringify({ projectId: 'synthetic-project', records: [] }));
  const result = run([
    '--afectados',
    `--censo-afectados=${manifestPath}`,
    `--auth-snapshot=${snapshotPath}`,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Manifiesto inválido|proyecto/);
  assert.doesNotMatch(result.stdout, /DIAGNÓSTICO DE AFECTADOS/);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('entradas dentro del repositorio son rechazadas para evitar identificadores versionados', () => {
  const localManifest = path.join(repoRoot, 'manifest.tmp.json');
  const localSnapshot = path.join(repoRoot, 'snapshot.tmp.json');
  const result = run([
    '--afectados',
    `--censo-afectados=${localManifest}`,
    `--auth-snapshot=${localSnapshot}`,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FUERA del repositorio/);
  assert.equal(fs.existsSync(localManifest), false);
  assert.equal(fs.existsSync(localSnapshot), false);
});

test('snapshot con UID ajeno o duplicado es rechazado antes de red', async () => {
  const mod = await import(script);
  const manifest = mod.parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
    })),
  });
  assert.equal(manifest.casos.length, 6);
  const { uniqueLinkResolution } = mod;
  assert.equal(uniqueLinkResolution([], 'x').kind, 'NO_RESUELTO');
  assert.equal(uniqueLinkResolution([
    { exists: true, id: 'a', data: { cuentaUid: 'x', activo: true } },
    { exists: true, id: 'b', data: { cuentaUid: 'x', activo: true } },
  ], 'x').kind, 'AMBIGUO');
  assert.equal(uniqueLinkResolution([
    { exists: true, id: 'a', data: { cuentaUid: 'x', activo: true } },
    { exists: true, id: 'b', data: { cuentaUid: 'x', activo: false } },
  ], 'x').kind, 'AMBIGUO');
  assert.equal(uniqueLinkResolution([
    { exists: true, id: 'a', data: { cuentaUid: 'x', activo: true } },
  ], 'x').kind, 'OK');
});

test('la fuente no contiene funciones de barrido ni modo operador ejecutable', () => {
  const source = fs.readFileSync(script, 'utf8');
  assert.equal(source.includes('fetchAll' + 'AuthUsers'), false);
  assert.equal(source.includes('operador' + 'Flow'), false);
  assert.equal(source.includes('fetchCollection'), false);
  assert.equal(source.includes('accounts:' + 'batchGet?'), false);
  assert.equal(source.includes('`${base}/${safeCollection}/${encodeURIComponent(safeId)}`'), true);
});

test('parseAuthSnapshot rechaza UID ajeno, duplicado, hash ausente y más de 18 registros', async () => {
  const { parseAuthSnapshot, parseAffectedManifest } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
      authUids: [`synthetic-auth-${index}`],
    })),
  });
  const base = {
    projectId: 'synthetic-project',
    records: [{
      localId: 'synthetic-account-0',
      emailSha256: 'a'.repeat(64),
      emailLocalPartLength: 7,
      disabled: false,
      passwordConfigured: 1,
      googleLinked: 0,
      phoneLinked: 0,
      otherProvider: 0,
    }],
  };
  assert.equal(parseAuthSnapshot(base, manifest).total, 1);
  assert.throws(() => parseAuthSnapshot({
    ...base,
    records: [{ ...base.records[0], localId: 'uid-ajeno' }],
  }, manifest), /ajeno/);
  assert.throws(() => parseAuthSnapshot({
    ...base,
    records: [base.records[0], base.records[0]],
  }, manifest), /duplicados/);
  assert.throws(() => parseAuthSnapshot({
    ...base,
    records: [{ ...base.records[0], emailSha256: 'correo@example.com' }],
  }, manifest), /emailSha256/);
  assert.throws(() => parseAuthSnapshot({
    projectId: 'otro-proyecto',
    records: [],
  }, manifest), /proyecto distinto/);
  assert.throws(() => parseAuthSnapshot({
    ...base,
    records: Array.from({ length: 19 }, (_, index) => ({
      ...base.records[0],
      localId: index < 6 ? `synthetic-account-${index}` : `synthetic-auth-${index - 6}`,
    })),
  }, manifest), /máximo|ajeno/);
});

test('presupuesto permite como máximo 24 lecturas y bloquea la 25 sin consulta', async () => {
  const {
    createReadBudget,
    createFirestoreDocumentReader,
    parseAffectedManifest,
  } = await import(script);
  const budget = createReadBudget(24);
  const calls = [];
  const reader = createFirestoreDocumentReader({
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget,
    readOnly: async (url, init) => {
      calls.push({ url, method: init.method });
      const match = url.match(/\/documents\/([^/]+)\/([^/]+)$/);
      if (!match) throw new Error('URL no es documento exacto');
      return new Response(JSON.stringify(syntheticDoc(
        decodeURIComponent(match[1]),
        decodeURIComponent(match[2]),
        { uid: decodeURIComponent(match[2]), username: 'synthetic', tipoServicio: 'UG' }
      )), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  for (let index = 0; index < 24; index += 1) {
    await reader.readDocument('cuentas', `synthetic-${index}`);
  }
  assert.equal(calls.length, 24);
  await assert.rejects(() => reader.readDocument('cuentas', 'synthetic-25'), /Presupuesto/);
  assert.equal(calls.length, 24);
  assert.equal(calls.every((call) => call.method === 'GET'), true);
  assert.equal(calls.every((call) => /\/documents\/cuentas\/[^/]+$/.test(call.url)), true);
  assert.equal(calls.some((call) => call.url.includes('batchGet')), false);

  // Seis casos con persona + dos candidatos agotan exactamente el máximo.
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
      authUids: [`synthetic-auth-${index}-a`, `synthetic-auth-${index}-b`],
    })),
  });
  assert.equal(manifest.casos.length, 6);
});

test('UID directo no consulta auth_links y apellidos compartidos no seleccionan otra cuenta', async () => {
  const {
    affectedAnalysis,
    parseAffectedManifest,
    createReadBudget,
    assertAnonymized,
  } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
      authUids: [`synthetic-shared-${index}-a`, `synthetic-shared-${index}-b`],
      authUidsCompletos: true,
    })),
  });
  const authSnapshot = {
    projectId: 'synthetic-project',
    byUid: new Map([
      ['synthetic-account-0', {
        localId: 'synthetic-account-0',
        emailSha256: '0'.repeat(64),
        emailLocalPartLength: 5,
        disabled: false,
        passwordConfigured: false,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }],
      ['synthetic-shared-4-a', {
        localId: 'synthetic-shared-4-a',
        emailSha256: '1'.repeat(64),
        emailLocalPartLength: 5,
        disabled: false,
        passwordConfigured: true,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }],
      ['synthetic-shared-4-b', {
        localId: 'synthetic-shared-4-b',
        emailSha256: '2'.repeat(64),
        emailLocalPartLength: 5,
        disabled: false,
        passwordConfigured: true,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }],
    ]),
    total: 3,
  };
  const requested = [];
  const docs = {
    'cuentas/synthetic-account-0': { uid: 'synthetic-account-0', username: 'sharedapellido', tipoServicio: 'US', personaId: 'shared-person-1' },
    'personas/shared-person-1': { tipoServicio: 'UG', grupo: 'GUARDIA' },
    'cuentas/synthetic-account-1': { uid: 'synthetic-account-1', username: 'sharedapellido', tipoServicio: 'UG' },
    'cuentas/synthetic-account-2': { uid: 'synthetic-account-2', username: 'sharedapellido', tipoServicio: 'US' },
    'cuentas/synthetic-account-3': { uid: 'synthetic-account-3', username: 'sharedapellido', tipoServicio: 'US' },
    'cuentas/synthetic-account-4': { uid: 'synthetic-account-4', username: 'sharedapellido', tipoServicio: 'US', accesoSuspendido: true },
    'auth_links/synthetic-shared-4-a': { cuentaUid: 'synthetic-account-4', activo: true },
    'auth_links/synthetic-shared-4-b': { cuentaUid: 'synthetic-account-4', activo: true },
    'cuentas/synthetic-account-5': { uid: 'synthetic-account-5', username: 'sharedapellido', tipoServicio: 'UG' },
  };
  const result = await affectedAnalysis({
    manifest,
    authSnapshot,
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget: createReadBudget(24),
    readOnly: async (url, init) => {
      assert.equal(init.method, 'GET');
      const match = url.match(/\/documents\/([^/]+)\/([^/]+)$/);
      assert.ok(match, 'sólo lectura de documento exacto');
      const key = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
      requested.push(key);
      if (!(key in docs)) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(syntheticDoc(
        decodeURIComponent(match[1]),
        decodeURIComponent(match[2]),
        docs[key]
      )), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(requested.some((key) => key.startsWith('auth_links/') && key.endsWith('synthetic-shared-0-a')), false);
  assert.equal(requested.some((key) => key === 'personas/shared-person-1'), true);
  const case0 = result.text.split('afectado_1: caso_1')[1].split('afectado_2:')[0];
  assert.match(case0, /q5_viaResolucion: directo/);
  assert.match(case0, /lecturasFirestoreCaso: 2/);
  const case5 = result.text.split('afectado_5: caso_5')[1].split('afectado_6:')[0];
  assert.match(case5, /diagnostico: AMBIGUO/);
  assert.match(case5, /VINCULOS_DUPLICADOS/);
  assert.doesNotMatch(result.text, /PARRES|GALLEGO|LEON_SALAS|MIRA|GIMENEZ|RAMOS/);
  assert.doesNotMatch(result.text, /sharedapellido|synthetic-account|synthetic-shared/);
  assertAnonymized(result.text, result.sensible);
});

test('fallo de consulta o respuesta inesperada suprime el resultado fail-closed', async () => {
  const {
    affectedAnalysis,
    parseAffectedManifest,
    createReadBudget,
  } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
    })),
  });
  for (const response of [
    new Response('{"private":"synthetic-secret-value"}', { status: 500 }),
    new Response('{"unexpected":true}', { status: 200 }),
    new Response('not-json', { status: 200 }),
  ]) {
    await assert.rejects(() => affectedAnalysis({
      manifest,
      authSnapshot: { projectId: 'synthetic-project', byUid: new Map(), total: 0 },
      cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
      token: 'synthetic-token',
      budget: createReadBudget(24),
      readOnly: async () => response.clone(),
    }), (error) => {
      const message = String(error?.message || error);
      assert.match(message, /CONSULTA_|RESPUESTA_INVALIDA|DOCUMENTO_NO_ESPERADO/);
      assert.doesNotMatch(message, /synthetic-secret-value|synthetic-account/);
      return true;
    });
  }
});

test('puerta de anonimización bloquea incluso correos con dominio técnico', async () => {
  const { assertAnonymized } = await import(script);
  for (const text of [
    'correo synthetic.person@grupo.local',
    'correo synthetic.person@portal.local',
    'correo synthetic.person@portal.es',
    'correo synthetic.person@example.com',
  ]) {
    assert.throws(() => assertAnonymized(text, []), /PUERTA DE ANONIMIZACIÓN/);
  }
});

test('sin certificación de candidatos completos no se consulta auth_links ni se resuelve', async () => {
  const {
    affectedAnalysis,
    parseAffectedManifest,
    createReadBudget,
  } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
      authUids: index === 0 ? ['synthetic-auth-0'] : [],
    })),
  });
  const calls = [];
  const result = await affectedAnalysis({
    manifest,
    authSnapshot: { projectId: 'synthetic-project', byUid: new Map(), total: 0 },
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget: createReadBudget(24),
    readOnly: async (url) => {
      const match = url.match(/\/documents\/([^/]+)\/([^/]+)$/);
      assert.ok(match);
      calls.push(`${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`);
      const id = decodeURIComponent(match[2]);
      return new Response(JSON.stringify(syntheticDoc('cuentas', id, {
        uid: id, username: 'synthetic', tipoServicio: 'UG',
      })), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.match(result.text, /NO_RESUELTO_SIN_REGISTRO_AUTH_DIRECTO_EN_SNAPSHOT/);
  assert.match(result.text, /SNAPSHOT_SIN_REGISTRO_PARA_CUENTA_UID/);
  assert.equal(calls.some((call) => call.startsWith('auth_links/')), false);
});

test('seis casos con persona y dos auth_links alcanzan exactamente 24 lecturas', async () => {
  const {
    affectedAnalysis,
    parseAffectedManifest,
    createReadBudget,
  } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
      authUids: [`synthetic-auth-${index}-a`, `synthetic-auth-${index}-b`],
      authUidsCompletos: true,
    })),
  });
  const calls = [];
  const budget = createReadBudget(24);
  const result = await affectedAnalysis({
    manifest,
    authSnapshot: { projectId: 'synthetic-project', byUid: new Map(), total: 0 },
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget,
    readOnly: async (url, init) => {
      assert.equal(init.method, 'GET');
      const match = url.match(/\/documents\/([^/]+)\/([^/]+)$/);
      const collection = decodeURIComponent(match[1]);
      const id = decodeURIComponent(match[2]);
      calls.push(`${collection}/${id}`);
      if (collection === 'cuentas') {
        return new Response(JSON.stringify(syntheticDoc(collection, id, {
          uid: id, username: 'synthetic', tipoServicio: 'UG', personaId: `synthetic-person-${id}`,
        })), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (collection === 'personas') {
        return new Response(JSON.stringify(syntheticDoc(collection, id, {
          tipoServicio: 'UG', grupo: 'GUARDIA',
        })), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(calls.length, 24);
  assert.equal(budget.used, 24);
  assert.equal(calls.filter((call) => call.startsWith('cuentas/')).length, 6);
  assert.equal(calls.filter((call) => call.startsWith('personas/')).length, 6);
  assert.equal(calls.filter((call) => call.startsWith('auth_links/')).length, 12);
  assert.match(result.text, /lecturasFirestoreTotales: 24/);
});

test('readOnlyFetch rechaza POST, listados, runQuery y cualquier host distinto', async () => {
  const { readOnlyFetch } = await import(script);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  try {
    const valid = 'https://firestore.googleapis.com/v1/projects/p/databases/d/documents/cuentas/u';
    const response = await readOnlyFetch(valid, { method: 'GET' });
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
    const rejected = [
      [valid, { method: 'POST' }],
      [valid, { method: 'PATCH' }],
      [`${valid}?pageSize=300`, { method: 'GET' }],
      ['https://firestore.googleapis.com/v1/projects/p/databases/d/documents/cuentas', { method: 'GET' }],
      ['https://firestore.googleapis.com/v1/projects/p/databases/d/documents:runQuery', { method: 'GET' }],
      ['https://firestore.googleapis.com/v1/projects/p/databases/d/documents/auth_links/a:b', { method: 'GET' }],
      ['https://identitytoolkit.googleapis.com/v1/projects/p/accounts:batchGet', { method: 'GET' }],
      ['https://example.com/v1/projects/p/databases/d/documents/cuentas/u', { method: 'GET' }],
    ];
    for (const [url, init] of rejected) {
      await assert.rejects(() => readOnlyFetch(url, init), /Operación detenida/);
    }
    assert.equal(calls, 1, 'ningún endpoint rechazado debe llegar a fetch');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('errores y gate no filtran valores sintéticos sensibles', async () => {
  const { affectedAnalysis, parseAffectedManifest, createReadBudget, assertAnonymized } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-secret-account-${index}`,
      authUids: [`synthetic-secret-auth-${index}`],
    })),
  });
  await assert.rejects(() => affectedAnalysis({
    manifest,
    authSnapshot: { projectId: 'synthetic-project', byUid: new Map(), total: 0 },
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-secret-token',
    budget: createReadBudget(24),
    readOnly: async () => new Response(JSON.stringify({
      error: 'synthetic-secret-account-0 synthetic-secret-token',
    }), { status: 403 }),
  }), (error) => {
    const message = String(error?.message || error);
    assert.doesNotMatch(message, /synthetic-secret-account|synthetic-secret-token/);
    return true;
  });
  assert.throws(() => assertAnonymized(
    'uid synthetic-secret-account-0 token synthetic-secret-token',
    ['synthetic-secret-account-0', 'synthetic-secret-token']
  ), /PUERTA DE ANONIMIZACIÓN/);
});

test('projectId discrepante entre config, manifiesto y snapshot bloquea antes de red', async () => {
  const {
    parseAuthSnapshot,
    parseAffectedManifest,
    affectedAnalysis,
    createReadBudget,
  } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
    })),
  });
  assert.throws(() => parseAuthSnapshot({
    projectId: 'otro-proyecto',
    records: [],
  }, manifest), /proyecto distinto/);

  let called = 0;
  await assert.rejects(() => affectedAnalysis({
    manifest: { ...manifest, projectId: 'proyecto-distinto' },
    authSnapshot: { projectId: 'otro-proyecto', byUid: new Map(), total: 0 },
    cfg: { projectId: 'proyecto-distinto', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget: createReadBudget(24),
    readOnly: async () => {
      called += 1;
      return new Response('{}', { status: 500 });
    },
  }), /projectId/);
  assert.equal(called, 0, 'la discrepancia de proyecto bloquea antes de cualquier lectura');
});

test('modo heredado no intenta ejecutar gcloud', () => {
  const tempBin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gcloud-'));
  const marker = path.join(tempBin, 'gcloud-called');
  const fake = path.join(tempBin, 'gcloud');
  fs.writeFileSync(fake, `#!/bin/sh\ntouch "${marker}"\necho synthetic-token\n`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [script, '--modo-operador', '--confirmo-operador'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${tempBin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(marker), false, 'gcloud no debe invocarse para modos retirados');
  fs.rmSync(tempBin, { recursive: true, force: true });
});

test('readOnlyFetch admite UID con dos puntos codificado pero bloquea acciones/rutas codificadas', async () => {
  const { readOnlyFetch } = await import(script);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  try {
    const base = 'https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents/cuentas/';
    await readOnlyFetch(`${base}a%3Ab`, { method: 'GET' });
    assert.equal(calls, 1);
    for (const url of [
      `${base}a:b`,
      `${base}a%2Fb`,
      `${base}a%3Fb`,
      `${base}a%23b`,
      `${base}u?pageSize=300`,
      'https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents:runQuery',
    ]) {
      await assert.rejects(() => readOnlyFetch(url, { method: 'GET' }), /Operación detenida/);
    }
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('lector cachea documentos exactos compartidos y no repite lecturas', async () => {
  const { createFirestoreDocumentReader, createReadBudget } = await import(script);
  const calls = [];
  const reader = createFirestoreDocumentReader({
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget: createReadBudget(24),
    readOnly: async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({
        name: 'projects/p/databases/(default)/documents/personas/shared-person',
        fields: { tipoServicio: { stringValue: 'US' } },
      }), { status: 200 });
    },
  });
  const first = await reader.readDocument('personas', 'shared-person');
  const second = await reader.readDocument('personas', 'shared-person');
  assert.equal(first, second);
  assert.equal(calls.length, 1);
  assert.equal(reader.calls.length, 1);
});

test('persona compartida entre casos se lee una vez y reduce el total sin alterar resoluciones', async () => {
  const {
    affectedAnalysis,
    parseAffectedManifest,
    createReadBudget,
  } = await import(script);
  const manifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
    })),
  });
  const calls = [];
  const budget = createReadBudget(24);
  const result = await affectedAnalysis({
    manifest,
    authSnapshot: {
      projectId: 'synthetic-project',
      total: 6,
      byUid: new Map(manifest.casos.map((caso) => [caso.cuentaUid, {
        localId: caso.cuentaUid,
        emailSha256: 'a'.repeat(64),
        emailLocalPartLength: 4,
        disabled: false,
        passwordConfigured: true,
        googleLinked: false,
        phoneLinked: false,
        otherProvider: false,
      }])),
    },
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget,
    readOnly: async (url) => {
      const match = url.match(/\/documents\/([^/]+)\/([^/]+)$/);
      const collection = decodeURIComponent(match[1]);
      const id = decodeURIComponent(match[2]);
      calls.push(`${collection}/${id}`);
      if (collection === 'cuentas') {
        return new Response(JSON.stringify(syntheticDoc(collection, id, {
          uid: id,
          username: 'synthetic',
          tipoServicio: 'UG',
          personaId: 'shared-person-all',
        })), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (collection === 'personas') {
        return new Response(JSON.stringify(syntheticDoc(collection, id, {
          tipoServicio: 'US', grupo: 'US_SEGURIDAD',
        })), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.equal(calls.filter((call) => call.startsWith('cuentas/')).length, 6);
  assert.equal(calls.filter((call) => call === 'personas/shared-person-all').length, 1);
  assert.equal(calls.length, 7);
  assert.equal(budget.used, 7);
  assert.match(result.text, /lecturasFirestoreTotales: 7/);
  assert.equal((result.text.match(/diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO/g) || []).length, 6);
  assert.equal((result.text.match(/unidad: US/g) || []).length, 6);
  assert.equal((result.text.match(/personaDocumentoResuelto: true/g) || []).length, 6);
});

test('puerta bloquea nombres/apellidos declarados como sensibles', async () => {
  const { assertAnonymized } = await import(script);
  assert.throws(() => assertAnonymized('observacion: Ana Lopez', ['Ana Lopez']), /PUERTA/);
  assert.throws(() => assertAnonymized('observacion: Marta', ['Marta']), /PUERTA/);
  assert.throws(() => assertAnonymized('observacion: Luis', ['Luis']), /PUERTA/);
  assert.doesNotThrow(() => assertAnonymized('diagnostico: NO_RESUELTO', []));
});

test('puerta no genera falsos positivos con texto diagnóstico cerrado', async () => {
  const { assertAnonymized } = await import(script);
  const safe = [
    'diagnostico: RESUELTO_EN_SNAPSHOT_DECLARADO',
    'identidadAuthResueltaEnVivo: false',
    'q5_viaResolucion: auth_link',
    'unidad: no_verificable_sin_persona',
    'q2_dominioBucket: grupo.local',
    'causa: SIN_CANDIDATOS_AUTH_DECLARADOS',
  ].join('\n');
  assert.doesNotThrow(() => assertAnonymized(safe, ['Ana', 'Luz', 'UID', 'Mira']));
});

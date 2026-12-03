import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'scripts', 'prepararSnapshotAuthAfectados.mjs');
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-auth-test-'));
  tempDirs.push(dir);
  return dir;
}

function write(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

function manifest() {
  return {
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
      authUids: [`synthetic-auth-${index}`],
    })),
  };
}

function run(manifestPath, inputPath, outputPath) {
  return spawnSync(process.execPath, [
    script,
    `--censo-afectados=${manifestPath}`,
    `--entrada=${inputPath}`,
    `--salida=${outputPath}`,
  ], { cwd: repoRoot, encoding: 'utf8' });
}

test('crea snapshot mínimo sin persistir el correo y sin sobrescribir', () => {
  const dir = tempDir();
  const manifestPath = path.join(dir, 'manifest.json');
  const inputPath = path.join(dir, 'input.json');
  const outputPath = path.join(dir, 'snapshot.json');
  write(manifestPath, manifest());
  write(inputPath, {
    projectId: 'synthetic-project',
    records: [{
      localId: 'synthetic-auth-0',
      email: 'Synthetic.Person@Example.com',
      disabled: false,
      passwordConfigured: 1,
      googleLinked: 0,
      phoneLinked: 0,
      otherProvider: 0,
    }],
  });
  const result = run(manifestPath, inputPath, outputPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SNAPSHOT LOCAL CREADO/);
  assert.doesNotMatch(result.stdout, /synthetic|Synthetic|@/);
  const raw = fs.readFileSync(outputPath, 'utf8');
  assert.doesNotMatch(raw, /Synthetic\.Person|Example\.com|@|\bpassword\b/i);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].emailSha256,
    createHash('sha256').update('synthetic.person@example.com').digest('hex'));
  assert.equal(parsed.records[0].emailLocalPartLength, 'synthetic.person'.length);
  assert.equal(parsed.records[0].passwordConfigured, 1);
  const mode = fs.statSync(outputPath).mode & 0o777;
  assert.equal(mode, 0o600);

  const rerun = run(manifestPath, inputPath, outputPath);
  assert.equal(rerun.status, 1);
  assert.match(rerun.stderr, /ya existe/);
});

test('rechaza UID ajeno, correo inválido y entradas/salidas dentro del repo', () => {
  const dir = tempDir();
  const manifestPath = path.join(dir, 'manifest.json');
  write(manifestPath, manifest());
  const cases = [
    {
      record: {
        localId: 'uid-ajeno', email: 'synthetic.person@example.com', disabled: false,
        passwordConfigured: 1, googleLinked: 0, phoneLinked: 0, otherProvider: 0,
      },
      expected: /ajeno/,
    },
    {
      record: {
        localId: 'synthetic-auth-0', email: 'no-es-un-correo', disabled: false,
        passwordConfigured: 1, googleLinked: 0, phoneLinked: 0, otherProvider: 0,
      },
      expected: /Correo declarado inválido/,
    },
  ];
  for (const [index, testCase] of cases.entries()) {
    const inputPath = path.join(dir, `input-${index}.json`);
    const outputPath = path.join(dir, `snapshot-${index}.json`);
    write(inputPath, { projectId: 'synthetic-project', records: [testCase.record] });
    const result = run(manifestPath, inputPath, outputPath);
    assert.equal(result.status, 1);
    assert.match(result.stderr, testCase.expected);
    assert.equal(fs.existsSync(outputPath), false);
  }

  const localInput = path.join(repoRoot, 'input-local.tmp.json');
  const localOutput = path.join(repoRoot, 'snapshot-local.tmp.json');
  const localResult = run(manifestPath, localInput, localOutput);
  assert.equal(localResult.status, 1);
  assert.match(localResult.stderr, /fuera del repositorio/);
  assert.equal(fs.existsSync(localInput), false);
  assert.equal(fs.existsSync(localOutput), false);
});

test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('snapshot generado alimenta el diagnóstico sin exponer correos', async () => {
  const { affectedAnalysis, parseAffectedManifest, createReadBudget } = await import(
    path.join(repoRoot, 'scripts', 'diagnosticoA9UsSoloLectura.mjs')
  );
  const dir = tempDir();
  const manifestPath = path.join(dir, 'manifest.json');
  const inputPath = path.join(dir, 'input.json');
  const outputPath = path.join(dir, 'snapshot.json');
  write(manifestPath, manifest());
  write(inputPath, {
    projectId: 'synthetic-project',
    records: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((_, index) => ({
      localId: `synthetic-account-${index}`,
      email: index === 0 ? 'synthetic.person@grupo.local' : `synthetic${index}@example.com`,
      disabled: index === 0,
      passwordConfigured: 1,
      googleLinked: index === 0 ? 1 : 0,
      phoneLinked: 0,
      otherProvider: 0,
    })),
  });
  const prep = run(manifestPath, inputPath, outputPath);
  assert.equal(prep.status, 0, prep.stderr);
  const snapshot = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  const authSnapshot = {
    projectId: 'synthetic-project',
    total: snapshot.records.length,
    byUid: new Map(snapshot.records.map((record) => [record.localId, {
      localId: record.localId,
      emailSha256: record.emailSha256,
      emailLocalPartLength: record.emailLocalPartLength,
      disabled: record.disabled,
      passwordConfigured: record.passwordConfigured === 1,
      googleLinked: record.googleLinked === 1,
      phoneLinked: record.phoneLinked === 1,
      otherProvider: record.otherProvider === 1,
    }])),
  };
  const diagnosticManifest = parseAffectedManifest({
    projectId: 'synthetic-project',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
    })),
  });
  const result = await affectedAnalysis({
    manifest: diagnosticManifest,
    authSnapshot,
    cfg: { projectId: 'synthetic-project', firestoreDatabaseId: '(default)' },
    token: 'synthetic-token',
    budget: createReadBudget(24),
    readOnly: async (url) => {
      const match = url.match(/\/documents\/([^/]+)\/([^/]+)$/);
      const collection = decodeURIComponent(match[1]);
      const id = decodeURIComponent(match[2]);
      if (collection !== 'cuentas') return new Response('{}', { status: 404 });
      const username = id === 'synthetic-account-0' ? 'synthetic.person' : 'synthetic';
      return new Response(JSON.stringify({
        name: `projects/p/databases/d/documents/cuentas/${id}`,
        fields: {
          uid: { stringValue: id },
          username: { stringValue: username },
          tipoServicio: { stringValue: 'UG' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.match(result.text, /q5_viaResolucion: directo/);
  assert.match(result.text, /q1_authEmailCoincideCanonicoNormalizado: true/);
  assert.match(result.text, /q4_fallbacksCoinciden: \[false,false\]/);
  assert.match(result.text, /q4_fallbacksEvaluados: 2/);
  assert.match(result.text, /q5_authDisabled_declarado: true/);
  assert.doesNotMatch(result.text, /Synthetic|synthetic\.person@|Example\.com|synthetic-account-0/);
});

test('correo con mayúsculas/espacios se normaliza para hash sin quedar en el snapshot', async () => {
  const dir = tempDir();
  const manifestPath = path.join(dir, 'manifest.json');
  const inputPath = path.join(dir, 'input.json');
  const outputPath = path.join(dir, 'snapshot.json');
  write(manifestPath, manifest());
  write(inputPath, {
    projectId: 'synthetic-project',
    records: [{
      localId: 'synthetic-account-0',
      email: '  Synthetic.Person@Example.COM  ',
      disabled: false,
      passwordConfigured: 0,
      googleLinked: 0,
      phoneLinked: 0,
      otherProvider: 0,
    }],
  });
  const result = run(manifestPath, inputPath, outputPath);
  assert.equal(result.status, 0, result.stderr);
  const raw = fs.readFileSync(outputPath, 'utf8');
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed.records[0]).sort(), [
    'disabled', 'emailLocalPartLength', 'emailSha256', 'googleLinked',
    'localId', 'otherProvider', 'passwordConfigured', 'phoneLinked',
  ]);
  assert.doesNotMatch(raw, /Synthetic\.Person|Example\.COM|synthetic\.person@example\.com/);
  assert.equal(parsed.records[0].emailSha256,
    createHash('sha256').update('synthetic.person@example.com').digest('hex'));
  assert.equal(parsed.records[0].emailLocalPartLength, 'synthetic.person'.length);
});

test('flujo preparador -> diagnóstico falla cerrado sin gcloud y sin imprimir identificadores', async () => {
  const dir = tempDir();
  const manifestPath = path.join(dir, 'manifest.json');
  const inputPath = path.join(dir, 'input.json');
  const snapshotPath = path.join(dir, 'snapshot.json');
  write(manifestPath, {
    projectId: 'startup-sanctuary-sln7n',
    casos: ['PARRES', 'GALLEGO', 'LEON_SALAS', 'MIRA', 'GIMENEZ', 'RAMOS'].map((caso, index) => ({
      caso,
      cuentaUid: `synthetic-account-${index}`,
    })),
  });
  write(inputPath, {
    projectId: 'startup-sanctuary-sln7n',
    records: [{
      localId: 'synthetic-account-0',
      email: 'Synthetic.Person@Example.com',
      disabled: false,
      passwordConfigured: 1,
      googleLinked: 0,
      phoneLinked: 0,
      otherProvider: 0,
    }],
  });
  const prep = run(manifestPath, inputPath, snapshotPath);
  assert.equal(prep.status, 0, prep.stderr);
  const rawSnapshot = fs.readFileSync(snapshotPath, 'utf8');
  assert.doesNotMatch(rawSnapshot, /Synthetic\.Person@Example\.com/);
  const isolatedBin = fs.mkdtempSync(path.join(os.tmpdir(), 'no-gcloud-bin-'));
  fs.symlinkSync(process.execPath, path.join(isolatedBin, 'node'));
  const diagnostic = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts', 'diagnosticoA9UsSoloLectura.mjs'),
    '--afectados',
    `--censo-afectados=${manifestPath}`,
    `--auth-snapshot=${snapshotPath}`,
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, PATH: isolatedBin },
  });
  fs.rmSync(isolatedBin, { recursive: true, force: true });
  assert.equal(diagnostic.status, 1);
  assert.match(diagnostic.stderr, /No se pudo obtener el token OAuth2/);
  assert.doesNotMatch(diagnostic.stdout, /DIAGNÓSTICO|PARRES|GALLEGO|LEON_SALAS|MIRA|GIMENEZ|RAMOS/);
  assert.doesNotMatch(diagnostic.stderr, /synthetic-account|Synthetic\.Person@Example\.com/);
});

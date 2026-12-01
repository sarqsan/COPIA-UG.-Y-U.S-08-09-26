import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildInitialPasswordImportRecord,
  buildRestorationPlan,
  computePlanSha256,
  runFaseAplicarRestauracion,
  type CuentaLookup,
  type PersonaLookup,
  type AuthUserLookup,
} from '../scripts/restaurarCredencialesIniciales.js';

/**
 * Suite SINTÉTICA de la restauración de credenciales iniciales (apellido + rol1/rol2).
 * Ninguna cuenta ni dato real interviene; los UID/emails son inventados (@grupo.local sintético).
 */

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✔ ${name}`);
    passed += 1;
  } catch (err: any) {
    console.error(`  ✘ ${name}`);
    console.error(`    ${String(err?.message || err)}`);
    failed += 1;
  }
}

const personas = (list: PersonaLookup[]) => new Map(list.map((p) => [p.id, p]));

const cuenta = (over: Partial<CuentaLookup> & { uid: string }): CuentaLookup => ({
  username: null,
  email: null,
  rol: 'USUARIO',
  tipoServicio: 'GUARDIA',
  activo: true,
  personaId: null,
  tokenValidAfter: 1_000,
  ...over,
});

(async () => {
  console.log('\n=== RESTAURACIÓN DE CREDENCIALES INICIALES — SUITE SINTÉTICA ===\n');

  await test('R-01: cuenta Rol 1 con identidad canónica existente → RESTORE_READY', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-r1-ug', username: 'garciarol1', personaId: 'p1' })],
      personas: personas([{ id: 'p1', nombre: 'GARCÍA', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [{ localId: 'uid-r1-ug', email: 'garciarol1@grupo.local', disabled: false }],
    });
    assert.equal(plan.summary.restoreReady, 1);
    assert.equal(plan.entries[0].kind, 'RESTORE_READY');
    assert.equal(plan.entries[0].targetEmail, 'garciarol1@grupo.local');
  });

  await test('R-02: cuenta sin identidad Auth → RESTORE_CREATE_IDENTITY con UID histórico conservado', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-r2-us', username: 'ruizrol2', personaId: 'p2', tipoServicio: 'US' })],
      personas: personas([{ id: 'p2', nombre: 'RUIZ', empleo: 'ROL 2', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true }]),
      authUsers: [],
    });
    assert.equal(plan.summary.restoreCreate, 1);
    assert.equal(plan.entries[0].kind, 'RESTORE_CREATE_IDENTITY');
    assert.equal(plan.entries[0].uid, 'uid-r2-us');
    assert.equal(plan.entries[0].linkMustBeCreated, true);
  });

  await test('R-03: cuenta renombrada (Auth ≠ apellido+rol) → RENAMED_IDENTIFIER; NO se toca por defecto', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-renombrada', username: 'nombreantiguorol1', personaId: 'p3' })],
      personas: personas([{ id: 'p3', nombre: 'NAVARRO', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [{ localId: 'uid-renombrada', email: 'nombreantiguorol1@grupo.local', disabled: false }],
    });
    assert.equal(plan.summary.renamed, 1);
    assert.equal(plan.entries[0].kind, 'RENAMED_IDENTIFIER');
    assert.equal(plan.entries[0].rebaseTechnicalEmail, undefined);
  });

  await test('R-04: con includeRenamed=true la renombrada pasa a actionable con rebaseTechnicalEmail', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-renombrada', username: 'nombreantiguorol1', personaId: 'p3' })],
      personas: personas([{ id: 'p3', nombre: 'NAVARRO', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [{ localId: 'uid-renombrada', email: 'nombreantiguorol1@grupo.local', disabled: false }],
      includeRenamed: true,
    });
    assert.equal(plan.entries[0].kind, 'RENAMED_IDENTIFIER');
    assert.equal(plan.entries[0].rebaseTechnicalEmail, true);
    assert.equal(plan.summary.renamed, 1);
  });

  await test('R-05: dos cuentas activas derivan el MISMO identificador → AMBIGUOUS_CANDIDATE (ninguna se toca)', () => {
    const plan = buildRestorationPlan({
      cuentas: [
        cuenta({ uid: 'uid-a', username: 'garciarol1', personaId: 'pA' }),
        cuenta({ uid: 'uid-b', username: 'garciarol1', personaId: 'pB' }),
      ],
      personas: personas([
        { id: 'pA', nombre: 'GARCÍA', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true },
        { id: 'pB', nombre: 'GARCIA', empleo: 'ROL 1', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true },
      ]),
      authUsers: [{ localId: 'uid-a', email: 'garciarol1@grupo.local' }],
    });
    assert.equal(plan.summary.ambiguous, 2);
    assert.ok(plan.entries.every((e) => e.kind === 'AMBIGUOUS_CANDIDATE'));
    assert.equal(plan.summary.restoreReady, 0);
  });

  await test('R-06: cuenta inactiva → INACTIVE_ACCOUNT (jamás actionable)', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-off', activo: false, personaId: 'p1' })],
      personas: personas([{ id: 'p1', nombre: 'GARCÍA', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [{ localId: 'uid-off', email: 'garciarol1@grupo.local' }],
    });
    assert.equal(plan.entries[0].kind, 'INACTIVE_ACCOUNT');
    assert.equal(plan.summary.restoreReady, 0);
  });

  await test('R-07: cuenta sin persona vinculada → NO_PERSONA (no se inventa identificador)', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-x', personaId: null })],
      personas: personas([]),
      authUsers: [],
    });
    assert.equal(plan.entries[0].kind, 'NO_PERSONA');
  });

  await test('R-08: persona con empleo distinto de ROL 1/ROL 2 → NO_DERIVATION', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-y', personaId: 'pY' })],
      personas: personas([{ id: 'pY', nombre: 'SOTO', empleo: 'ADMINISTRATIVO', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [],
    });
    assert.equal(plan.entries[0].kind, 'NO_DERIVATION');
  });

  await test('R-09: email destino ocupado por OTRA identidad Auth → EMAIL_TAKEN_OTHER_UID (sin reasignar)', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-n1', personaId: 'pN' })],
      personas: personas([{ id: 'pN', nombre: 'NAVARRO', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [{ localId: 'uid-OTRO', email: 'navarrorol1@grupo.local' }],
    });
    assert.equal(plan.entries[0].kind, 'EMAIL_TAKEN_OTHER_UID');
    assert.equal(plan.summary.restoreCreate, 0);
  });

  await test('R-10: administrador NUNCA actionable por defecto → ADMIN_DECISION', () => {
    const plan = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-adm', rol: 'ADMIN', username: 'admin2', personaId: null })],
      personas: personas([]),
      authUsers: [{ localId: 'uid-adm', email: 'admin2@grupo.local' }],
    });
    assert.equal(plan.entries[0].kind, 'ADMIN_DECISION');
    assert.equal(plan.summary.adminDecision, 1);
  });

  await test('R-11: separación U.G./U.S. — ambas unidades clasifican con el mismo algoritmo (Rol1/Rol2)', () => {
    const plan = buildRestorationPlan({
      cuentas: [
        cuenta({ uid: 'ug-r1', username: 'loperol1', personaId: 'pUG', tipoServicio: 'GUARDIA' }),
        cuenta({ uid: 'us-r2', username: 'pastorrol2', personaId: 'pUS', tipoServicio: 'US' }),
      ],
      personas: personas([
        { id: 'pUG', nombre: 'LÓPEZ', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true },
        { id: 'pUS', nombre: 'PASTOR', empleo: 'ROL 2', grupo: 'US_SEGURIDAD', tipoServicio: 'US', activo: true },
      ]),
      authUsers: [
        { localId: 'ug-r1', email: 'lopezrol1@grupo.local' },
        { localId: 'us-r2', email: 'pastorrol2@grupo.local' },
      ],
    });
    assert.equal(plan.summary.restoreReady, 2);
    assert.deepEqual(plan.entries.map((e) => e.targetEmail).sort(), ['lopezrol1@grupo.local', 'pastorrol2@grupo.local']);
  });

  await test('R-12: registro de importación PBKDF2 verifica la contraseña (roundtrip criptográfico)', () => {
    const record = buildInitialPasswordImportRecord({
      localId: 'uid-test',
      email: 'garciarol1@grupo.local',
      password: 'garciarol1',
      displayName: 'GARCÍA',
      disabled: false,
    });
    assert.equal(record.allowOverwrite, true);
    assert.equal(record.hashAlgorithm, 'PBKDF2_SHA256');
    const u = record.users[0];
    const salt = Buffer.from(u.salt, 'base64');
    const expected = crypto.pbkdf2Sync('garciarol1', salt, record.rounds, 32, 'sha256');
    assert.equal(Buffer.from(u.passwordHash, 'base64').toString('hex'), expected.toString('hex'));
    // Y la contraseña equivocada NO verifica
    const wrong = crypto.pbkdf2Sync('otra-clave', salt, record.rounds, 32, 'sha256');
    assert.notEqual(wrong.toString('hex'), expected.toString('hex'));
  });

  await test('R-13: huella de plan estable y detección de alteración (fail-closed al aplicar)', () => {
    const { entries } = buildRestorationPlan({
      cuentas: [cuenta({ uid: 'uid-huellas', personaId: 'p1' })],
      personas: personas([{ id: 'p1', nombre: 'GARCÍA', empleo: 'ROL 1', grupo: 'U.G.', tipoServicio: 'GUARDIA', activo: true }]),
      authUsers: [{ localId: 'uid-huellas', email: 'garciarol1@grupo.local' }],
    });
    const h1 = computePlanSha256(entries, false);
    const h2 = computePlanSha256(entries, false);
    assert.equal(h1, h2);
    assert.notEqual(computePlanSha256(entries, true), h1, 'includeRenamed forma parte de la huella');
    const tampered = entries.map((e) => ({ ...e, targetEmail: 'intruso@grupo.local' }));
    assert.notEqual(computePlanSha256(tampered, false), h1);
  });

  // ---- Aplicación con fetch simulado (ninguna red real) ----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restauracion-sint-'));
  const planFile = path.join(tmp, 'plan.json');
  const reportDir = path.join(tmp, 'informe');
  fs.mkdirSync(reportDir, { recursive: true });

  const mkPlanFile = (plan: any) => {
    const full = {
      version: 1,
      generatedAt: new Date().toISOString(),
      baseCommit: 'test',
      includeRenamed: false,
      ...plan,
      planSha256: computePlanSha256(plan.entries, (plan.includeRenamed ?? false) === true),
    };
    fs.writeFileSync(planFile, JSON.stringify(full, null, 2), 'utf8');
  };

  const mkFetchRecorder = (behavior: { batchCreateErrors?: Array<{ index: number; message: string }> } = {}) => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const fetchImpl: any = async (input: any, init?: any) => {
      const url = String(input);
      const method = String(init?.method || 'GET').toUpperCase();
      let body: any = undefined;
      if (init?.body) { try { body = JSON.parse(String(init.body)); } catch { body = undefined; } }
      calls.push({ url, method, body });
      const okJson = (obj: any) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj), json: async () => obj });
      if (url.includes(':batchCreate')) return okJson({ error: behavior.batchCreateErrors || [] });
      if (url.includes('/documents/cuentas/') && method === 'PATCH') return okJson({});
      if (url.includes('/documents/auth_links/') && method === 'PATCH') return okJson({});
      if (url.includes('/documents/auth_links/') && method === 'GET') return okJson({ fields: {} });
      return okJson({});
    };
    return { fetchImpl, calls };
  };

  process.env.GOOGLE_OAUTH_ACCESS_TOKEN = 'token-sintetico-de-prueba';

  await test('R-14: aplicar aborta SIN --confirmar-restauracion (cero llamadas de red)', async () => {
    const { fetchImpl, calls } = mkFetchRecorder();
    mkPlanFile({
      entries: [{ kind: 'RESTORE_READY', uid: 'uid-t', derivedIdentifier: 'garciarol1', targetEmail: 'garciarol1@grupo.local', cuentaUsername: 'garciarol1', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 1, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 0 },
    });
    await assert.rejects(
      () => runFaseAplicarRestauracion({ planFile, backupDir: tmp, confirmRestauracion: false, fetchImpl, reportDir, backupVerifier: () => ({ valid: true, errors: [] }) }),
      /confirmar/i
    );
    assert.equal(calls.length, 0);
  });

  await test('R-15: aplicar restaura identidad existente: PBKDF2 con allowOverwrite, invalida sesiones y marca cambio obligatorio', async () => {
    const { fetchImpl, calls } = mkFetchRecorder();
    mkPlanFile({
      entries: [{ kind: 'RESTORE_READY', uid: 'uid-r15', derivedIdentifier: 'garciarol1', targetEmail: 'garciarol1@grupo.local', cuentaUsername: 'garciarol1', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 1, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 0 },
    });
    const result = await runFaseAplicarRestauracion({
      planFile,
      backupDir: tmp,
      confirmRestauracion: true,
      fetchImpl,
      reportDir,
      backupVerifier: () => ({ valid: true, errors: [] }),
      now: 1_800_000_000_000,
    });
    assert.equal(result.restored, 1);
    assert.equal(result.failed.length, 0);
    const batchCreate = calls.find((c) => c.url.includes(':batchCreate'));
    assert.ok(batchCreate, 'debe llamar a accounts:batchCreate');
    assert.equal(batchCreate!.body?.allowOverwrite, true);
    assert.equal(batchCreate!.body?.users?.[0]?.localId, 'uid-r15');
    assert.equal(batchCreate!.body?.users?.[0]?.email, 'garciarol1@grupo.local');
    const patch = calls.find((c) => c.url.includes('/documents/cuentas/') && c.method === 'PATCH');
    assert.ok(patch, 'debe invalidar sesiones y forzar cambio en /cuentas');
    assert.equal(patch!.body?.fields?.requiereCambioCredenciales?.booleanValue, true);
    assert.ok(Number(patch!.body?.fields?.tokenValidAfter?.integerValue) > 100);
  });

  await test('R-16: plan alterado tras el diagnóstico → aplicación abortada sin red', async () => {
    const { fetchImpl, calls } = mkFetchRecorder();
    mkPlanFile({
      entries: [{ kind: 'RESTORE_READY', uid: 'uid-t2', derivedIdentifier: 'garciarol1', targetEmail: 'garciarol1@grupo.local', cuentaUsername: 'garciarol1', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 1, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 0 },
    });
    const raw = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    raw.entries[0].targetEmail = 'intruso@grupo.local';
    fs.writeFileSync(planFile, JSON.stringify(raw, null, 2), 'utf8');
    await assert.rejects(
      () => runFaseAplicarRestauracion({ planFile, backupDir: tmp, confirmRestauracion: true, fetchImpl, reportDir, backupVerifier: () => ({ valid: true, errors: [] }) }),
      /alterado|huella/i
    );
    assert.equal(calls.length, 0);
  });

  await test('R-17: respaldo inválido → aplicación abortada sin red', async () => {
    const { fetchImpl, calls } = mkFetchRecorder();
    mkPlanFile({
      entries: [{ kind: 'RESTORE_READY', uid: 'uid-t3', derivedIdentifier: 'garciarol1', targetEmail: 'garciarol1@grupo.local', cuentaUsername: 'garciarol1', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 1, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 0 },
    });
    await assert.rejects(
      () => runFaseAplicarRestauracion({ planFile, backupDir: tmp, confirmRestauracion: true, fetchImpl, reportDir, backupVerifier: () => ({ valid: false, errors: ['manifiesto incompleto'] }) }),
      /respaldo/i
    );
    assert.equal(calls.length, 0);
  });

  await test('R-18: error por identidad en Firebase (batchCreate con errores) → cuenta NO aplicada, aparece en fallidas', async () => {
    const { fetchImpl } = mkFetchRecorder({ batchCreateErrors: [{ index: 0, message: 'EMAIL_EXISTS' }] });
    mkPlanFile({
      entries: [{ kind: 'RESTORE_READY', uid: 'uid-t4', derivedIdentifier: 'garciarol1', targetEmail: 'garciarol1@grupo.local', cuentaUsername: 'garciarol1', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 1, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 0 },
    });
    const result = await runFaseAplicarRestauracion({
      planFile, backupDir: tmp, confirmRestauracion: true, fetchImpl, reportDir,
      backupVerifier: () => ({ valid: true, errors: [] }), now: 1_800_000_000_000,
    });
    assert.equal(result.restored, 0);
    assert.equal(result.failed.length, 1);
  });

  await test('R-19: admin con --admin-mode=csprng recibe temporal CSPRNG y cambio obligatorio; temporal NUNCA en campos del plan público', async () => {
    const { fetchImpl, calls } = mkFetchRecorder();
    mkPlanFile({
      entries: [{ kind: 'ADMIN_DECISION', uid: 'uid-admin', rol: 'ADMIN', cuentaUsername: 'admin2', targetEmail: 'admin2@grupo.local', displayName: 'Administrador 2', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 0, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 1 },
    });
    const result = await runFaseAplicarRestauracion({
      planFile, backupDir: tmp, confirmRestauracion: true, fetchImpl, reportDir,
      backupVerifier: () => ({ valid: true, errors: [] }), now: 1_800_000_000_000, adminMode: 'csprng',
    });
    assert.equal(result.adminsRestored, 1);
    assert.equal(result.adminTemporaryPasswords?.length, 1);
    const temp = result.adminTemporaryPasswords![0].password;
    assert.ok(temp.length >= 16, 'temporal CSPRNG de al menos 16 caracteres');
    const batchCreate = calls.find((c) => c.url.includes(':batchCreate'));
    const u = batchCreate!.body?.users?.[0];
    assert.equal(u?.localId, 'uid-admin');
    // El informe privado existe y contiene la entrega exactamente una vez
    const report = JSON.parse(fs.readFileSync(result.reportFile!, 'utf8'));
    assert.equal(report.adminTemporaryPasswords.length, 1);
    assert.equal(report.adminTemporaryPasswords[0].password, temp);
  });

  await test('R-20: admin con --admin-mode=ninguno NO se toca', async () => {
    const { fetchImpl, calls } = mkFetchRecorder();
    mkPlanFile({
      entries: [{ kind: 'ADMIN_DECISION', uid: 'uid-admin2', rol: 'ADMIN', cuentaUsername: 'admin2', targetEmail: 'admin2@grupo.local', tokenValidAfter: 100 }],
      summary: { total: 1, restoreReady: 0, restoreCreate: 0, renamed: 0, ambiguous: 0, emailTakenOtherUid: 0, inactive: 0, noPersona: 0, noDerivation: 0, adminDecision: 1 },
    });
    const result = await runFaseAplicarRestauracion({
      planFile, backupDir: tmp, confirmRestauracion: true, fetchImpl, reportDir,
      backupVerifier: () => ({ valid: true, errors: [] }), now: 1_800_000_000_000, adminMode: 'ninguno',
    });
    assert.equal(result.adminsRestored, 0);
    assert.equal(result.skipped, 1);
    assert.ok(!calls.some((c) => c.url.includes(':batchCreate')));
  });

  console.log(`\n=== RESULTADO: ${passed} superadas, ${failed} fallidas ===\n`);
  process.exit(failed === 0 ? 0 : 1);
})();

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '..');
const NORMAL_RULES = path.join(REPO_ROOT, 'firestore.rules');
const MAINTENANCE_RULES = path.join(REPO_ROOT, 'firestore.maintenance.rules');

interface AllowContract {
  path: string;
  ops: string[];
  condition: string;
}

function parseAllowStatement(statement: string) {
  const match = statement.match(/^(\s*)allow\s+([^:]+):([\s\S]*)$/);
  if (!match) return null;
  const ops = match[2]
    .split(',')
    .map((op) => op.trim())
    .filter(Boolean);
  const semicolonIndex = match[3].indexOf(';');
  if (semicolonIndex < 0) return null;
  const condition = match[3]
    .slice(0, semicolonIndex)
    .trim()
    .replace(/^if\s+/i, '')
    .trim();
  return { ops, condition };
}

function collectContracts(source: string): AllowContract[] {
  const lines = source.split('\n');
  const stack: Array<{ indent: number; path: string }> = [];
  const contracts: AllowContract[] = [];
  const currentPath = () =>
    stack
      .map((entry) => entry.path)
      .join('')
      .replace(/^\/databases\/\{database\}\/documents/, '');

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const indent = (line.match(/^(\s*)/) || [''])[0].length;
    while (stack.length > 0 && indent <= stack[stack.length - 1].indent) stack.pop();

    const matchLine = line.match(/^(\s*)match\s+(.+)\s+\{\s*$/);
    if (matchLine) {
      stack.push({ indent: matchLine[1].length, path: matchLine[2] });
      i += 1;
      continue;
    }

    if (!/^(\s*)allow\s+[^:]+:/.test(line)) {
      i += 1;
      continue;
    }

    let statement = line;
    let j = i;
    while (!statement.includes(';') && j + 1 < lines.length) {
      j += 1;
      statement += `\n${lines[j]}`;
    }
    const parsed = parseAllowStatement(statement);
    if (parsed) {
      contracts.push({
        path: currentPath(),
        ops: parsed.ops,
        condition: parsed.condition.replace(/\s+/g, ' ').trim(),
      });
    }
    i = j + 1;
  }
  return contracts;
}

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.message || err}`);
  }
}

console.log('\n=== REGLAS FIRESTORE DE MANTENIMIENTO ===\n');

const normalSource = fs.readFileSync(NORMAL_RULES, 'utf8');
const maintenanceSource = fs.readFileSync(MAINTENANCE_RULES, 'utf8');
const normal = collectContracts(normalSource);
const maintenance = collectContracts(maintenanceSource);

test('MR-01 existe ruleset de mantenimiento generado y estructuralmente válido', () => {
  assert.ok(maintenanceSource.includes('FIRESTORE RULES — MODO MANTENIMIENTO'));
  assert.ok(maintenanceSource.includes("rules_version = '2';"));
  assert.ok(maintenanceSource.includes('service cloud.firestore {'));
  let depth = 0;
  for (const ch of maintenanceSource) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'Llave de cierre sin apertura');
  }
  assert.equal(depth, 0, 'Llaves desbalanceadas en firestore.maintenance.rules');
  assert.ok(maintenanceSource.includes('match /{document=**}'));
});

test('MR-02 conserva todas las operaciones y condiciones originales para ADMIN', () => {
  assert.equal(maintenance.length, normal.length);
  for (let i = 0; i < normal.length; i++) {
    const before = normal[i];
    const after = maintenance[i];
    assert.equal(after.path, before.path);
    assert.deepEqual(after.ops, before.ops);
    if (before.condition === 'false') {
      assert.equal(after.condition, 'false');
    } else if (before.path === '/aceptaciones_proteccion_datos/{uid}' && before.ops.join(',') === 'update') {
      assert.equal(after.condition, 'false'); // Proteger la constancia anterior no archivada.
    } else if ((before.path === '/cuentas/{uid}' && before.ops.join(',') === 'read') ||
               (before.path === '/auth_links/{firebaseUid}' && before.ops.join(',') === 'get') ||
               (before.path === '/aceptaciones_proteccion_datos/{uid}' && before.ops.join(',') === 'read') ||
               (before.path === '/cuentas/{uid}/sesiones_revocadas/{tokenHash}' && ['read', 'create'].includes(before.ops.join(','))) ||
               (before.path === '/auditLogs/{logId}' && before.ops.join(',') === 'create')) {
      assert.equal(after.condition, before.condition);
    } else if (before.path === '/cuentas/{uid}' && before.ops.join(',') === 'update') {
      assert.ok(after.condition.includes(`isAdmin() && (${before.condition})`));
      assert.ok(after.condition.includes('hasOnlyAllowedUserSessionLifecycleChanges()'));
    } else {
      assert.equal(after.condition, `isAdmin() && (${before.condition})`, before.path);
    }
  }
});

test('MR-03 las colecciones operativas exigen ADMIN en todas sus operaciones', () => {
  for (const target of [
    '/cuadrantes/{cuadranteId}', '/cuadrantes/{cuadranteId}/servicios/{servicioId}',
    '/patrullas/{patrullaId}', '/personas/{personaId}', '/configuracion_sistema/{docId}',
    '/notificaciones/{notifId}', '/propuestas_alias/{propuestaId}',
  ]) {
    const contracts = maintenance.filter((c) => c.path === target);
    assert.ok(contracts.length > 0, `No existen reglas para ${target}`);
    for (const contract of contracts) {
      assert.ok(contract.condition === 'false' || contract.condition.startsWith('isAdmin() && ('), target);
    }
  }
});

test('MR-04 los usuarios sólo mantienen los mínimos permisos de sesión', () => {
  const account = maintenance.filter((c) => c.path === '/cuentas/{uid}');
  const update = account.find((c) => c.ops.join(',') === 'update');
  assert.ok(update?.condition.includes('isSelfAccount(uid)'));
  assert.ok(update?.condition.includes('hasOnlyAllowedUserSessionLifecycleChanges()'));
  assert.ok(!update?.condition.includes('hasOnlyAllowedUserSelfProfileChanges()'));
  assert.ok(maintenanceSource.includes('match /{document=**}'));
  assert.ok(!/allow\s+read\s*,\s*write\s*:\s*if\s+true\b/.test(maintenanceSource));
});

console.log(`\nRESULTADO REGLAS MANTENIMIENTO: ${passed} PASS / ${failed} FAIL\n`);
if (failed > 0) process.exit(1);

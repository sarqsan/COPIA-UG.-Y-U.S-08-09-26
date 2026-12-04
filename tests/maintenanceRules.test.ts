import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, '..');
const NORMAL_RULES = path.join(REPO_ROOT, 'firestore.rules');
const MAINTENANCE_RULES = path.join(REPO_ROOT, 'firestore.maintenance.rules');

const READ_OPS = new Set(['read', 'get', 'list']);
const WRITE_OPS = new Set(['write', 'create', 'update', 'delete']);
const WRITE_EXPANSION = ['create', 'update', 'delete'];

const TECHNICAL_WRITE_EXCEPTIONS = new Map<string, Set<string>>([
  ['/cuentas/{uid}', new Set(['update'])],
  ['/cuentas/{uid}/fcmTokens/{tokenId}', new Set(['create', 'update', 'delete'])],
  ['/cuentas/{uid}/sesiones_revocadas/{tokenHash}', new Set(['create'])],
  ['/cuentas/{uid}/rate_limits/{bucketKey}', new Set(['create', 'update'])],
  ['/fcmTokens/{tokenId}', new Set(['create', 'update', 'delete'])],
  ['/push_buzones/{uid}', new Set(['create', 'update'])],
  ['/auditLogs/{logId}', new Set(['create'])],
]);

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

function expanded(ops: string[]): string[] {
  const result: string[] = [];
  for (const op of ops) {
    if (op === 'write') result.push(...WRITE_EXPANSION);
    else result.push(op);
  }
  return [...new Set(result)];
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

test('MR-02 lecturas idénticas a firestore.rules', () => {
  const readContracts = (contracts: AllowContract[]) =>
    contracts
      .filter((c) => c.ops.some((op) => READ_OPS.has(op)))
      .map(
        (c) =>
          `${c.path}|${c.ops.filter((op) => READ_OPS.has(op)).sort().join(',')}|${c.condition}`
      )
      .sort();
  assert.deepEqual(readContracts(maintenance), readContracts(normal));
});

test('MR-03 toda escritura operativa queda denegada', () => {
  for (const contract of maintenance) {
    const writeOps = expanded(contract.ops).filter((op) => WRITE_OPS.has(op));
    if (writeOps.length === 0 || contract.condition === 'false') continue;
    for (const op of writeOps) {
      const allowed = TECHNICAL_WRITE_EXCEPTIONS.get(contract.path);
      assert.ok(
        allowed?.has(op),
        `Escritura operativa permitida fuera de excepción en ${contract.path}: ${contract.ops.join(', ')}`
      );
    }
  }
});

test('MR-04 las excepciones técnicas existen y están acotadas', () => {
  const allowedWrites = maintenance.filter(
    (c) =>
      c.condition !== 'false' &&
      expanded(c.ops).some((op) => WRITE_OPS.has(op))
  );
  assert.equal(allowedWrites.length, 10);
  const expectedPaths = new Set(TECHNICAL_WRITE_EXCEPTIONS.keys());
  for (const contract of allowedWrites) {
    assert.ok(expectedPaths.has(contract.path), `Ruta técnica no autorizada: ${contract.path}`);
  }
});

test('MR-05 /cuentas sólo permite auto-servicio de sesión (sin rama administrativa)', () => {
  const accountWrites = maintenance.filter(
    (c) =>
      c.path === '/cuentas/{uid}' &&
      c.ops.includes('update') &&
      c.condition !== 'false'
  );
  assert.equal(accountWrites.length, 1);
  assert.ok(accountWrites[0].condition.includes('isSelfAccount(uid)'));
  assert.ok(accountWrites[0].condition.includes('hasOnlyAllowedUserSessionLifecycleChanges()'));
  assert.ok(!accountWrites[0].condition.includes('cuentaIsAdmin(cta)'));
});

test('MR-06 cuadrantes, patrullas, personas, configuración y alias bloqueados', () => {
  const blockedPaths = [
    '/cuadrantes/{cuadranteId}',
    '/cuadrantes/{cuadranteId}/servicios/{servicioId}',
    '/patrullas/{patrullaId}',
    '/patrullas_config/{configId}',
    '/personas/{personaId}',
    '/configuracion_sistema/{docId}',
    '/decisiones_alias/{uid}',
    '/propuestas_alias/{propuestaId}',
    '/aceptaciones_proteccion_datos/{uid}',
    '/notificaciones/{notifId}',
  ];
  for (const target of blockedPaths) {
    const writes = maintenance.filter(
      (c) => c.path === target && expanded(c.ops).some((op) => WRITE_OPS.has(op))
    );
    assert.ok(writes.length > 0, `No hay reglas de escritura para ${target}`);
    for (const contract of writes) {
      assert.equal(
        contract.condition,
        'false',
        `${target} debe tener escritura bloqueada (${contract.ops.join(', ')})`
      );
    }
  }
});

test('MR-07 no existe allow read, write: if true', () => {
  assert.ok(!/allow\s+read\s*,\s*write\s*:\s*if\s+true\b/.test(maintenanceSource));
});

console.log(`\nRESULTADO REGLAS MANTENIMIENTO: ${passed} PASS / ${failed} FAIL\n`);
if (failed > 0) process.exit(1);
